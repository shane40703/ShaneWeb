import { FieldValue, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import type { CloudAdmin } from './admin.server';
import { readCloudConfig, type CloudConfig } from './config.server';
import { nextUsageReset, usageDay } from './day.server';
import { CloudError, describeErrorForLog, toCloudError } from './errors.server';

/**
 * The hard daily cap. Each server instance borrows a slice ("lease") of the day's budget in a
 * Firestore transaction and spends it locally. A lease never grants more than what the day
 * has left, so across any number of instances: Firestore use ≤ granted ≤ limit. A lease an
 * instance does not spend is lost (counted as spent): conservative, never over. The one way
 * past it is a stored document bigger than its call reserved (one the old direct-access app
 * wrote): what that cost beyond the lease is recorded on the day at once, past the limit if
 * need be, so every instance stops leasing.
 */

export type Usage = { reads: number; writes: number };
type UsageKind = keyof Usage;
const KINDS: readonly UsageKind[] = ['reads', 'writes'];

export interface LeaseResult {
  granted: Usage;
  limits: Usage;
  paused: boolean;
}

/**
 * Whose pool a lease fills. 'anonymous' serves requests without an account (the public
 * discussion and announcement reads, 公告回條): it may also take no more than its share of
 * each limit (anonymousLimits), so traffic that needs no sign-in can never spend the budget
 * that personal sync and posting run on.
 */
export type LeaseScope = 'anonymous';

export interface LedgerStore {
  /**
   * One transaction: read the day and control documents, grant min(want, what is left) per
   * kind (nothing while paused), and add the grant plus the transaction's own cost to the day.
   * `owed` is what the instance already spent past its leases: it is added to the day whatever
   * the limit or a pause says (that money is spent), before anything is granted, so a day it
   * takes past its limit grants no instance anything more.
   */
  lease(
    day: string,
    want: Usage,
    defaults: Usage,
    scope?: LeaseScope,
    owed?: Usage,
  ): Promise<LeaseResult>;
}

/**
 * What a lease a request started was, for its log line: the pool's first of the day ('new': a
 * cold start or a new Pacific day; an instance has one pool per scope, see getUsageLedger),
 * more for a pool that ran low ('renewal'), asking again about a kind found spent or paused
 * once its wait is over ('probe'), or recording what a settle spent past its reservation
 * ('repay'). Each attempt costs LEASE_COST at most (see there).
 */
export type LeaseKind = 'new' | 'renewal' | 'probe' | 'repay';
export type LeaseObserver = (kind: LeaseKind) => void;

export interface Reservation {
  readonly reserved: Usage;
  /**
   * Gives back reserved − actual. More than reserved leaves the pool short: the ledger then
   * records the excess on the day, and the promise waits for that up to REPAY_WAIT_MS. It never
   * rejects; a recording that fails or is slower stays owed, for the lease still on its way or
   * the instance's next lease.
   */
  settle(actual: Usage): Promise<void>;
}

export const LEDGER_COLLECTION = 'usageLedger';
/** Not a date, so it never collides with a day document. */
export const LEDGER_CONTROL_ID = 'control';
/**
 * One lease attempt: the day and control documents, then the day document. An attempt that
 * grants and owes nothing (a spent or paused day) or fails cannot record its reads; the store
 * keeps them and the next lease that records anything records them too. Until one does they
 * stay outside the cap, which is bounded: between probes of a spent kind an instance waits 1,
 * 2, 4, 8 and then 15 minutes (about 100 probes of each kind a day at most), and a lease tries
 * at most 5 times.
 */
export const LEASE_COST: Usage = { reads: 2, writes: 1 };

/**
 * What requests without an account may lease of each limit: a fifth. Personal sync and
 * posting keep the rest whatever anonymous traffic does.
 */
export function anonymousLimits(limits: Usage): Usage {
  return { reads: Math.floor(limits.reads / 5), writes: Math.floor(limits.writes / 5) };
}

/** Leases the reserve can still record after operations of one kind used up their part. */
const RESERVED_LEASES = 2_000;

/**
 * The last part of each limit that only a lease's own cost may use, never an operation: 1%,
 * at most the cost of 2,000 leases (4,000 reads and 1,000 writes at the default limits).
 * Every lease records a write of its own, so without it a day whose writes ran out could
 * lease no more reads either, and every reading feature would stop with the writing ones.
 */
export function leaseReserve(limits: Usage): Usage {
  return {
    reads: Math.min(LEASE_COST.reads * RESERVED_LEASES, Math.floor(limits.reads / 100)),
    writes: Math.min(
      LEASE_COST.writes * RESERVED_LEASES,
      Math.floor(limits.writes / 100),
    ),
  };
}

const DAY_ID = /^\d{4}-\d{2}-\d{2}$/;
const zero = (): Usage => ({ reads: 0, writes: 0 });

function assertUsage(value: Usage, what: string) {
  for (const kind of KINDS) {
    if (!Number.isSafeInteger(value?.[kind]) || value[kind] < 0) {
      throw new Error(`${what}.${kind} must be a non-negative integer`);
    }
  }
}

/**
 * The owner's console switch. `paused` holds until it is taken out. readLimit and writeLimit
 * hold only on the Pacific day that `day` names ('2026-11-28'), so a limit raised for one day
 * never stays raised; and a deployment's limit of 0 (the kill switch by redeploy) always wins.
 * A typo fails closed: a paused value other than false pauses, and on its day a limit that is
 * not a non-negative number allows nothing.
 */
function readControl(data: DocumentData | undefined, defaults: Usage, day: string) {
  const today = data?.day === day;
  const limit = (value: unknown, fallback: number) => {
    if (fallback === 0 || !today || value === undefined || value === null)
      return fallback;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : 0;
  };
  const paused =
    data?.paused !== undefined && data.paused !== null && data.paused !== false;
  return {
    paused,
    limits: {
      reads: limit(data?.readLimit, defaults.reads),
      writes: limit(data?.writeLimit, defaults.writes),
    },
  };
}

/** A count on the day document; one someone broke counts as spent, so nothing more is granted. */
function amount(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : Infinity;
}

/** Granted so far, in all and to anonymous pools. */
function readGranted(data: DocumentData | undefined) {
  if (!data) return { reads: 0, writes: 0, leases: 0, anonymous: zero() };
  return {
    reads: amount(data.reads),
    writes: amount(data.writes),
    leases:
      typeof data.leases === 'number' && Number.isFinite(data.leases) ? data.leases : 0,
    anonymous: {
      reads: data.anonymousReads === undefined ? 0 : amount(data.anonymousReads),
      writes: data.anonymousWrites === undefined ? 0 : amount(data.anonymousWrites),
    },
  };
}

/** Contention and passing outages; a quota error is not retried, retrying only adds load. */
const RETRY_LEASE_CODES = new Set<unknown>([10, 409, 14, 4]);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function firestoreLedgerStore(
  db: Firestore,
  {
    maxAttempts = 5,
    retryDelayMs = 250,
  }: { maxAttempts?: number; retryDelayMs?: number } = {},
): LedgerStore {
  const ledger = db.collection(LEDGER_COLLECTION);
  /**
   * Reads that attempts of this store's leases were billed for and could not record: failed
   * leases and probes that granted nothing. The next lease that records anything adds them.
   */
  let unrecorded = 0;
  return {
    async lease(day, want, defaults, scope, owed = zero()) {
      if (!DAY_ID.test(day)) throw new Error(`Not a usage day: ${day}`);
      assertUsage(want, 'want');
      assertUsage(defaults, 'defaults');
      assertUsage(owed, 'owed');
      const owes = owed.reads > 0 || owed.writes > 0;
      const dayRef = ledger.doc(day);
      const controlRef = ledger.doc(LEDGER_CONTROL_ID);
      // Taken by this lease, so two leases at once never both record them.
      const carried = unrecorded;
      unrecorded = 0;
      let attempts = 0;
      const attempt = () =>
        db.runTransaction(
          async (transaction) => {
            attempts += 1;
            const [daySnapshot, controlSnapshot] = await transaction.getAll(
              dayRef,
              controlRef,
            );
            const { paused, limits } = readControl(controlSnapshot.data(), defaults, day);
            const used = readGranted(daySnapshot.data());
            // Every attempt read both documents, and Firestore bills each attempt's reads.
            const own = {
              reads: LEASE_COST.reads * attempts + carried,
              writes: LEASE_COST.writes,
            };
            // Floored: a hand-edited fractional count must not produce a fractional grant.
            // What is owed comes first: it was spent already.
            const left = {
              reads: Math.floor(limits.reads - used.reads - own.reads - owed.reads),
              writes: Math.floor(limits.writes - used.writes - own.writes - owed.writes),
            };
            // An anonymous pool also stays within its share (own costs count only in all).
            const share = anonymousLimits(limits);
            const shareLeft =
              scope === 'anonymous'
                ? {
                    reads: Math.floor(share.reads - used.anonymous.reads - owed.reads),
                    writes: Math.floor(
                      share.writes - used.anonymous.writes - owed.writes,
                    ),
                  }
                : { reads: Infinity, writes: Infinity };
            const granted = zero();
            // Recording a grant costs reads and a write itself; when either cannot fit under the
            // limit, grant nothing and write nothing. UsageLedger backs off its probes to keep
            // their reads few (see LEASE_COST). Operations never get the reserve, which keeps
            // leases of one kind going when the other kind is spent.
            const reserve = leaseReserve(limits);
            if (!paused && left.reads >= 0 && left.writes >= 0) {
              for (const kind of KINDS) {
                granted[kind] = Math.max(
                  0,
                  Math.min(want[kind], left[kind] - reserve[kind], shareLeft[kind]),
                );
              }
            }
            // A debt is written whatever the limit says, unless a count someone broke already
            // stops every grant (it cannot be added to).
            const countable = Number.isFinite(used.reads) && Number.isFinite(used.writes);
            const recorded =
              granted.reads > 0 || granted.writes > 0 || (owes && countable);
            if (recorded) {
              transaction.set(
                dayRef,
                {
                  reads: used.reads + granted.reads + owed.reads + own.reads,
                  writes: used.writes + granted.writes + owed.writes + own.writes,
                  readLimit: limits.reads,
                  writeLimit: limits.writes,
                  leases: used.leases + 1,
                  ...(scope === 'anonymous'
                    ? {
                        anonymousReads: used.anonymous.reads + granted.reads + owed.reads,
                        anonymousWrites:
                          used.anonymous.writes + granted.writes + owed.writes,
                      }
                    : {}),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true },
              );
            }
            return { result: { granted, limits, paused }, recorded };
          },
          // One attempt per call: the SDK waits 30–90 s before retrying a transaction aborted
          // over REST (HTTP 409), and a lease has to answer within seconds.
          { maxAttempts: 1 },
        );
      for (let tries = 1; ; tries += 1) {
        try {
          const { result, recorded } = await attempt();
          if (!recorded) unrecorded += carried + LEASE_COST.reads * attempts;
          return result;
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (tries >= maxAttempts || !RETRY_LEASE_CODES.has(code)) {
            unrecorded += carried + LEASE_COST.reads * attempts;
            throw error;
          }
          // Doubling with jitter, so instances that collided stop colliding: under 6 s in all.
          await pause(retryDelayMs * 2 ** (tries - 1) * (0.5 + Math.random()));
        }
      }
    },
  };
}

export interface UsageLedgerOptions {
  defaults: Usage;
  now?: () => Date;
  baseLease?: Usage;
  maxLease?: Usage;
  /** How long a reserve waits for a lease before failing closed. */
  leaseTimeoutMs?: number;
  /** A pool for requests without an account, held to its share of each limit. */
  scope?: LeaseScope;
}

export interface LedgerSnapshot {
  day: string | null;
  pool: Usage;
  leaseSize: Usage;
  lastLeaseAt: Record<UsageKind, number | null>;
  /** Per kind: until then a reserve the pool cannot cover fails without asking Firestore. */
  blockedUntil: Usage;
  leases: number;
  /** Granted to this instance for the day. */
  granted: Usage;
}

const DOUBLE_WITHIN_MS = 60_000;
const RESET_AFTER_MS = 5 * 60_000;
/**
 * While the day is spent or paused, an instance asks the ledger again after a minute, doubling
 * up to 15: so a raised limit or a lifted pause takes effect within 15 minutes.
 */
const SPENT_RECHECK_MS = 60_000;
const SPENT_RECHECK_MAX_MS = 15 * 60_000;
/** A struggling Firestore must not hold requests for minutes: the lease fails closed instead. */
const LEASE_TIMEOUT_MS = 10_000;
/**
 * Leases one reservation may take when other requests keep draining the pool meanwhile; past
 * them it fails closed (ledger), as a struggling ledger does.
 */
const MAX_LEASES_PER_RESERVE = 3;
/** Leases a settle that went past its reservation waits for before its answer goes out. */
const REPAY_ROUNDS = 3;
/**
 * The longest an answer waits for that: the function must answer within its 30 s, and a lease
 * may take 10. What is still owed then is recorded by the instance's next lease.
 */
const REPAY_WAIT_MS = 3_000;
const SETTLED: Promise<void> = Promise.resolve();

export class UsageLedger {
  private readonly store: LedgerStore;
  private readonly defaults: Usage;
  private readonly now: () => Date;
  private readonly baseLease: Usage;
  private readonly maxLease: Usage;
  private readonly leaseTimeoutMs: number;
  private readonly scope: LeaseScope | undefined;
  private day: string | null = null;
  private pool = zero();
  private leaseSize: Usage;
  private lastLeaseAt: Record<UsageKind, number | null> = { reads: null, writes: null };
  /** Per kind, so a day whose writes ran out still leases reads (see leaseReserve). */
  private blockedUntil = zero();
  /** Short leases of each kind in a row, for the back-off of probes of a spent kind. */
  private shortLeases = zero();
  private leases = 0;
  private granted = zero();
  private inflight: Promise<void> | null = null;
  /** The store call of the last lease, until it settles, also after its reserve timed out. */
  private storeCall: Promise<boolean> | null = null;

  constructor(store: LedgerStore, options: UsageLedgerOptions) {
    assertUsage(options.defaults, 'defaults');
    this.store = store;
    this.defaults = { ...options.defaults };
    this.now = options.now ?? (() => new Date());
    this.leaseTimeoutMs = options.leaseTimeoutMs ?? LEASE_TIMEOUT_MS;
    this.scope = options.scope;
    this.maxLease = { ...(options.maxLease ?? { reads: 20_000, writes: 4_000 }) };
    const base = options.baseLease ?? { reads: 500, writes: 100 };
    assertUsage(this.maxLease, 'maxLease');
    assertUsage(base, 'baseLease');
    this.baseLease = {
      reads: Math.min(base.reads, this.maxLease.reads),
      writes: Math.min(base.writes, this.maxLease.writes),
    };
    this.leaseSize = { ...this.baseLease };
  }

  /**
   * Reserves an upper bound before an operation. Throws resource-exhausted (daily-budget, or
   * anonymous-budget for the anonymous pool) when the day cannot cover it, resource-exhausted
   * (firestore-quota) when Firestore refuses the lease for its own quota, and unavailable
   * (ledger) when the ledger cannot be reached, or, rarely, when this call's
   * MAX_LEASES_PER_RESERVE leases still left it short (another request's overrun can do that):
   * the operation must not run either way. Each lease waits LEASE_TIMEOUT_MS at most.
   * `onLease` hears of each lease this reservation starts, and of each one its settle starts
   * (see repay).
   */
  async reserve(cost: Usage, onLease?: LeaseObserver): Promise<Reservation> {
    assertUsage(cost, 'cost');
    let leased = 0;
    for (;;) {
      const now = this.now();
      const day = usageDay(now);
      this.rollTo(day);
      if (this.covers(cost)) return this.take(day, cost, onLease);
      // One lease at a time per instance; whoever waited checks the pool again.
      if (this.inflight) {
        await this.inflight;
        continue;
      }
      // A lease (this call's or an earlier one) came back short for a kind this cost needs
      // more of: that kind is spent (or the day paused) for now, and only the pool can still
      // serve it.
      if (this.blocked(cost, now.getTime())) throw spent(now, this.scope);
      // This call's leases were granted in full, but smaller requests took from the pool (or an
      // overrun left it short) while they were on their way: the day is not spent, so lease
      // again, a few times at most.
      if (leased >= MAX_LEASES_PER_RESERVE) throw ledgerUnavailable();
      leased += 1;
      // Leasing again asks for the whole cost of each kind, not just what the pool lacks: the
      // requests queued behind the last lease take what the pool holds now, but this call is
      // the first in line when its own next lease lands.
      const lease = this.lease(day, cost, now.getTime(), leased > 1, onLease);
      this.inflight = lease;
      try {
        await lease;
      } finally {
        if (this.inflight === lease) this.inflight = null;
      }
    }
  }

  /** For tests and diagnostics, never for clients. */
  ledgerSnapshot(): LedgerSnapshot {
    return {
      day: this.day,
      pool: { ...this.pool },
      leaseSize: { ...this.leaseSize },
      lastLeaseAt: { ...this.lastLeaseAt },
      blockedUntil: { ...this.blockedUntil },
      leases: this.leases,
      granted: { ...this.granted },
    };
  }

  private rollTo(day: string) {
    if (this.day === day) return;
    // Yesterday's unspent pool is simply lost.
    this.day = day;
    this.pool = zero();
    this.leaseSize = { ...this.baseLease };
    this.lastLeaseAt = { reads: null, writes: null };
    this.blockedUntil = zero();
    this.shortLeases = zero();
    this.leases = 0;
    this.granted = zero();
  }

  private covers(cost: Usage) {
    return this.pool.reads >= cost.reads && this.pool.writes >= cost.writes;
  }

  /** The pool cannot cover a kind this cost needs, and that kind's last lease came back short. */
  private blocked(cost: Usage, at: number) {
    return KINDS.some(
      (kind) => this.pool[kind] < cost[kind] && at < this.blockedUntil[kind],
    );
  }

  private take(day: string, cost: Usage, onLease?: LeaseObserver): Reservation {
    this.pool.reads -= cost.reads;
    this.pool.writes -= cost.writes;
    let settled = false;
    return {
      reserved: { ...cost },
      settle: (actual) => {
        if (settled) return SETTLED;
        settled = true;
        // That day's pool is gone; nothing to give back to.
        if (this.day !== day) return SETTLED;
        for (const kind of KINDS) {
          const spentAmount =
            Number.isSafeInteger(actual?.[kind]) && actual[kind] >= 0
              ? actual[kind]
              : cost[kind];
          this.pool[kind] += cost[kind] - spentAmount;
        }
        return this.owes() ? this.repay(day, onLease) : SETTLED;
      },
    };
  }

  /** What this instance spent past what it leased, per kind: not on the day document yet. */
  private owed(): Usage {
    return {
      reads: Math.max(0, -this.pool.reads),
      writes: Math.max(0, -this.pool.writes),
    };
  }

  private owes() {
    return this.pool.reads < 0 || this.pool.writes < 0;
  }

  /**
   * Records what the pool owes on the day now, whatever the day has left: the answer that
   * spent it waits for this (REPAY_WAIT_MS at most), since an instance Vercel recycles after
   * answering would never record it. A lease already on its way records what was owed when it
   * started; whatever is owed after it is recorded next. A store that fails or is slow leaves
   * it owed for the next lease.
   */
  private async repay(day: string, onLease?: LeaseObserver) {
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        late = true;
        resolve();
      }, REPAY_WAIT_MS);
    });
    const rounds = async () => {
      for (let round = 0; round < REPAY_ROUNDS; round += 1) {
        if (late || this.day !== day || !this.owes()) return;
        if (this.inflight) {
          await this.inflight.catch(() => undefined);
          continue;
        }
        const lease = this.lease(day, zero(), this.now().getTime(), false, onLease);
        this.inflight = lease;
        try {
          await lease;
        } catch {
          // Logged by lease(); the next lease of this instance records it.
          return;
        } finally {
          if (this.inflight === lease) this.inflight = null;
        }
      }
    };
    try {
      await Promise.race([rounds(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Lease sizes double while leases run out within a minute and fall back after five idle
   * minutes. `sizes` holds the kinds that ran out only: a lease leaves the size and lease
   * time of any other kind as they were (see apply).
   */
  private nextSizes(cost: Usage, at: number, whole: boolean) {
    const want = zero();
    const sizes: Partial<Usage> = {};
    for (const kind of KINDS) {
      // A pool below zero is recorded as owed with the lease (see owed), so the grant only
      // has to cover the cost.
      const shortfall = cost[kind] - Math.max(0, this.pool[kind]);
      if (shortfall <= 0) {
        // A call leasing again also asks for a kind the pool still covers, which other
        // requests may take while the lease is on its way: for its cost alone, all this call
        // needs of it when its grant lands (see reserve). Not for a spent kind, which would
        // only learn again that it is spent.
        if (whole && cost[kind] > 0 && at >= this.blockedUntil[kind]) {
          want[kind] = cost[kind];
        }
        continue;
      }
      const last = this.lastLeaseAt[kind];
      let size = this.leaseSize[kind];
      if (last !== null && at - last < DOUBLE_WITHIN_MS) {
        size = Math.min(this.maxLease[kind], size * 2);
      } else if (last === null || at - last > RESET_AFTER_MS) {
        size = this.baseLease[kind];
      }
      sizes[kind] = size;
      // A call leasing again asks for its whole cost (see reserve).
      want[kind] = Math.max(whole ? cost[kind] : shortfall, size);
    }
    return { want, sizes };
  }

  /**
   * Fails closed when the store fails or is slow (see leaseFailure for what it answers), and
   * remembers no failure: the next request asks again. A store call that outlived its timeout
   * keeps the instance from starting another until it settles; its grant, already recorded,
   * still goes into the pool.
   */
  private async lease(
    day: string,
    cost: Usage,
    at: number,
    whole = false,
    onLease?: LeaseObserver,
  ) {
    if (this.storeCall) throw ledgerUnavailable();
    onLease?.(this.leaseKind(cost));
    const { want, sizes } = this.nextSizes(cost, at, whole);
    const owed = this.owed();
    let started: Promise<LeaseResult>;
    try {
      started =
        owed.reads > 0 || owed.writes > 0
          ? this.store.lease(day, want, this.defaults, this.scope, owed)
          : this.scope
            ? this.store.lease(day, want, this.defaults, this.scope)
            : this.store.lease(day, want, this.defaults);
    } catch (error) {
      started = Promise.reject(error);
    }
    let failure: unknown;
    const call: Promise<boolean> = started
      .then((result) => {
        this.apply(day, want, sizes, at, result, owed);
        return true;
      })
      .catch((error: unknown) => {
        console.error('[cloud] usage ledger lease failed', describeErrorForLog(error));
        failure = error;
        return false;
      })
      .finally(() => {
        if (this.storeCall === call) this.storeCall = null;
      });
    this.storeCall = call;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), this.leaseTimeoutMs);
    });
    const leased = await Promise.race([call, timedOut]);
    clearTimeout(timer);
    if (!leased) {
      if (this.storeCall === call) console.error('[cloud] usage ledger lease timed out');
      throw leaseFailure(failure, this.now());
    }
  }

  private apply(
    day: string,
    want: Usage,
    sizes: Partial<Usage>,
    at: number,
    result: LeaseResult,
    owed: Usage,
  ) {
    // The day changed while waiting: that grant belongs to a pool that is gone.
    if (this.day !== day) return;
    const paused = result.paused === true;
    for (const kind of KINDS) {
      // Recorded on the day now, as if leased.
      this.pool[kind] += owed[kind];
      if (want[kind] === 0) {
        // A pause stops both kinds; otherwise a kind not asked for learned nothing.
        if (paused) this.block(kind, at);
        continue;
      }
      // Only a kind that ran out sets the size and time its next lease doubles from.
      const size = sizes[kind];
      if (size !== undefined) {
        this.leaseSize[kind] = size;
        this.lastLeaseAt[kind] = at;
      }
      const amount = result.granted?.[kind];
      const granted = Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
      this.pool[kind] += granted;
      this.granted[kind] += granted;
      // Less than asked means the day has no more of this kind to lease (or is paused). Set
      // here, not by the caller: refunds may cover the caller meanwhile, and every further
      // probe of a spent kind costs reads that no lease records.
      if (paused || granted < want[kind]) this.block(kind, at);
      else this.shortLeases[kind] = 0;
    }
    this.leases += 1;
  }

  /** See LeaseKind; only a settle that went past its reservation leases for nothing. */
  private leaseKind(cost: Usage): LeaseKind {
    if (!cost.reads && !cost.writes) return 'repay';
    if (!this.leases) return 'new';
    // A kind this cost needs that the pool lacks, and whose last lease came back short.
    return KINDS.some(
      (kind) => this.pool[kind] < cost[kind] && this.shortLeases[kind] > 0,
    )
      ? 'probe'
      : 'renewal';
  }

  /** Probes of a spent kind wait 1, 2, 4, 8, then 15 minutes. */
  private block(kind: UsageKind, at: number) {
    const wait = SPENT_RECHECK_MS * 2 ** Math.min(this.shortLeases[kind], 4);
    this.blockedUntil[kind] = at + Math.min(wait, SPENT_RECHECK_MAX_MS);
    this.shortLeases[kind] += 1;
  }
}

function ledgerUnavailable() {
  return new CloudError('unavailable', 'The usage ledger is unavailable', {
    reason: 'ledger',
  });
}

/**
 * What a lease the store failed answers. Firestore refusing it for its own quota (on Spark,
 * the day's free reads are spent, and the ledger reads too) is firestore-quota until the next
 * reset, as an operation's own refusal is, so the browser pauses instead of reporting a
 * network failure. Anything else, no answer in time among them, is the ledger unavailable.
 */
function leaseFailure(error: unknown, now: Date) {
  const quota = error === undefined ? null : toCloudError(error, now);
  return quota?.reason === 'firestore-quota' ? quota : ledgerUnavailable();
}

/**
 * A spent day (daily-budget), or the spent share of requests without an account
 * (anonymous-budget): those stop only the public reads and 公告回條, so the browser keeps
 * posting and syncing (it learns from a refused write if the whole day is spent too).
 */
function spent(now: Date, scope?: LeaseScope) {
  return scope === 'anonymous'
    ? new CloudError(
        'resource-exhausted',
        "Today's cloud budget for requests without an account is used up",
        { reason: 'anonymous-budget', retryAt: nextUsageReset(now).getTime() },
      )
    : new CloudError('resource-exhausted', "Today's cloud budget is used up", {
        reason: 'daily-budget',
        retryAt: nextUsageReset(now).getTime(),
      });
}

let shared: { db: Firestore; ledgers: Map<string, UsageLedger> } | null = null;

/**
 * Every new or recycled server instance starts with this lease; a busy instance doubles it
 * within a minute. What an instance holds and has not spent when Vercel recycles it is lost
 * (counted as spent): refunds stay in the pool for the next requests, so after a burst that is
 * about what the burst reserved at once plus what its last lease asked beyond that (at most
 * maxLease), whatever it actually spent: about 6,400 reads after one signed-in page load, 16,000
 * after two at once; about 600–1,300 after one 討論區 visit (its reads go a page at a time), a
 * few thousand when several overlap.
 */
export const PRODUCTION_BASE_LEASE: Usage = { reads: 100, writes: 20 };

/**
 * One ledger (one lease pool) per server instance and scope, created on first use: requests
 * with an account lease from all of each limit, requests without one (scope 'anonymous') only
 * from their share.
 */
export function getUsageLedger(
  admin: Pick<CloudAdmin, 'db'>,
  config: CloudConfig = readCloudConfig(),
  scope?: LeaseScope,
): UsageLedger {
  if (shared?.db !== admin.db) shared = { db: admin.db, ledgers: new Map() };
  const key = scope ?? 'all';
  let ledger = shared.ledgers.get(key);
  if (!ledger) {
    // A store of its own: it keeps the reads its leases could not record (see LEASE_COST).
    ledger = new UsageLedger(firestoreLedgerStore(admin.db), {
      defaults: config.dailyLimit,
      baseLease: PRODUCTION_BASE_LEASE,
      scope,
    });
    shared.ledgers.set(key, ledger);
  }
  return ledger;
}
