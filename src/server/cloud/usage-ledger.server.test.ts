// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentData, Firestore } from 'firebase-admin/firestore';
import { CloudError } from './errors.server';
import {
  firestoreLedgerStore,
  LEASE_COST,
  UsageLedger,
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
    overrun.settle({ reads: 510, writes: 0 });
    expect(ledger.ledgerSnapshot().pool.reads).toBe(-13);
    await ledger.reserve({ reads: 1, writes: 0 });
    expect(lease).toHaveBeenCalledTimes(2);
    // The shortfall covers the debt as well as the request.
    expect(lease.mock.calls[1][1].reads).toBeGreaterThanOrEqual(14);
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
      .mockRejectedValueOnce(Object.assign(new Error('quota'), { code: 8 }));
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
    const limits = { reads: 100, writes: 10 };
    const first = await store.lease('2026-11-28', { reads: 90, writes: 5 }, limits);
    expect(first.granted).toEqual({ reads: 90, writes: 5 });
    const second = await store.lease('2026-11-28', { reads: 90, writes: 5 }, limits);
    expect(second.granted).toEqual({ reads: 100 - 92 - 2, writes: 10 - 6 - 1 });
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({ reads: 100, writes: 10 });
    // Nothing left: nothing granted and nothing written.
    const third = await store.lease('2026-11-28', { reads: 1, writes: 0 }, limits);
    expect(third.granted).toEqual({ reads: 0, writes: 0 });
    expect(docs.get('usageLedger/2026-11-28')).toMatchObject({
      reads: 100,
      writes: 10,
      leases: 2,
    });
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
    docs.set('usageLedger/control', { readLimit: 50, writeLimit: 5 });
    let result = await store.lease('2026-11-28', { reads: 500, writes: 100 }, DEFAULTS);
    expect(result).toEqual({
      granted: { reads: 48, writes: 4 },
      limits: { reads: 50, writes: 5 },
      paused: false,
    });

    docs.set('usageLedger/control', { paused: true, readLimit: 1_000 });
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

  it('fails closed on a mistyped control document or a broken day document', async () => {
    const { db, docs } = memoryFirestore();
    const store = firestoreLedgerStore(db);
    docs.set('usageLedger/control', { paused: 'false' });
    expect(
      (await store.lease('2026-11-28', { reads: 5, writes: 0 }, DEFAULTS)).paused,
    ).toBe(true);

    docs.set('usageLedger/control', { readLimit: '200000' });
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
    // instance (the clock stands still, so a spent day is asked once) plus each failed one.
    const unrecorded = reads.count - (day.reads - granted.reads);
    const unrecordedLeases = instances.length + (refused.ledger ?? 0);
    expect(unrecorded).toBeGreaterThanOrEqual(0);
    expect(unrecorded).toBeLessThanOrEqual(LEASE_COST.reads * 5 * unrecordedLeases);
  });
});
