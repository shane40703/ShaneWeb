import { FieldValue, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import type { CloudAdmin } from './admin.server';
import { readCloudConfig, type CloudConfig } from './config.server';
import { nextUsageReset, usageDay } from './day.server';
import { CloudError, describeErrorForLog } from './errors.server';

/**
 * The hard daily cap. Each server instance borrows a slice ("lease") of the day's budget in a
 * Firestore transaction and spends it locally. A lease never grants more than what the day
 * has left, so across any number of instances: Firestore use ≤ granted ≤ limit. A lease an
 * instance does not spend is lost (counted as spent): conservative, never over.
 */

export type Usage = { reads: number; writes: number };
type UsageKind = keyof Usage;
const KINDS: readonly UsageKind[] = ['reads', 'writes'];

export interface LeaseResult {
  granted: Usage;
  limits: Usage;
  paused: boolean;
}

export interface LedgerStore {
  /**
   * One transaction: read the day and control documents, grant min(want, what is left) per
   * kind (nothing while paused), and add the grant plus the transaction's own cost to the day.
   */
  lease(day: string, want: Usage, defaults: Usage): Promise<LeaseResult>;
}

export interface Reservation {
  readonly reserved: Usage;
  /** Gives back reserved − actual. More than reserved leaves the pool short; the next reserve leases first. */
  settle(actual: Usage): void;
}

export const LEDGER_COLLECTION = 'usageLedger';
/** Not a date, so it never collides with a day document. */
export const LEDGER_CONTROL_ID = 'control';
/**
 * One lease attempt: the day and control documents, then the day document. An attempt that
 * grants nothing (a spent or paused day) or fails records nothing, so its reads stay outside
 * the cap. That is bounded: between probes of a spent day an instance waits 1, 2, 4, 8 and
 * then 15 minutes (about 100 probes a day at most), and a lease tries at most 5 times.
 */
export const LEASE_COST: Usage = { reads: 2, writes: 1 };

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
 * The owner's console switch. A typo fails closed: a paused value other than false pauses,
 * and a limit that is not a non-negative number allows nothing.
 */
function readControl(data: DocumentData | undefined, defaults: Usage) {
  const limit = (value: unknown, fallback: number) => {
    if (value === undefined || value === null) return fallback;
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

/** Granted so far. A day document someone broke counts as spent, so nothing more is granted. */
function readGranted(data: DocumentData | undefined) {
  const amount = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : Infinity;
  if (!data) return { reads: 0, writes: 0, leases: 0 };
  return {
    reads: amount(data.reads),
    writes: amount(data.writes),
    leases:
      typeof data.leases === 'number' && Number.isFinite(data.leases) ? data.leases : 0,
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
  return {
    async lease(day, want, defaults) {
      if (!DAY_ID.test(day)) throw new Error(`Not a usage day: ${day}`);
      assertUsage(want, 'want');
      assertUsage(defaults, 'defaults');
      const dayRef = ledger.doc(day);
      const controlRef = ledger.doc(LEDGER_CONTROL_ID);
      let attempts = 0;
      const attempt = () =>
        db.runTransaction(
          async (transaction) => {
            attempts += 1;
            const [daySnapshot, controlSnapshot] = await transaction.getAll(
              dayRef,
              controlRef,
            );
            const { paused, limits } = readControl(controlSnapshot.data(), defaults);
            const used = readGranted(daySnapshot.data());
            // Every attempt read both documents, and Firestore bills each attempt's reads.
            const own = { reads: LEASE_COST.reads * attempts, writes: LEASE_COST.writes };
            // Floored: a hand-edited fractional count must not produce a fractional grant.
            const left = {
              reads: Math.floor(limits.reads - used.reads - own.reads),
              writes: Math.floor(limits.writes - used.writes - own.writes),
            };
            const granted = zero();
            // Recording a grant costs reads and a write itself; when either cannot fit under the
            // limit, grant nothing and write nothing. Those probe reads stay unrecorded, and
            // UsageLedger backs off its probes to keep them few (see LEASE_COST).
            if (!paused && left.reads >= 0 && left.writes >= 0) {
              granted.reads = Math.min(want.reads, left.reads);
              granted.writes = Math.min(want.writes, left.writes);
            }
            if (granted.reads > 0 || granted.writes > 0) {
              transaction.set(
                dayRef,
                {
                  reads: used.reads + granted.reads + own.reads,
                  writes: used.writes + granted.writes + own.writes,
                  readLimit: limits.reads,
                  writeLimit: limits.writes,
                  leases: used.leases + 1,
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true },
              );
            }
            return { granted, limits, paused };
          },
          // One attempt per call: the SDK waits 30–90 s before retrying a transaction aborted
          // over REST (HTTP 409), and a lease has to answer within seconds.
          { maxAttempts: 1 },
        );
      for (let tries = 1; ; tries += 1) {
        try {
          return await attempt();
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (tries >= maxAttempts || !RETRY_LEASE_CODES.has(code)) throw error;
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
}

export interface LedgerSnapshot {
  day: string | null;
  pool: Usage;
  leaseSize: Usage;
  lastLeaseAt: Record<UsageKind, number | null>;
  /** Until then a reserve the pool cannot cover fails without asking Firestore. */
  blockedUntil: number;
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

export class UsageLedger {
  private readonly store: LedgerStore;
  private readonly defaults: Usage;
  private readonly now: () => Date;
  private readonly baseLease: Usage;
  private readonly maxLease: Usage;
  private readonly leaseTimeoutMs: number;
  private day: string | null = null;
  private pool = zero();
  private leaseSize: Usage;
  private lastLeaseAt: Record<UsageKind, number | null> = { reads: null, writes: null };
  private blockedUntil = 0;
  /** Short leases in a row, for the back-off of probes of a spent day. */
  private shortLeases = 0;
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
   * Reserves an upper bound before an operation. Throws resource-exhausted (daily-budget) when
   * the day cannot cover it, and unavailable (ledger) when the ledger cannot be reached: the
   * operation must not run either way.
   */
  async reserve(cost: Usage): Promise<Reservation> {
    assertUsage(cost, 'cost');
    let leasedFor: string | null = null;
    for (;;) {
      const now = this.now();
      const day = usageDay(now);
      this.rollTo(day);
      if (this.covers(cost)) return this.take(day, cost);
      // One lease at a time per instance; whoever waited checks the pool again.
      if (this.inflight) {
        await this.inflight;
        continue;
      }
      // This call's own lease came back short, or an earlier one did: the day is spent
      // (or paused) for now, and only the pool can still serve.
      if (leasedFor === day || now.getTime() < this.blockedUntil) throw spent(now);
      leasedFor = day;
      const lease = this.lease(day, cost, now.getTime());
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
      blockedUntil: this.blockedUntil,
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
    this.blockedUntil = 0;
    this.shortLeases = 0;
    this.leases = 0;
    this.granted = zero();
  }

  private covers(cost: Usage) {
    return this.pool.reads >= cost.reads && this.pool.writes >= cost.writes;
  }

  private take(day: string, cost: Usage): Reservation {
    this.pool.reads -= cost.reads;
    this.pool.writes -= cost.writes;
    let settled = false;
    return {
      reserved: { ...cost },
      settle: (actual) => {
        if (settled) return;
        settled = true;
        // That day's pool is gone; nothing to give back to.
        if (this.day !== day) return;
        for (const kind of KINDS) {
          const spentAmount =
            Number.isSafeInteger(actual?.[kind]) && actual[kind] >= 0
              ? actual[kind]
              : cost[kind];
          this.pool[kind] += cost[kind] - spentAmount;
        }
      },
    };
  }

  /** Lease sizes double while leases run out within a minute and fall back after five idle minutes. */
  private nextSizes(cost: Usage, at: number) {
    const want = zero();
    const sizes = { ...this.leaseSize };
    for (const kind of KINDS) {
      const shortfall = cost[kind] - this.pool[kind];
      if (shortfall <= 0) continue;
      const last = this.lastLeaseAt[kind];
      if (last !== null && at - last < DOUBLE_WITHIN_MS) {
        sizes[kind] = Math.min(this.maxLease[kind], sizes[kind] * 2);
      } else if (last === null || at - last > RESET_AFTER_MS) {
        sizes[kind] = this.baseLease[kind];
      }
      want[kind] = Math.max(shortfall, sizes[kind]);
    }
    return { want, sizes };
  }

  /**
   * Fails closed when the store fails or is slow, and remembers no failure: the next request
   * asks again. A store call that outlived its timeout keeps the instance from starting another
   * until it settles; its grant, already recorded, still goes into the pool.
   */
  private async lease(day: string, cost: Usage, at: number) {
    if (this.storeCall) throw ledgerUnavailable();
    const { want, sizes } = this.nextSizes(cost, at);
    let started: Promise<LeaseResult>;
    try {
      started = this.store.lease(day, want, this.defaults);
    } catch (error) {
      started = Promise.reject(error);
    }
    const call: Promise<boolean> = started
      .then((result) => {
        this.apply(day, want, sizes, at, result);
        return true;
      })
      .catch((error: unknown) => {
        console.error('[cloud] usage ledger lease failed', describeErrorForLog(error));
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
      throw ledgerUnavailable();
    }
  }

  private apply(day: string, want: Usage, sizes: Usage, at: number, result: LeaseResult) {
    // The day changed while waiting: that grant belongs to a pool that is gone.
    if (this.day !== day) return;
    let short = result.paused === true;
    for (const kind of KINDS) {
      if (want[kind] === 0) continue;
      this.leaseSize[kind] = sizes[kind];
      this.lastLeaseAt[kind] = at;
      const amount = result.granted?.[kind];
      const granted = Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
      this.pool[kind] += granted;
      this.granted[kind] += granted;
      if (granted < want[kind]) short = true;
    }
    this.leases += 1;
    // Less than asked means the day has nothing more to lease (or is paused): the short kind
    // is now spent to its limit, and every lease records reads and a write of its own, so one
    // block covers both kinds. Set here, not by the caller: refunds may cover the caller
    // meanwhile, and every further probe of a spent day costs reads that no lease records.
    if (short) {
      const wait = SPENT_RECHECK_MS * 2 ** Math.min(this.shortLeases, 4);
      this.blockedUntil = at + Math.min(wait, SPENT_RECHECK_MAX_MS);
      this.shortLeases += 1;
    } else {
      this.shortLeases = 0;
    }
  }
}

function ledgerUnavailable() {
  return new CloudError('unavailable', 'The usage ledger is unavailable', {
    reason: 'ledger',
  });
}

function spent(now: Date) {
  return new CloudError('resource-exhausted', "Today's cloud budget is used up", {
    reason: 'daily-budget',
    retryAt: nextUsageReset(now).getTime(),
  });
}

let shared: { db: Firestore; ledger: UsageLedger } | null = null;

/**
 * Every new or recycled server instance starts with this lease, and what it has not spent when
 * Vercel recycles it is lost (counted as spent). Small, so cold starts waste little of the day;
 * a busy instance doubles it within a minute.
 */
export const PRODUCTION_BASE_LEASE: Usage = { reads: 100, writes: 20 };

/** One ledger (one lease pool) per server instance, created on first use. */
export function getUsageLedger(
  admin: Pick<CloudAdmin, 'db'>,
  config: CloudConfig = readCloudConfig(),
): UsageLedger {
  if (shared?.db !== admin.db) {
    shared = {
      db: admin.db,
      ledger: new UsageLedger(firestoreLedgerStore(admin.db), {
        defaults: config.dailyLimit,
        baseLease: PRODUCTION_BASE_LEASE,
      }),
    };
  }
  return shared.ledger;
}
