// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentData, Firestore } from 'firebase-admin/firestore';
import { CloudError } from './errors.server';
import {
  anonymousLimits,
  firestoreLedgerStore,
  LEASE_COST,
  leaseReserve,
  UsageLedger,
  type LeaseKind,
  type LeaseResult,
  type LedgerStore,
  type Usage,
} from './usage-ledger.server';

const DEFAULTS: Usage = { reads: 10_000, writes: 1_000 };
const START = new Date('2026-11-28T12:00:00Z'); // 04:00 Pacific, day 2026-11-28

function clock(start = START) {
  let now = start.getTime();
  return {
    now: () => new Date(now),
    advance(ms: number) {
      now += ms;
    },
    set(date: Date) {
      now = date.getTime();
    },
  };
}

/** A store that grants what is asked, up to what is left of a shared limit. */
function grantingStore(limit: Usage = DEFAULTS) {
  const granted: Usage = { reads: 0, writes: 0 };
  const lease = vi.fn(async (_day: string, want: Usage): Promise<LeaseResult> => {
    const grant = {
      reads: Math.min(want.reads, limit.reads - granted.reads),
      writes: Math.min(want.writes, limit.writes - granted.writes),
    };
    granted.reads += grant.reads;
    granted.writes += grant.writes;
    return { granted: grant, limits: limit, paused: false };
  });
  return { store: { lease } satisfies LedgerStore, lease, granted };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('usage ledger pool', () => {
  it('leases once, then serves reservations from the local pool', async () => {
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: clock().now });
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledWith('2026-11-28', { reads: 500, writes: 0 }, DEFAULTS);
    for (let index = 0; index < 499; index += 1)
      await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(1);
    expect(ledger.ledgerSnapshot().pool).toEqual({ reads: 0, writes: 0 });
    await ledger.reserve({ reads: 0, writes: 1 });
    expect(lease).toHaveBeenLastCalledWith(
      '2026-11-28',
      { reads: 0, writes: 100 },
      DEFAULTS,
    );
  });

  it('gives back the unused part on settle, and leases first after an overrun', async () => {
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: clock().now });
    const reservation = await ledger.reserve({ reads: 100, writes: 0 });
    expect(ledger.ledgerSnapshot().pool.reads).toBe(400);
    reservation.settle({ reads: 3, writes: 0 });
    expect(ledger.ledgerSnapshot().pool.reads).toBe(497);
    reservation.settle({ reads: 0, writes: 0 }); // a second settle changes nothing
    expect(ledger.ledgerSnapshot().pool.reads).toBe(497);

    const overrun = await ledger.reserve({ reads: 497, writes: 0 });
    const recorded = overrun.settle({ reads: 510, writes: 0 });
    expect(ledger.ledgerSnapshot().pool.reads).toBe(-13);
    await recorded;
    // The overrun is recorded at once, as owed, before the operation's answer goes out.
    expect(lease).toHaveBeenCalledTimes(2);
    expect(lease.mock.calls[1]).toEqual([
      '2026-11-28',
      { reads: 0, writes: 0 },
      DEFAULTS,
      undefined,
      { reads: 13, writes: 0 },
    ]);
    expect(ledger.ledgerSnapshot().pool.reads).toBe(0);
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(3);
    expect(lease.mock.calls[2][1].reads).toBeGreaterThanOrEqual(1);
  });

  it('records an overrun even when the day has nothing left, and waits for it', async () => {
    const { db, docs } = memoryFirestore();
    const time = clock();
    const first = new UsageLedger(firestoreLedgerStore(db), {
      defaults: { reads: 1_000, writes: 100 },
      baseLease: { reads: 900, writes: 10 },
      now: time.now,
    });
    const reservation = await first.reserve({ reads: 800, writes: 0 });
    // A document far bigger than its call reserved.
    let done = false;
    const recorded = reservation.settle({ reads: 5_000, writes: 0 }).then(() => {
      done = true;
    });
    expect(done).toBe(false);
    await recorded;
    const day = docs.get('usageLedger/2026-11-28');
    // Past the limit: what was spent is on the day, so no instance leases more.
    expect(day?.reads).toBe(900 + 4_100 + 2 * LEASE_COST.reads);
    expect(first.ledgerSnapshot().pool.reads).toBe(0);
    const second = new UsageLedger(firestoreLedgerStore(db), {
      defaults: { reads: 1_000, writes: 100 },
      now: time.now,
    });
    await expect(second.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      code: 'resource-exhausted',
      reason: 'daily-budget',
    });
  });

  it('a recording that fails stays owed, and the next lease records it', async () => {
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: clock().now });
    const reservation = await ledger.reserve({ reads: 500, writes: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    lease.mockRejectedValueOnce(new Error('Firestore is down'));
    await expect(reservation.settle({ reads: 520, writes: 0 })).resolves.toBeUndefined();
    expect(ledger.ledgerSnapshot().pool.reads).toBe(-20);
    await ledger.reserve({ reads: 1, writes: 0 });
    expect((lease.mock.calls.at(-1) as unknown[] | undefined)?.[4]).toEqual({
      reads: 20,
      writes: 0,
    });
    expect(ledger.ledgerSnapshot().pool.reads).toBeGreaterThanOrEqual(0);
  });

  it('answers within a few seconds when recording an overrun is slow, and records it later', async () => {
    vi.useFakeTimers({ now: START });
    const leases: Array<ReturnType<typeof deferred<LeaseResult>>> = [];
    const lease = vi.fn<LedgerStore['lease']>(() => {
      const next = deferred<LeaseResult>();
      leases.push(next);
      return next.promise;
    });
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: clock().now });
    const pending = ledger.reserve({ reads: 500, writes: 0 });
    leases[0].resolve({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    const reservation = await pending;
    let answered = false;
    void reservation.settle({ reads: 600, writes: 0 }).then(() => {
      answered = true;
    });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(lease).toHaveBeenCalledTimes(2);
    expect(lease.mock.calls[1][4]).toEqual({ reads: 100, writes: 0 });
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(answered).toBe(true);
    // The slow lease still records it when it lands.
    leases[1].resolve({
      granted: { reads: 0, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ledger.ledgerSnapshot().pool.reads).toBe(0);
  });

  it('leases again when smaller requests drained the pool while its full grant was on the way', async () => {
    const leases: Array<ReturnType<typeof deferred<LeaseResult>>> = [];
    const lease = vi.fn<LedgerStore['lease']>(() => {
      const next = deferred<LeaseResult>();
      leases.push(next);
      return next.promise;
    });
    const grant = (index: number) =>
      leases[index].resolve({
        granted: { ...lease.mock.calls[index][1] },
        limits: DEFAULTS,
        paused: false,
      });
    const ledger = new UsageLedger(
      { lease },
      { defaults: DEFAULTS, baseLease: { reads: 100, writes: 20 }, now: clock().now },
    );
    const first = ledger.reserve({ reads: 100, writes: 0 });
    grant(0);
    await (await first).settle({ reads: 50, writes: 0 });
    // 50 left: a 256-unit read leases its shortfall, and a 1-unit poll takes from the pool meanwhile.
    const big = ledger.reserve({ reads: 256, writes: 0 });
    expect(lease.mock.calls[1][1]).toEqual({ reads: 206, writes: 0 });
    await ledger.reserve({ reads: 1, writes: 0 });
    grant(1);
    await vi.waitFor(() => expect(lease).toHaveBeenCalledTimes(3));
    grant(2);
    await expect(big).resolves.toMatchObject({ reserved: { reads: 256, writes: 0 } });
  });

  it('leases its whole cost again, so requests queued behind its first lease cannot leave it short', async () => {
    const leases: Array<ReturnType<typeof deferred<LeaseResult>>> = [];
    const lease = vi.fn<LedgerStore['lease']>(() => {
      const next = deferred<LeaseResult>();
      leases.push(next);
      return next.promise;
    });
    const grant = (index: number) =>
      leases[index].resolve({
        granted: { ...lease.mock.calls[index][1] },
        limits: DEFAULTS,
        paused: false,
      });
    const ledger = new UsageLedger(
      { lease },
      { defaults: DEFAULTS, baseLease: { reads: 100, writes: 20 }, now: clock().now },
    );
    const first = ledger.reserve({ reads: 100, writes: 0 });
    grant(0);
    await (await first).settle({ reads: 40, writes: 0 });
    // 60 left. An attempts page leases its shortfall; two polls take from the pool meanwhile,
    // and a progress page and an interface read queue behind that lease.
    const page = ledger.reserve({ reads: 1_700, writes: 0 });
    expect(lease.mock.calls[1][1]).toEqual({ reads: 1_640, writes: 0 });
    await ledger.reserve({ reads: 1, writes: 0 });
    await ledger.reserve({ reads: 1, writes: 0 });
    const progress = ledger.reserve({ reads: 1_280, writes: 0 });
    const settings = ledger.reserve({ reads: 256, writes: 0 });
    grant(1);
    // 1,698 is 2 short. The queued requests take 1,536 of it, so asking for the 2 (or a doubled
    // lease of 400) would leave the page short again: it asks for its whole 1,700.
    await vi.waitFor(() => expect(lease).toHaveBeenCalledTimes(3));
    expect(lease.mock.calls[2][1]).toEqual({ reads: 1_700, writes: 0 });
    await expect(progress).resolves.toMatchObject({ reserved: { reads: 1_280 } });
    await expect(settings).resolves.toMatchObject({ reserved: { reads: 256 } });
    grant(2);
    await expect(page).resolves.toMatchObject({ reserved: { reads: 1_700, writes: 0 } });
    expect(lease).toHaveBeenCalledTimes(3);
    expect(ledger.ledgerSnapshot().pool.reads).toBe(162);
  });

  it('leases each kind of its cost again, also one the pool covered when it asked', async () => {
    const leases: Array<ReturnType<typeof deferred<LeaseResult>>> = [];
    const lease = vi.fn<LedgerStore['lease']>(() => {
      const next = deferred<LeaseResult>();
      leases.push(next);
      return next.promise;
    });
    const grant = (index: number) =>
      leases[index].resolve({
        granted: { ...lease.mock.calls[index][1] },
        limits: DEFAULTS,
        paused: false,
      });
    const ledger = new UsageLedger(
      { lease },
      { defaults: DEFAULTS, baseLease: { reads: 100, writes: 20 }, now: clock().now },
    );
    const first = ledger.reserve({ reads: 300, writes: 20 });
    grant(0);
    await (await first).settle({ reads: 0, writes: 0 });
    // The pool covers a progress upload's reads but not its writes, so its lease asks for
    // writes only; a page read takes the reads meanwhile.
    const upload = ledger.reserve({ reads: 256, writes: 173 });
    expect(lease.mock.calls[1][1]).toEqual({ reads: 0, writes: 153 });
    await ledger.reserve({ reads: 256, writes: 0 });
    grant(1);
    // Short of reads now. Leasing only reads would let an attempt set take the writes while
    // that lease is on its way, and the next lease would lack reads again: it asks for both.
    await vi.waitFor(() => expect(lease).toHaveBeenCalledTimes(3));
    expect(lease.mock.calls[2][1]).toEqual({ reads: 256, writes: 173 });
    await ledger.reserve({ reads: 0, writes: 17 });
    grant(2);
    await expect(upload).resolves.toMatchObject({
      reserved: { reads: 256, writes: 173 },
    });
    expect(lease).toHaveBeenCalledTimes(3);
    expect(ledger.ledgerSnapshot().pool).toEqual({ reads: 44, writes: 156 });
  });

  it('asks a kind the pool still covers for its cost alone when it leases again, and keeps its lease size', async () => {
    const time = clock();
    const leases: Array<ReturnType<typeof deferred<LeaseResult>>> = [];
    const lease = vi.fn<LedgerStore['lease']>(() => {
      const next = deferred<LeaseResult>();
      leases.push(next);
      return next.promise;
    });
    const grant = (index: number) =>
      leases[index].resolve({
        granted: { ...lease.mock.calls[index][1] },
        limits: DEFAULTS,
        paused: false,
      });
    const ledger = new UsageLedger(
      { lease },
      { defaults: DEFAULTS, baseLease: { reads: 1_000, writes: 20 }, now: time.now },
    );
    const first = ledger.reserve({ reads: 1, writes: 1 });
    grant(0);
    await (await first).settle({ reads: 0, writes: 0 });
    // Half a minute later a progress upload leases the writes it lacks, and a like takes 2 of
    // the 20 writes while that lease is on its way.
    time.advance(30_000);
    const upload = ledger.reserve({ reads: 256, writes: 173 });
    expect(lease.mock.calls[1][1]).toEqual({ reads: 0, writes: 153 });
    await ledger.reserve({ reads: 5, writes: 2 });
    grant(1);
    // 2 writes short, so it leases again. The pool still holds 995 reads: it asks for its 256,
    // not a doubled read lease of 2,000 that would only sit in the pool.
    await vi.waitFor(() => expect(lease).toHaveBeenCalledTimes(3));
    expect(lease.mock.calls[2][1]).toEqual({ reads: 256, writes: 173 });
    grant(2);
    await expect(upload).resolves.toMatchObject({
      reserved: { reads: 256, writes: 173 },
    });
    expect(ledger.ledgerSnapshot().pool).toEqual({ reads: 995, writes: 171 });
    // Reads did not run out: their lease size and time stay. So when they do run out, 70 s
    // after the last read lease (40 s after that top-up), the size stays instead of doubling.
    expect(ledger.ledgerSnapshot().leaseSize.reads).toBe(1_000);
    expect(ledger.ledgerSnapshot().lastLeaseAt.reads).toBe(START.getTime());
    time.advance(40_000);
    const page = ledger.reserve({ reads: 996, writes: 0 });
    expect(lease.mock.calls[3][1]).toEqual({ reads: 1_000, writes: 0 });
    grant(3);
    await expect(page).resolves.toMatchObject({ reserved: { reads: 996, writes: 0 } });
  });

  it('the anonymous pool says anonymous-budget when its share is spent', async () => {
    const lease = vi.fn(async (): Promise<LeaseResult> => ({
      granted: { reads: 0, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    }));
    const ledger = new UsageLedger(
      { lease },
      { defaults: DEFAULTS, now: clock().now, scope: 'anonymous' },
    );
    await expect(ledger.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      code: 'resource-exhausted',
      reason: 'anonymous-budget',
      retryAt: new Date('2026-11-29T08:00:00Z').getTime(),
    });
  });

  it('asks for the whole shortfall when one request needs more than a lease', async () => {
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: clock().now });
    await ledger.reserve({ reads: 3_000, writes: 0 });
    expect(lease.mock.calls[0][1]).toEqual({ reads: 3_000, writes: 0 });
  });

  it('doubles the lease while leases run out within a minute, up to the cap, and resets after five idle minutes', async () => {
    const time = clock();
    const { store, lease } = grantingStore({ reads: 1_000_000, writes: 1_000 });
    const ledger = new UsageLedger(store, {
      defaults: DEFAULTS,
      now: time.now,
      baseLease: { reads: 100, writes: 10 },
      maxLease: { reads: 800, writes: 10 },
    });
    // Each request is one read more than the pool holds, so every want is the lease size.
    const leaseOnce = async () => {
      await ledger.reserve({ reads: ledger.ledgerSnapshot().pool.reads + 1, writes: 0 });
      return lease.mock.calls.at(-1)![1].reads;
    };
    const sizes: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      sizes.push(await leaseOnce());
      time.advance(10_000);
    }
    expect(sizes).toEqual([100, 200, 400, 800, 800, 800]);
    expect(ledger.ledgerSnapshot().leaseSize.reads).toBe(800);

    // Between one and five minutes after the last lease: the size stays.
    time.advance(120_000);
    expect(await leaseOnce()).toBe(800);

    // Over five minutes idle: back to the base size.
    time.advance(301_000);
    expect(await leaseOnce()).toBe(100);
  });

  it('drops the pool and the lease history when the Pacific day changes', async () => {
    const time = clock(new Date('2026-11-29T07:59:00Z'));
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: time.now });
    const reservation = await ledger.reserve({ reads: 10, writes: 1 });
    expect(lease.mock.calls[0][0]).toBe('2026-11-28');
    time.set(new Date('2026-11-29T08:00:00Z'));
    reservation.settle({ reads: 0, writes: 0 }); // yesterday's refund is lost
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease.mock.calls[1][0]).toBe('2026-11-29');
    expect(lease.mock.calls[1][1]).toEqual({ reads: 500, writes: 0 });
    expect(ledger.ledgerSnapshot()).toMatchObject({
      day: '2026-11-29',
      pool: { reads: 499, writes: 0 },
      leases: 1,
    });
  });

  it('keeps a grant that arrives after midnight out of the new day', async () => {
    const time = clock(new Date('2026-11-29T07:59:59Z'));
    const pending = deferred<LeaseResult>();
    const lease = vi.fn<LedgerStore['lease']>(() => pending.promise);
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: time.now });
    const before = ledger.reserve({ reads: 1, writes: 0 });
    // A request of the new day rolls the pool while yesterday's lease is still in flight.
    time.set(new Date('2026-11-29T08:00:01Z'));
    const after = ledger.reserve({ reads: 1, writes: 0 });
    lease.mockResolvedValue({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    pending.resolve({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    await Promise.all([before, after]);
    expect(lease.mock.calls.map((call) => call[0])).toEqual(['2026-11-28', '2026-11-29']);
    // Only today's grant is in today's pool.
    expect(ledger.ledgerSnapshot()).toMatchObject({
      day: '2026-11-29',
      pool: { reads: 498 },
      granted: { reads: 500 },
    });
  });

  it('keeps a partial grant for smaller requests when a large one cannot be covered', async () => {
    const time = clock();
    const { store, lease } = grantingStore({ reads: 300, writes: 1_000 });
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: time.now });
    const error = await ledger
      .reserve({ reads: 400, writes: 0 })
      .catch((reason) => reason);
    expect(error).toBeInstanceOf(CloudError);
    expect(error).toMatchObject({
      code: 'resource-exhausted',
      reason: 'daily-budget',
      httpStatus: 503,
      retryAt: new Date('2026-11-29T08:00:00Z').getTime(),
    });
    expect(ledger.ledgerSnapshot().pool.reads).toBe(300);
    await ledger.reserve({ reads: 250, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(1);
  });

  it('serialises leases: concurrent reservations wait for the one in flight, then re-check', async () => {
    const pending = deferred<LeaseResult>();
    const lease = vi.fn<LedgerStore['lease']>(() => pending.promise);
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: clock().now });
    const reservations = Array.from({ length: 5 }, () =>
      ledger.reserve({ reads: 50, writes: 0 }),
    );
    await Promise.resolve();
    expect(lease).toHaveBeenCalledTimes(1);
    pending.resolve({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    await Promise.all(reservations);
    expect(lease).toHaveBeenCalledTimes(1);
    expect(ledger.ledgerSnapshot().pool.reads).toBe(250);
  });

  it('lets a waiter lease again when the shared lease was granted in full but did not cover it', async () => {
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: clock().now });
    const [a, b] = await Promise.all([
      ledger.reserve({ reads: 450, writes: 0 }),
      ledger.reserve({ reads: 450, writes: 0 }),
    ]);
    expect(a.reserved.reads + b.reserved.reads).toBe(900);
    expect(lease).toHaveBeenCalledTimes(2);
  });

  it('stops leasing after a short grant, even when refunds cover the caller meanwhile', async () => {
    const time = clock();
    const { store, lease } = grantingStore({ reads: 700, writes: 1_000 });
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: time.now });
    const first = await ledger.reserve({ reads: 500, writes: 0 }); // the whole first lease
    const pending = ledger.reserve({ reads: 100, writes: 0 }); // leases: only 200 are left
    first.settle({ reads: 0, writes: 0 }); // a refund lands while that lease is in flight
    await pending;
    expect(lease.mock.calls.map((call) => call[1].reads)).toEqual([500, 1_000]);
    // The day has nothing more to lease: the next shortfall fails without asking Firestore.
    await expect(ledger.reserve({ reads: 700, writes: 0 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(lease).toHaveBeenCalledTimes(2);
    time.advance(60_001);
    await expect(ledger.reserve({ reads: 700, writes: 0 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(lease).toHaveBeenCalledTimes(3);
  });

  it('grants nothing while paused, and backs off for a minute before asking again', async () => {
    const time = clock();
    const lease = vi.fn(async (): Promise<LeaseResult> => ({
      granted: { reads: 0, writes: 0 },
      limits: DEFAULTS,
      paused: true,
    }));
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: time.now });
    await expect(ledger.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      code: 'resource-exhausted',
      reason: 'daily-budget',
    });
    await expect(ledger.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    // A pause stops writes too, although that lease asked for reads only.
    await expect(ledger.reserve({ reads: 0, writes: 1 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(lease).toHaveBeenCalledTimes(1);
    time.advance(60_001);
    lease.mockResolvedValueOnce({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(2);
  });

  it('blocks only the kind that came back short: reads still lease while writes are spent', async () => {
    const time = clock();
    const { store, lease } = grantingStore({ reads: 10_000, writes: 20 });
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: time.now });
    // The first lease asks for 500 reads and 100 writes; only 20 writes are left.
    (await ledger.reserve({ reads: 1, writes: 1 })).settle({ reads: 1, writes: 1 });
    expect(ledger.ledgerSnapshot().pool).toEqual({ reads: 499, writes: 19 });
    // More writes than the pool holds: refused without asking Firestore again.
    await expect(ledger.reserve({ reads: 0, writes: 25 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(lease).toHaveBeenCalledTimes(1);
    // What the pool still holds is served, and reads are not spent: they lease again.
    await ledger.reserve({ reads: 0, writes: 19 });
    await ledger.reserve({ reads: 600, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(2);
    expect(lease.mock.calls[1][1]).toEqual({ reads: 1_000, writes: 0 });
    // A minute later writes are asked about again, still spent, and refused for two minutes.
    time.advance(60_001);
    await expect(ledger.reserve({ reads: 1, writes: 1 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(lease).toHaveBeenCalledTimes(3);
    await ledger.reserve({ reads: 1, writes: 0 });
    time.advance(60_000);
    await expect(ledger.reserve({ reads: 0, writes: 1 })).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(lease).toHaveBeenCalledTimes(3);
  });

  it('backs off probes of a spent day: 1, 2, 4, 8, then every 15 minutes', async () => {
    const time = clock();
    const nothing: LeaseResult = {
      granted: { reads: 0, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    };
    const lease = vi.fn(async (): Promise<LeaseResult> => nothing);
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: time.now });
    /** A request every 30 s for `minutes`: the minutes at which the ledger was asked. */
    const probe = async (from: number, minutes: number) => {
      const asked: number[] = [];
      for (let minute = from; minute <= from + minutes; minute += 0.5) {
        time.set(new Date(START.getTime() + minute * 60_000));
        const before = lease.mock.calls.length;
        await ledger.reserve({ reads: 1, writes: 0 }).catch(() => {});
        if (lease.mock.calls.length > before) asked.push(minute);
      }
      return asked;
    };
    expect(await probe(0, 60)).toEqual([0, 1, 3, 7, 15, 30, 45, 60]);
    // A full grant starts the back-off over.
    lease.mockResolvedValueOnce({ ...nothing, granted: { reads: 500, writes: 0 } });
    time.set(new Date(START.getTime() + 75 * 60_000));
    await ledger.reserve({ reads: 500, writes: 0 });
    expect(await probe(75.5, 3)).toEqual([75.5, 76.5, 78.5]);
  });

  it('tells the reservation that starts a lease what it is: new, renewal, probe or repay', async () => {
    const time = clock();
    const { store } = grantingStore({ reads: 1_000, writes: 1_000 });
    const ledger = new UsageLedger(store, { defaults: DEFAULTS, now: time.now });
    const heard: LeaseKind[] = [];
    const onLease = (kind: LeaseKind) => heard.push(kind);
    // The instance's first lease of the day (500 reads), while another reservation waits for it.
    const waiter: LeaseKind[] = [];
    await Promise.all([
      ledger.reserve({ reads: 400, writes: 0 }, onLease),
      ledger.reserve({ reads: 100, writes: 0 }, (kind) => waiter.push(kind)),
    ]);
    expect(heard).toEqual(['new']);
    expect(waiter).toEqual([]);
    // The pool ran out: a renewal, granted only in part (500 of 1,000), so reads are spent.
    await ledger.reserve({ reads: 100, writes: 0 }, onLease);
    expect(heard).toEqual(['new', 'renewal']);
    // Refused without asking while the wait lasts, then asked again: a probe.
    await expect(
      ledger.reserve({ reads: 500, writes: 0 }, onLease),
    ).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    time.advance(60_001);
    await expect(
      ledger.reserve({ reads: 500, writes: 0 }, onLease),
    ).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(heard).toEqual(['new', 'renewal', 'probe']);
    // A document bigger than reserved: its settle records the excess.
    const reservation = await ledger.reserve({ reads: 100, writes: 0 }, onLease);
    await reservation.settle({ reads: 600, writes: 0 });
    expect(heard).toEqual(['new', 'renewal', 'probe', 'repay']);
  });

  it('fails closed when a lease takes too long, starts no other meanwhile, and keeps its late grant', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = deferred<LeaseResult>();
    const lease = vi.fn<LedgerStore['lease']>(() => pending.promise);
    const ledger = new UsageLedger(
      { lease },
      { defaults: DEFAULTS, now: clock().now, leaseTimeoutMs: 5 },
    );
    const failures = await Promise.all(
      [1, 2].map(() => ledger.reserve({ reads: 1, writes: 0 }).catch((reason) => reason)),
    );
    for (const failure of failures) {
      expect(failure).toMatchObject({ code: 'unavailable', reason: 'ledger' });
    }
    expect(error).toHaveBeenCalledWith('[cloud] usage ledger lease timed out');
    // Still running: the next request fails at once instead of starting a second lease.
    await expect(ledger.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      reason: 'ledger',
    });
    expect(lease).toHaveBeenCalledTimes(1);
    pending.resolve({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    await vi.waitFor(() => expect(ledger.ledgerSnapshot().pool.reads).toBe(500));
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the store fails, and asks again on the next request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const lease = vi
      .fn<LedgerStore['lease']>()
      .mockRejectedValueOnce(Object.assign(new Error('down'), { code: 14 }));
    lease.mockResolvedValueOnce({
      granted: { reads: 500, writes: 0 },
      limits: DEFAULTS,
      paused: false,
    });
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: clock().now });
    await expect(ledger.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      code: 'unavailable',
      reason: 'ledger',
      httpStatus: 503,
    });
    expect(ledger.ledgerSnapshot().pool.reads).toBe(0);
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(2);
  });

  it('says firestore-quota until the reset when Firestore refuses a lease for its own quota', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = deferred<LeaseResult>();
    const lease = vi
      .fn<LedgerStore['lease']>()
      .mockImplementationOnce(() => pending.promise)
      .mockRejectedValueOnce(Object.assign(new Error('quota'), { code: 429 }))
      .mockResolvedValueOnce({
        granted: { reads: 500, writes: 0 },
        limits: DEFAULTS,
        paused: false,
      });
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: clock().now });
    // On Spark the day's free reads ran out: Firestore refuses the ledger's own reads too. The
    // lease and its waiters answer as an operation Firestore refused would, with the reset
    // (Pacific midnight), so the browser pauses instead of reporting a network failure.
    const reservations = [1, 2, 3].map(() =>
      ledger.reserve({ reads: 1, writes: 0 }).catch((error: unknown) => error),
    );
    pending.reject(Object.assign(new Error('quota'), { code: 8 }));
    const reset = new Date('2026-11-29T08:00:00Z').getTime();
    for (const error of await Promise.all(reservations)) {
      expect(error).toBeInstanceOf(CloudError);
      expect(error).toMatchObject({
        code: 'resource-exhausted',
        reason: 'firestore-quota',
        retryAt: reset,
        httpStatus: 503,
      });
    }
    // Over REST the refusal can come as HTTP 429.
    await expect(ledger.reserve({ reads: 1, writes: 0 })).rejects.toMatchObject({
      reason: 'firestore-quota',
      retryAt: reset,
    });
    // Nothing is remembered: the next request asks again.
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(3);
  });

  it('fails every waiter of a lease that failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = deferred<LeaseResult>();
    const lease = vi.fn<LedgerStore['lease']>(() => pending.promise);
    const ledger = new UsageLedger({ lease }, { defaults: DEFAULTS, now: clock().now });
    const reservations = [1, 2, 3].map(() =>
      ledger.reserve({ reads: 1, writes: 0 }).catch((error) => error),
    );
    pending.reject(new Error('down'));
    const errors = await Promise.all(reservations);
    expect(
      errors.every((error) => error instanceof CloudError && error.reason === 'ledger'),
    ).toBe(true);
    expect(lease).toHaveBeenCalledTimes(1);
  });

  it('leases an anonymous pool with its scope, so the store holds it to its share', async () => {
    const { store, lease } = grantingStore();
    const ledger = new UsageLedger(store, {
      defaults: DEFAULTS,
      now: clock().now,
      scope: 'anonymous',
    });
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledWith(
      '2026-11-28',
      { reads: 500, writes: 0 },
      DEFAULTS,
      'anonymous',
    );
  });

  it('refuses costs that are not whole non-negative numbers', async () => {
    const ledger = new UsageLedger(grantingStore().store, {
      defaults: DEFAULTS,
      now: clock().now,
    });
    await expect(ledger.reserve({ reads: -1, writes: 0 })).rejects.toThrow(
      'non-negative integer',
    );
    await expect(ledger.reserve({ reads: 1.5, writes: 0 })).rejects.toThrow(
      'non-negative integer',
    );
    await expect(ledger.reserve({ reads: 0, writes: 0 })).resolves.toBeDefined();
  });
});

/**
 * Just enough Firestore for firestoreLedgerStore. Transactions interleave like real ones: an
 * attempt reads, yields, and commits only when nothing it read changed meanwhile. Otherwise it
 * is aborted, retried while attempts remain and then failed with ABORTED, as the SDK does.
 * `abortFirstAttempts` aborts that many attempts more, as contention would.
 */
function memoryFirestore({ abortFirstAttempts = 0 } = {}) {
  const docs = new Map<string, DocumentData>();
  const versions = new Map<string, number>();
  let aborts = abortFirstAttempts;
  const reads = { count: 0 };
  const calls: Array<{ maxAttempts?: number }> = [];
  const others = () => new Promise<void>((resolve) => setImmediate(resolve));
  const db = {
    collection(name: string) {
      return { doc: (id: string) => ({ id, path: `${name}/${id}` }) };
    },
    async runTransaction<T>(
      run: (transaction: unknown) => Promise<T>,
      options: { maxAttempts?: number } = {},
    ) {
      calls.push(options);
      const maxAttempts = options.maxAttempts ?? 5;
      for (let tries = 1; ; tries += 1) {
        const seen = new Map<string, number>();
        const writes: Array<[string, DocumentData]> = [];
        const transaction = {
          async getAll(...refs: Array<{ path: string }>) {
            reads.count += refs.length;
            const snapshots = refs.map((ref) => {
              seen.set(ref.path, versions.get(ref.path) ?? 0);
              const data = docs.get(ref.path);
              return { exists: data !== undefined, data: () => data };
            });
            await others(); // other transactions may commit before this one does
            return snapshots;
          },
          set(ref: { path: string }, data: DocumentData, options?: { merge?: boolean }) {
            writes.push([
              ref.path,
              options?.merge ? { ...docs.get(ref.path), ...data } : data,
            ]);
          },
        };
        const result = await run(transaction);
        await others();
        const changed = [...seen].some(
          ([path, version]) => (versions.get(path) ?? 0) !== version,
        );
        const forced = !changed && aborts > 0;
        if (forced) aborts -= 1;
        if (!changed && !forced) {
          for (const [path, data] of writes) {
            docs.set(path, data);
            versions.set(path, (versions.get(path) ?? 0) + 1);
          }
          return result;
        }
        if (tries >= maxAttempts) {
          throw Object.assign(new Error('Transaction aborted'), { code: 10 });
        }
      }
    },
  };
  return { db: db as unknown as Firestore, docs, reads, calls };
}

describe('Firestore ledger store', () => {
  it('records what is owed whatever the limit or a pause says, in the anonymous share too', async () => {
    const { db, docs } = memoryFirestore();
    docs.set('usageLedger/2026-11-28', { reads: 9_990, writes: 10, leases: 1 });
    docs.set('usageLedger/control', { paused: true });
    const result = await firestoreLedgerStore(db).lease(
      '2026-11-28',
      { reads: 100, writes: 0 },
      DEFAULTS,
      'anonymous',
      { reads: 500, writes: 0 },
    );
    expect(result.granted).toEqual({ reads: 0, writes: 0 });
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({
      reads: 9_990 + 500 + LEASE_COST.reads,
      writes: 10 + LEASE_COST.writes,
      anonymousReads: 500,
      leases: 2,
    });
  });

  it('records the grant plus its own cost, with the limits used', async () => {
    const { db, docs } = memoryFirestore();
    const result = await firestoreLedgerStore(db).lease(
      '2026-11-28',
      { reads: 500, writes: 100 },
      DEFAULTS,
    );
    expect(result).toEqual({
      granted: { reads: 500, writes: 100 },
      limits: DEFAULTS,
      paused: false,
    });
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({
      reads: 500 + LEASE_COST.reads,
      writes: 100 + LEASE_COST.writes,
      readLimit: DEFAULTS.reads,
      writeLimit: DEFAULTS.writes,
      leases: 1,
    });
  });

  it('retries contention itself, counting the reads of every attempt', async () => {
    const { db, docs, calls } = memoryFirestore({ abortFirstAttempts: 2 });
    await firestoreLedgerStore(db, { retryDelayMs: 0 }).lease(
      '2026-11-28',
      { reads: 10, writes: 0 },
      DEFAULTS,
    );
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({
      reads: 10 + 3 * LEASE_COST.reads,
      writes: 1,
    });
    // One SDK attempt per call: its own retry of an aborted REST transaction waits 30–90 s.
    expect(calls).toEqual([{ maxAttempts: 1 }, { maxAttempts: 1 }, { maxAttempts: 1 }]);
  });

  it('gives up after five attempts, and never retries a quota error', async () => {
    const contended = memoryFirestore({ abortFirstAttempts: 5 });
    await expect(
      firestoreLedgerStore(contended.db, { retryDelayMs: 0 }).lease(
        '2026-11-28',
        { reads: 10, writes: 0 },
        DEFAULTS,
      ),
    ).rejects.toMatchObject({ code: 10 });
    expect(contended.reads.count).toBe(5 * LEASE_COST.reads);
    expect(contended.docs.size).toBe(0);

    const { db } = memoryFirestore();
    const runTransaction = vi.fn(async () => {
      throw Object.assign(new Error('quota'), { code: 8 });
    });
    await expect(
      firestoreLedgerStore(
        { ...db, collection: db.collection, runTransaction } as never,
        {
          retryDelayMs: 0,
        },
      ).lease('2026-11-28', { reads: 10, writes: 0 }, DEFAULTS),
    ).rejects.toMatchObject({ code: 8 });
    expect(runTransaction).toHaveBeenCalledTimes(1);
  });

  it('never grants past the limit, its own cost included', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    // Under 100 of a kind there is no reserve (1%, see the next test).
    const limits = { reads: 99, writes: 10 };
    expect(leaseReserve(limits)).toEqual({ reads: 0, writes: 0 });
    const first = await store.lease('2026-11-28', { reads: 90, writes: 5 }, limits);
    expect(first.granted).toEqual({ reads: 90, writes: 5 });
    const second = await store.lease('2026-11-28', { reads: 90, writes: 5 }, limits);
    expect(second.granted).toEqual({ reads: 99 - 92 - 2, writes: 10 - 6 - 1 });
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({ reads: 99, writes: 10 });
    // Nothing left: nothing granted and nothing written.
    const third = await store.lease('2026-11-28', { reads: 1, writes: 0 }, limits);
    expect(third.granted).toEqual({ reads: 0, writes: 0 });
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({
      reads: 99,
      writes: 10,
      leases: 2,
    });
  });

  it('keeps the last 1% of each kind for leases: one kind running out does not stop the other', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    const day = () => docs.get('usageLedger/2026-11-28');
    expect(leaseReserve(DEFAULTS)).toEqual({ reads: 100, writes: 10 });
    expect(leaseReserve({ reads: 500_000, writes: 100_000 })).toEqual({
      reads: 4_000,
      writes: 1_000,
    });
    docs.set('usageLedger/2026-11-28', { reads: 0, writes: 985, leases: 3 });
    // Operations get only what is left above the reserve: 1,000 − 985 − 1 (this lease) − 10.
    let result = await store.lease('2026-11-28', { reads: 0, writes: 20 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 0, writes: 4 });
    expect(day()).toMatchObject({ reads: 2, writes: 990, leases: 4 });
    // No writes for operations any more, but reads still lease, each recording its own write.
    result = await store.lease('2026-11-28', { reads: 500, writes: 20 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 500, writes: 0 });
    expect(day()).toMatchObject({ reads: 504, writes: 991, leases: 5 });
    result = await store.lease('2026-11-28', { reads: 0, writes: 1 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 0, writes: 0 });
    expect(day()).toMatchObject({ leases: 5 });
    // The other way round: reads at their line, writes still lease (each lease reads twice).
    // This lease also records the 2 reads of the one before, which granted nothing.
    docs.set('usageLedger/2026-11-28', { reads: 9_896, writes: 0, leases: 9 });
    result = await store.lease('2026-11-28', { reads: 10, writes: 5 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 0, writes: 5 });
    expect(day()).toMatchObject({ reads: 9_900, writes: 6, leases: 10 });
  });

  it('records the reads of leases that could not record them in the next one that does', async () => {
    const { db, docs } = memoryFirestore({ abortFirstAttempts: 5 });
    const store = firestoreLedgerStore(db, { retryDelayMs: 0 });
    const day = () => docs.get('usageLedger/2026-11-28');
    // Five attempts, all aborted: 10 reads billed, nothing recorded.
    await expect(
      store.lease('2026-11-28', { reads: 10, writes: 0 }, DEFAULTS),
    ).rejects.toMatchObject({ code: 10 });
    expect(docs.size).toBe(0);
    // A probe of a paused day grants nothing and records nothing either: 2 reads more.
    docs.set('usageLedger/control', { paused: true });
    await store.lease('2026-11-28', { reads: 10, writes: 0 }, DEFAULTS);
    expect(day()).toBeUndefined();
    docs.delete('usageLedger/control');
    await store.lease('2026-11-28', { reads: 10, writes: 0 }, DEFAULTS);
    expect(day()).toMatchObject({ reads: 10 + 2 + 12, writes: 1, leases: 1 });
    // Recorded once: the lease after carries nothing.
    await store.lease('2026-11-28', { reads: 10, writes: 0 }, DEFAULTS);
    expect(day()).toMatchObject({ reads: 24 + 10 + 2, leases: 2 });
  });

  it('holds anonymous pools to a fifth of each limit, within the limit of all', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    const day = () => docs.get('usageLedger/2026-11-28');
    expect(anonymousLimits(DEFAULTS)).toEqual({ reads: 2_000, writes: 200 });
    expect(anonymousLimits({ reads: 500_000, writes: 100_000 })).toEqual({
      reads: 100_000,
      writes: 20_000,
    });
    let result = await store.lease(
      '2026-11-28',
      { reads: 1_500, writes: 150 },
      DEFAULTS,
      'anonymous',
    );
    expect(result.granted).toEqual({ reads: 1_500, writes: 150 });
    result = await store.lease(
      '2026-11-28',
      { reads: 1_500, writes: 150 },
      DEFAULTS,
      'anonymous',
    );
    expect(result.granted).toEqual({ reads: 500, writes: 50 });
    expect(day()).toMatchObject({
      reads: 2_000 + 2 * LEASE_COST.reads,
      writes: 200 + 2 * LEASE_COST.writes,
      anonymousReads: 2_000,
      anonymousWrites: 200,
      leases: 2,
    });
    // Its share spent: an anonymous pool gets nothing more, every other pool still leases.
    result = await store.lease(
      '2026-11-28',
      { reads: 1, writes: 1 },
      DEFAULTS,
      'anonymous',
    );
    expect(result.granted).toEqual({ reads: 0, writes: 0 });
    result = await store.lease('2026-11-28', { reads: 1_000, writes: 100 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 1_000, writes: 100 });
    expect(day()).toMatchObject({ anonymousReads: 2_000, anonymousWrites: 200 });
    // And the limit of all still holds for anonymous pools.
    docs.set('usageLedger/2026-11-28', { reads: 9_800, writes: 0, leases: 9 });
    result = await store.lease(
      '2026-11-28',
      { reads: 1_000, writes: 0 },
      DEFAULTS,
      'anonymous',
    );
    expect(result.granted.reads).toBeLessThanOrEqual(
      10_000 - 9_800 - leaseReserve(DEFAULTS).reads,
    );
    // A broken anonymous count counts as spent.
    docs.set('usageLedger/2026-11-28', { reads: 0, writes: 0, anonymousReads: 'x' });
    result = await store.lease(
      '2026-11-28',
      { reads: 5, writes: 0 },
      DEFAULTS,
      'anonymous',
    );
    expect(result.granted.reads).toBe(0);
  });

  it('stops granting reads too once the write budget cannot record a lease', async () => {
    const { db, docs } = memoryFirestore();
    docs.set('usageLedger/2026-11-28', { reads: 0, writes: 1_000 });
    const result = await firestoreLedgerStore(db).lease(
      '2026-11-28',
      { reads: 500, writes: 0 },
      DEFAULTS,
    );
    expect(result.granted).toEqual({ reads: 0, writes: 0 });
  });

  it('takes limits and the pause switch from usageLedger/control', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    docs.set('usageLedger/control', { day: '2026-11-28', readLimit: 50, writeLimit: 5 });
    let result = await store.lease('2026-11-28', { reads: 500, writes: 100 }, DEFAULTS);
    expect(result).toEqual({
      granted: { reads: 48, writes: 4 },
      limits: { reads: 50, writes: 5 },
      paused: false,
    });

    docs.set('usageLedger/control', {
      paused: true,
      day: '2026-11-29',
      readLimit: 1_000,
    });
    result = await store.lease('2026-11-29', { reads: 500, writes: 100 }, DEFAULTS);
    expect(result).toEqual({
      granted: { reads: 0, writes: 0 },
      limits: { reads: 1_000, writes: 1_000 },
      paused: true,
    });
    expect(docs.has('usageLedger/2026-11-29')).toBe(false);

    docs.set('usageLedger/control', { paused: false, readLimit: null });
    result = await store.lease('2026-11-29', { reads: 500, writes: 100 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 500, writes: 100 });
  });

  it('holds console limits on the day they name only, and never over a deployment 0', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    // Raised for the 28th: the 29th and later days keep the deployment's own limits.
    docs.set('usageLedger/control', {
      day: '2026-11-28',
      readLimit: 2_000_000,
      writeLimit: 200_000,
    });
    expect(
      (await store.lease('2026-11-28', { reads: 1, writes: 1 }, DEFAULTS)).limits,
    ).toEqual({ reads: 2_000_000, writes: 200_000 });
    for (const day of ['2026-11-29', '2026-12-05']) {
      expect((await store.lease(day, { reads: 1, writes: 1 }, DEFAULTS)).limits).toEqual(
        DEFAULTS,
      );
    }
    // Without a day, or with one that is not a date string, they hold on no day.
    for (const control of [
      { readLimit: 2_000_000 },
      { day: 20261128, readLimit: 2_000_000 },
      { day: '2026/11/28', readLimit: 2_000_000 },
    ]) {
      docs.set('usageLedger/control', control);
      expect(
        (await store.lease('2026-11-28', { reads: 1, writes: 0 }, DEFAULTS)).limits.reads,
        JSON.stringify(control),
      ).toBe(DEFAULTS.reads);
    }
    // A deployment's limit of 0 is the kill switch: nothing the console says lifts it.
    docs.set('usageLedger/control', {
      day: '2026-11-28',
      readLimit: 2_000_000,
      writeLimit: 200_000,
    });
    const stopped = await store.lease(
      '2026-11-28',
      { reads: 500, writes: 100 },
      { reads: 0, writes: 0 },
    );
    expect(stopped).toEqual({
      granted: { reads: 0, writes: 0 },
      limits: { reads: 0, writes: 0 },
      paused: false,
    });
  });

  it('fails closed on a mistyped control document or a broken day document', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    docs.set('usageLedger/control', { paused: 'false' });
    expect(
      (await store.lease('2026-11-28', { reads: 5, writes: 0 }, DEFAULTS)).paused,
    ).toBe(true);

    docs.set('usageLedger/control', { day: '2026-11-28', readLimit: '200000' });
    let result = await store.lease('2026-11-28', { reads: 5, writes: 1 }, DEFAULTS);
    expect(result.limits.reads).toBe(0);
    expect(result.granted).toEqual({ reads: 0, writes: 0 });

    docs.delete('usageLedger/control');
    docs.set('usageLedger/2026-11-28', { reads: 'lots', writes: 3 });
    result = await store.lease('2026-11-28', { reads: 5, writes: 1 }, DEFAULTS);
    expect(result.granted).toEqual({ reads: 0, writes: 0 });
  });

  it('refuses a day id that is not a date', async () => {
    const { db } = memoryFirestore();
    await expect(
      firestoreLedgerStore(db).lease('control', { reads: 1, writes: 0 }, DEFAULTS),
    ).rejects.toThrow('Not a usage day');
  });
});

describe('the cap across instances', () => {
  it('never grants more than the day limit, however many instances lease at once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, docs, reads } = memoryFirestore({ abortFirstAttempts: 7 });
    const store = firestoreLedgerStore(db, { retryDelayMs: 0 });
    const limit = { reads: 5_000, writes: 600 };
    const time = clock();
    const instances = Array.from(
      { length: 8 },
      () =>
        new UsageLedger(store, {
          defaults: limit,
          now: time.now,
          baseLease: { reads: 150, writes: 20 },
          maxLease: { reads: 1_200, writes: 160 },
        }),
    );
    let spent = { reads: 0, writes: 0 };
    const refused: Record<string, number> = {};
    // Random-sized requests on every instance, until every instance is refused.
    let seed = 42;
    const random = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    const request = (index: number) => {
      const ledger = instances[index % instances.length];
      const cost = { reads: 1 + random(40), writes: random(4) };
      return ledger.reserve(cost).then(
        (reservation) => {
          const actual = {
            reads: random(cost.reads + 1),
            writes: random(cost.writes + 1),
          };
          reservation.settle(actual);
          spent = {
            reads: spent.reads + actual.reads,
            writes: spent.writes + actual.writes,
          };
        },
        (error) => {
          // A spent day, or contention that outlasted a lease's attempts (fails closed).
          expect(['daily-budget', 'ledger']).toContain(error.reason);
          refused[error.reason] = (refused[error.reason] ?? 0) + 1;
        },
      );
    };
    // Waves of 24, three per instance at once: leases from several instances still overlap,
    // but a failed lease does not fail every request of the run at once.
    for (let start = 0; start < 1_200; start += 24) {
      await Promise.all(
        Array.from({ length: 24 }, (_, offset) => request(start + offset)),
      );
    }
    const granted = instances.reduce(
      (sum, ledger) => ({
        reads: sum.reads + ledger.ledgerSnapshot().granted.reads,
        writes: sum.writes + ledger.ledgerSnapshot().granted.writes,
      }),
      { reads: 0, writes: 0 },
    );
    const day = docs.get('usageLedger/2026-11-28')!;
    expect(refused['daily-budget']).toBeGreaterThan(0);
    expect(day.reads).toBeLessThanOrEqual(limit.reads);
    expect(day.writes).toBeLessThanOrEqual(limit.writes);
    // Recorded = every grant plus every recorded lease's own cost.
    expect(granted.reads).toBeLessThanOrEqual(day.reads - 2 * day.leases);
    expect(granted.writes).toBe(day.writes - day.leases);
    expect(spent.reads).toBeLessThanOrEqual(granted.reads);
    expect(spent.writes).toBeLessThanOrEqual(granted.writes);
    // Reads no lease recorded come only from leases that granted nothing or failed: one per
    // kind per instance (the clock stands still, so a spent kind is asked once) plus each
    // failed one.
    const unrecorded = reads.count - (day.reads - granted.reads);
    const unrecordedLeases = 2 * instances.length + (refused.ledger ?? 0);
    expect(unrecorded).toBeGreaterThanOrEqual(0);
    expect(unrecorded).toBeLessThanOrEqual(LEASE_COST.reads * 5 * unrecordedLeases);
  });
});
