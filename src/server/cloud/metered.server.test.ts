// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  DocumentReference,
  Firestore,
  GeoPoint,
  Timestamp,
} from 'firebase-admin/firestore';
import { CloudError } from './errors.server';
import { AccountMeter } from './limits.server';
import {
  countReads,
  Metered,
  millisOf,
  plainData,
  queryReads,
  timestampFromMillis,
  toRawDoc,
  type MeteredTransaction,
} from './metered.server';
import type { Usage } from './usage-ledger.server';

/** Records every reservation and what it was settled with. */
function fakeLedger() {
  const reservations: Array<{ reserved: Usage; settled: Usage[] }> = [];
  const reserve = vi.fn(async (cost: Usage) => {
    const entry = { reserved: cost, settled: [] as Usage[] };
    reservations.push(entry);
    return {
      reserved: cost,
      settle: (actual: Usage) => entry.settled.push({ ...actual }),
    };
  });
  return { ledger: { reserve }, reservations, reserve };
}

function fakeRef(path: string, data?: Record<string, unknown>) {
  return {
    path,
    id: path.split('/').at(-1),
    get: vi.fn(async () => ({
      id: path.split('/').at(-1),
      exists: data !== undefined,
      data: () => data,
    })),
    set: vi.fn(async () => ({})),
    create: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
  };
}

/** A query whose answer has `total` documents, cut by whatever limit is applied. */
function fakeQuery(total: number) {
  const limited: number[] = [];
  const query = {
    limit: vi.fn((limit: number) => {
      limited.push(limit);
      const size = Math.min(total, limit);
      return {
        get: vi.fn(async () => ({ size, docs: [] })),
        count: () => ({ get: async () => ({ data: () => ({ count: size }) }) }),
        _limit: limit,
      };
    }),
  };
  return { query, limited };
}

interface FakeDbOptions {
  /** Attempts whose commit fails with ABORTED before one succeeds. */
  abortedCommits?: number;
}

function fakeDb({ abortedCommits = 0 }: FakeDbOptions = {}) {
  const commits: string[][] = [];
  const transactions: Array<Record<string, ReturnType<typeof vi.fn>>> = [];
  let aborts = abortedCommits;
  const db = {
    getAll: vi.fn(async (...refs: Array<{ id: string }>) =>
      refs.map((ref) => ({ id: ref.id, exists: false })),
    ),
    batch: vi.fn(() => {
      const ops: string[] = [];
      return {
        create: vi.fn(() => ops.push('create')),
        set: vi.fn(() => ops.push('set')),
        update: vi.fn(() => ops.push('update')),
        delete: vi.fn(() => ops.push('delete')),
        commit: vi.fn(async () => {
          commits.push(ops);
          return ops.map(() => ({}));
        }),
      };
    }),
    runTransaction: vi.fn(
      async (
        run: (transaction: unknown) => Promise<unknown>,
        { maxAttempts = 5 } = {},
      ) => {
        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const ops: string[] = [];
          const transaction = {
            get: vi.fn(async (target: { _limit?: number }) =>
              target._limit === undefined
                ? { exists: true, data: () => ({}) }
                : { size: Math.min(target._limit, 2) },
            ),
            getAll: vi.fn(async (...refs: unknown[]) =>
              refs.map(() => ({ exists: false })),
            ),
            create: vi.fn(() => ops.push('create')),
            set: vi.fn(() => ops.push('set')),
            update: vi.fn(() => ops.push('update')),
            delete: vi.fn(() => ops.push('delete')),
          };
          transactions.push(transaction);
          try {
            const result = await run(transaction);
            if (aborts > 0) {
              aborts -= 1;
              lastError = Object.assign(new Error('contention'), { code: 10 });
              continue;
            }
            commits.push(ops);
            return result;
          } catch (error) {
            // Feature errors end the transaction; Firestore retries only its own codes.
            throw error;
          }
        }
        throw lastError;
      },
    ),
  };
  return { db: db as unknown as Firestore, commits, transactions, raw: db };
}

function setup(options: FakeDbOptions = {}) {
  const { ledger, reservations, reserve } = fakeLedger();
  const { db, commits, transactions, raw } = fakeDb(options);
  const meter = new AccountMeter(
    { reads: 1_000, writes: 100 },
    { now: () => new Date('2026-11-28T12:00:00Z') },
  );
  const fs = new Metered({ db, ledger, account: { meter, uid: 'user-1' } });
  return { fs, db, raw, commits, transactions, reservations, reserve, meter };
}

describe('billing rules', () => {
  it('bills queries per document with a minimum of one, and count() per 1000 entries', () => {
    expect([0, 1, 7].map(queryReads)).toEqual([1, 1, 7]);
    expect([0, 1, 1000, 1001, 25_000].map(countReads)).toEqual([1, 1, 1, 2, 25]);
  });
});

describe('metered Firestore access', () => {
  it('reserves a query at its limit, applies the limit itself and settles what came back', async () => {
    const { fs, reservations, meter } = setup();
    const { query, limited } = fakeQuery(3);
    const snapshot = await fs.query(query as never, { limit: 50 });
    expect(snapshot.size).toBe(3);
    expect(limited).toEqual([50]);
    expect(reservations).toEqual([
      { reserved: { reads: 50, writes: 0 }, settled: [{ reads: 3, writes: 0 }] },
    ]);
    expect(meter.usageOf('user-1')).toEqual({ reads: 3, writes: 0 });
    expect(fs.cost()).toEqual({ reads: 3, writes: 0 });

    await fs.query(fakeQuery(0).query as never, { limit: 10 });
    expect(reservations[1].settled).toEqual([{ reads: 1, writes: 0 }]);
    expect(fs.cost()).toEqual({ reads: 4, writes: 0 });
  });

  it('refuses a query without a whole limit from 1 to 1000 before reserving anything', () => {
    const { fs, reserve } = setup();
    for (const limit of [0, -1, 1.5, 1001, Number.NaN]) {
      expect(() => fs.query(fakeQuery(1).query as never, { limit })).toThrow('limit');
    }
    expect(reserve).not.toHaveBeenCalled();
  });

  it('bills one read per document fetched, missing or not', async () => {
    const { fs, reservations, raw } = setup();
    const missing = fakeRef('users/user-1/meta/syncMarker');
    const snapshot = await fs.getDoc(missing as never);
    expect(snapshot.exists).toBe(false);
    await fs.getDocs([fakeRef('a/1'), fakeRef('a/2'), fakeRef('a/3')] as never);
    expect(raw.getAll).toHaveBeenCalledTimes(1);
    expect(await fs.getDocs([])).toEqual([]);
    expect(reservations.map((entry) => entry.settled[0])).toEqual([
      { reads: 1, writes: 0 },
      { reads: 3, writes: 0 },
    ]);
    expect(fs.cost()).toEqual({ reads: 4, writes: 0 });
  });

  it('counts up to a bound, reserving for the bound and settling for the real count', async () => {
    const { fs, reservations } = setup();
    const { query, limited } = fakeQuery(2_345);
    expect(await fs.count(query as never, { upTo: 10_000 })).toBe(2_345);
    expect(limited).toEqual([10_000]);
    expect(reservations[0]).toEqual({
      reserved: { reads: 10, writes: 0 },
      settled: [{ reads: 3, writes: 0 }],
    });
    expect(await fs.count(fakeQuery(50_000).query as never, { upTo: 10_000 })).toBe(
      10_000,
    );
    expect(reservations[1].settled).toEqual([{ reads: 10, writes: 0 }]);
  });

  it('bills every single write and delete as one write', async () => {
    const { fs, reservations } = setup();
    const ref = fakeRef('users/user-1/notes/law-114-01');
    await fs.set(ref as never, { content: 'x' });
    await fs.set(ref as never, { content: 'y' }, { merge: true });
    await fs.create(ref as never, { content: 'z' });
    await fs.update(ref as never, { content: 'w' });
    await fs.delete(ref as never);
    expect(ref.set).toHaveBeenNthCalledWith(2, { content: 'y' }, { merge: true });
    expect(reservations.map((entry) => entry.settled[0])).toEqual(
      Array(5).fill({ reads: 0, writes: 1 }),
    );
    expect(fs.cost()).toEqual({ reads: 0, writes: 5 });
  });

  it('commits a batch with the writes it counted, and refuses more than it declared', async () => {
    const { fs, commits, reservations } = setup();
    const a = fakeRef('a/1');
    await fs.commitBatch(
      (batch) => {
        batch.set(a as never, { n: 1 });
        batch.delete(a as never);
      },
      { writes: 3 },
    );
    expect(commits).toEqual([['set', 'delete']]);
    expect(reservations[0]).toEqual({
      reserved: { reads: 0, writes: 3 },
      settled: [{ reads: 0, writes: 2 }],
    });

    const error = await fs
      .commitBatch(
        (batch) => {
          batch.create(a as never, { n: 1 });
          batch.update(a as never, { n: 2 });
        },
        { writes: 1 },
      )
      .catch((reason) => reason);
    expect(error).toBeInstanceOf(CloudError);
    expect(error.code).toBe('internal');
    expect(commits).toHaveLength(1);
    expect(reservations[1].settled).toEqual([{ reads: 0, writes: 0 }]);

    expect(await fs.commitBatch(() => {}, { writes: 2 })).toEqual([]);
    expect(commits).toHaveLength(1);
    expect(() => fs.commitBatch(() => {}, { writes: 501 })).toThrow('writes');
  });

  it('forwards writes with exactly the arguments given, so the SDK keeps the object form', async () => {
    // update(ref, data, undefined) means field/value pairs to the SDK and throws.
    const { fs, raw, transactions } = setup();
    const a = fakeRef('a/1');
    await fs.commitBatch(
      (batch) => {
        batch.update(a as never, { n: 1 });
        batch.update(a as never, { n: 2 }, { exists: true });
        batch.delete(a as never);
      },
      { writes: 3 },
    );
    const batch = raw.batch.mock.results[0].value;
    expect(batch.update.mock.calls.map((args: unknown[]) => args.length)).toEqual([2, 3]);
    expect(batch.delete.mock.calls[0]).toHaveLength(1);
    await fs.update(a as never, { n: 3 });
    await fs.delete(a as never);
    expect(a.update.mock.calls[0]).toHaveLength(1);
    expect(a.delete.mock.calls[0]).toHaveLength(0);
    await fs.transaction(
      async (transaction) => {
        transaction.update(a as never, { n: 4 }).delete(a as never);
      },
      { maxAttempts: 1, maxReads: 0, maxWrites: 2 },
    );
    expect(transactions[0].update.mock.calls[0]).toHaveLength(2);
    expect(transactions[0].delete.mock.calls[0]).toHaveLength(1);
  });

  it('reserves a transaction for every attempt and settles reads of all attempts but writes of one', async () => {
    const { fs, commits, reservations, meter } = setup({ abortedCommits: 2 });
    const ref = fakeRef('users/user-1/settings/difficult');
    const result = await fs.transaction(
      async (transaction) => {
        await transaction.get(ref as never);
        await transaction.getAll([fakeRef('b/1'), fakeRef('b/2')] as never);
        transaction
          .set(ref as never, { questionIds: [] })
          .update(ref as never, { updatedAt: 'now' });
        return 'done';
      },
      { maxAttempts: 3, maxReads: 3, maxWrites: 2 },
    );
    expect(result).toBe('done');
    expect(commits).toEqual([['set', 'update']]);
    expect(reservations[0]).toEqual({
      reserved: { reads: 9, writes: 2 },
      settled: [{ reads: 9, writes: 2 }],
    });
    expect(meter.usageOf('user-1')).toEqual({ reads: 9, writes: 2 });
  });

  it('applies and counts the limit of a query inside a transaction', async () => {
    const { fs, reservations } = setup();
    await fs.transaction(
      async (transaction) => {
        const snapshot = await transaction.query(fakeQuery(9).query as never, {
          limit: 50,
        });
        expect(snapshot.size).toBe(2);
      },
      { maxAttempts: 2, maxReads: 50, maxWrites: 0 },
    );
    expect(reservations[0]).toEqual({
      reserved: { reads: 100, writes: 0 },
      settled: [{ reads: 2, writes: 0 }],
    });
  });

  it('refuses reads or writes past the bounds of an attempt, before they reach Firestore', async () => {
    const { fs, raw, transactions } = setup();
    const ref = fakeRef('x/1');
    let seen: MeteredTransaction | null = null;
    const tooManyReads = await fs
      .transaction(
        async (transaction) => {
          seen = transaction;
          await transaction.get(ref as never);
          await transaction.get(ref as never);
        },
        { maxAttempts: 1, maxReads: 1, maxWrites: 1 },
      )
      .catch((error) => error);
    expect(tooManyReads).toMatchObject({ code: 'internal' });
    expect(seen).not.toBeNull();
    // Only the read within the bound went out.
    expect(transactions[0].get).toHaveBeenCalledTimes(1);
    const tooManyWrites = await fs
      .transaction(
        async (transaction) => {
          transaction.delete(ref as never);
          transaction.delete(ref as never);
        },
        { maxAttempts: 1, maxReads: 0, maxWrites: 1 },
      )
      .catch((error) => error);
    expect(tooManyWrites).toMatchObject({ code: 'internal' });
    expect(transactions[1].delete).toHaveBeenCalledTimes(1);
    expect(raw.runTransaction).toHaveBeenCalledTimes(2);
    expect(() =>
      fs.transaction(async () => {}, { maxAttempts: 0, maxReads: 1, maxWrites: 1 }),
    ).toThrow('maxAttempts');
  });

  it('refuses a query where a document reference belongs, before reserving anything', async () => {
    const { fs, reserve } = setup();
    // Real references; building them asks the network nothing.
    const users = new Firestore({ projectId: 'demo-metered' }).collection('users');
    const query = users.where('name', '==', 'x');
    expect(() => fs.getDoc(users as never)).toThrow('not queries');
    await expect(fs.getDocs([users.doc('a'), query] as never)).rejects.toThrow(
      'not queries',
    );
    expect(reserve).not.toHaveBeenCalled();
    const inTransaction = await fs
      .transaction(
        async (transaction) => {
          await transaction.get(query as never);
        },
        { maxAttempts: 1, maxReads: 5, maxWrites: 0 },
      )
      .catch((error) => error);
    expect(inTransaction).toBeInstanceOf(Error);
    expect(String(inTransaction)).toContain('not queries');
  });

  it('bills the reads but no writes of a transaction its own code abandoned', async () => {
    const { fs, commits, reservations } = setup();
    const ref = fakeRef('discussionPosts/p1');
    const error = await fs
      .transaction(
        async (transaction) => {
          await transaction.get(ref as never);
          transaction.update(ref as never, { content: 'x' });
          throw new CloudError('failed-precondition', 'Deleted');
        },
        { maxAttempts: 3, maxReads: 2, maxWrites: 1 },
      )
      .catch((reason) => reason);
    expect(error).toMatchObject({ code: 'failed-precondition' });
    expect(commits).toEqual([]);
    expect(reservations[0].settled).toEqual([{ reads: 1, writes: 0 }]);
  });

  it('counts the whole reservation when an operation fails and its cost is unknown', async () => {
    const { fs, reservations } = setup();
    const ref = fakeRef('x/1');
    ref.get.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code: 14 }));
    await expect(fs.getDoc(ref as never)).rejects.toMatchObject({ code: 14 });
    const { query } = fakeQuery(1);
    query.limit.mockImplementationOnce(
      () => ({ get: vi.fn().mockRejectedValue(new Error('down')) }) as never,
    );
    await expect(fs.query(query as never, { limit: 40 })).rejects.toThrow('down');
    expect(reservations.map((entry) => entry.settled)).toEqual([
      [{ reads: 1, writes: 0 }],
      [{ reads: 40, writes: 0 }],
    ]);
    expect(fs.cost()).toEqual({ reads: 41, writes: 0 });
  });

  it('runs nothing when the ledger refuses, and gives the account its charge back', async () => {
    const { fs, reserve, meter } = setup();
    reserve.mockRejectedValueOnce(
      new CloudError('resource-exhausted', 'Spent', { reason: 'daily-budget' }),
    );
    const ref = fakeRef('x/1');
    await expect(fs.getDoc(ref as never)).rejects.toMatchObject({
      reason: 'daily-budget',
    });
    expect(ref.get).not.toHaveBeenCalled();
    expect(meter.usageOf('user-1')).toEqual({ reads: 0, writes: 0 });
    expect(fs.cost()).toEqual({ reads: 0, writes: 0 });
  });

  it('runs nothing, not even a reservation, past the account allowance', async () => {
    const { fs, reserve } = setup();
    const { query, limited } = fakeQuery(1);
    // The allowance is 1000 reads; each query is charged its limit, then settles at 1.
    await expect(fs.query(query as never, { limit: 1000 })).resolves.toBeDefined();
    await expect(fs.query(query as never, { limit: 999 })).resolves.toBeDefined();
    // 2 reads used: a 999-read reservation no longer fits.
    await expect(fs.query(query as never, { limit: 999 })).rejects.toMatchObject({
      code: 'resource-exhausted',
      reason: 'account-daily-limit',
    });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(limited).toEqual([1000, 999]);
  });

  it('charges only the ledger for requests without an account', async () => {
    const { ledger, reservations } = fakeLedger();
    const fs = new Metered({ db: fakeDb().db, ledger });
    await fs.getDoc(fakeRef('pushMessages/a') as never);
    expect(reservations).toHaveLength(1);
  });
});

describe('API boundary conversions', () => {
  it('turns Timestamps into whole epoch ms, and ms into Timestamps', () => {
    expect(millisOf(Timestamp.fromMillis(1_764_000_000_123))).toBe(1_764_000_000_123);
    expect(millisOf(new Timestamp(10, 999_999))).toBe(10_000);
    expect(millisOf(1234)).toBeNull();
    expect(millisOf(null)).toBeNull();
    expect(millisOf('2026-11-28')).toBeNull();
    expect(timestampFromMillis(1_500).toMillis()).toBe(1_500);
  });

  it('converts nested Timestamps and keeps everything else for JSON', () => {
    const ref = Object.create(DocumentReference.prototype, {
      path: { value: 'users/u/notes/n' },
    });
    expect(
      plainData({
        at: Timestamp.fromMillis(5),
        list: [Timestamp.fromMillis(6), { deep: Timestamp.fromMillis(7) }, 'text'],
        n: 1,
        flag: false,
        none: null,
        ref,
        place: new GeoPoint(25, 121),
        bytes: Buffer.from('hi'),
      }),
    ).toEqual({
      at: 5,
      list: [6, { deep: 7 }, 'text'],
      n: 1,
      flag: false,
      none: null,
      ref: 'users/u/notes/n',
      place: { latitude: 25, longitude: 121 },
      bytes: 'aGk=',
    });
  });

  it('builds RawDocs with syncedAt taken out of data and never filters', () => {
    expect(
      toRawDoc({
        id: 'attempt-1',
        data: () => ({
          mode: 'practice',
          future: { shape: true },
          syncedAt: Timestamp.fromMillis(99),
        }),
      }),
    ).toEqual({
      id: 'attempt-1',
      data: { mode: 'practice', future: { shape: true } },
      syncedAt: 99,
    });
    expect(toRawDoc({ id: 'gone', data: () => undefined })).toEqual({
      id: 'gone',
      data: {},
      syncedAt: null,
    });
  });
});
