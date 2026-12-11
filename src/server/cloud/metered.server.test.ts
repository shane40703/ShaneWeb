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
  ALL_FINISHED_GRACE_MS,
  allFinished,
  countReads,
  documentBytes,
  MAX_DOCUMENT_BYTES,
  Metered,
  millisOf,
  plainData,
  queryReads,
  SIZE_UNIT_BYTES,
  sizeUnits,
  timestampFromMillis,
  toRawDoc,
  type MeteredTransaction,
} from './metered.server';
import type { LeaseKind, Usage } from './usage-ledger.server';

/** Records every reservation and what it was settled with. */
function fakeLedger() {
  const reservations: Array<{ reserved: Usage; settled: Usage[] }> = [];
  const reserve = vi.fn(async (cost: Usage) => {
    const entry = { reserved: cost, settled: [] as Usage[] };
    reservations.push(entry);
    return {
      reserved: cost,
      settle: async (actual: Usage) => {
        entry.settled.push({ ...actual });
      },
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
  lostCommitAnswer?: boolean;
}

function fakeDb({ abortedCommits = 0, lostCommitAnswer = false }: FakeDbOptions = {}) {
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
            if (lostCommitAnswer) throw Object.assign(new Error('offline'), { code: 14 });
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

  it('sizes documents as Firestore does, in units of 4 KiB, at least one', () => {
    // 'a' (2) + '1' (2) + 16 for the name, then 'n' (2) + 8 for the number, and 32.
    expect(documentBytes('a/1', { n: 1 })).toBe(20 + 10 + 32);
    // Strings in UTF-8 plus one; maps and arrays their keys and items; times 8.
    expect(
      documentBytes('a/1', {
        text: '漢字',
        list: ['ab', true, null],
        map: { k: Timestamp.fromMillis(0) },
      }),
    ).toBe(20 + (5 + 7) + (5 + 3 + 1 + 1) + (4 + 2 + 8) + 32);
    expect(
      [0, 1, SIZE_UNIT_BYTES, SIZE_UNIT_BYTES + 1, MAX_DOCUMENT_BYTES].map(sizeUnits),
    ).toEqual([1, 1, 1, 2, 256]);
  });
});

/** A snapshot of `bytes` of text in one field, as the SDK hands it over. */
function sized(path: string, bytes: number) {
  const data = {
    text: 'x'.repeat(Math.max(0, bytes - documentBytes(path, { text: '' }))),
  };
  return { id: path.split('/').at(-1), ref: { path }, exists: true, data: () => data };
}

describe('metered Firestore access by size', () => {
  it('reserves a query at its limit of its largest documents and settles their real units', async () => {
    const { fs, reservations, meter } = setup();
    const docs = [sized('a/1', 100), sized('a/2', 10_000), sized('a/3', 4_096)];
    const query = {
      limit: vi.fn(() => ({ get: async () => ({ size: docs.length, docs }) })),
    };
    await fs.query(query as never, { limit: 5, maxDocBytes: 12_000 });
    expect(reservations[0]).toEqual({
      reserved: { reads: 5 * 3, writes: 0 },
      settled: [{ reads: 1 + 3 + 1, writes: 0 }],
    });
    expect(meter.usageOf('user-1')).toEqual({ reads: 5, writes: 0 });
    expect(() =>
      fs.query(query as never, { limit: 5, maxDocBytes: MAX_DOCUMENT_BYTES + 1 }),
    ).toThrow('maxDocBytes');
  });

  it('charges a document bigger than its call allowed after the read', async () => {
    const { fs, reservations } = setup();
    const big = sized('users/u/attempts/old', 100_000);
    const ref = { ...fakeRef('users/u/attempts/old'), get: vi.fn(async () => big) };
    await fs.getDoc(ref as never);
    expect(reservations[0]).toEqual({
      reserved: { reads: 1, writes: 0 },
      settled: [{ reads: sizeUnits(100_000), writes: 0 }],
    });
    expect(fs.cost()).toEqual({ reads: sizeUnits(100_000), writes: 0 });
  });

  it('bills writes by the size of their data and refuses one past what was reserved', async () => {
    const { fs, reservations, commits } = setup();
    const ref = fakeRef('users/u/progress/practice');
    await fs.set(ref as never, { payload: 'x'.repeat(10_000) });
    expect(reservations[0].reserved).toEqual({ reads: 0, writes: 3 });
    const error = await fs
      .commitBatch((batch) => batch.set(ref as never, { payload: 'x'.repeat(10_000) }), {
        writes: 2,
      })
      .catch((reason) => reason);
    expect(error).toBeInstanceOf(CloudError);
    expect(error.code).toBe('internal');
    expect(commits).toHaveLength(0);
  });

  it('counts a transaction read at its bound first, then at the size that came back', async () => {
    const { fs, reservations } = setup();
    const ref = fakeRef('users/u/settings/difficult');
    await fs.transaction(
      async (transaction) => {
        await transaction.get(ref as never, { maxDocBytes: 40_000 });
      },
      { maxAttempts: 1, maxReads: sizeUnits(40_000), maxWrites: 0 },
    );
    expect(reservations[0]).toEqual({
      reserved: { reads: 10, writes: 0 },
      settled: [{ reads: 1, writes: 0 }],
    });
    // A bound past the attempt's reads is refused before anything is read.
    const error = await fs
      .transaction(
        async (transaction) => {
          await transaction.get(ref as never, { maxDocBytes: 40_000 });
        },
        { maxAttempts: 1, maxReads: 1, maxWrites: 0 },
      )
      .catch((reason) => reason);
    expect(error).toBeInstanceOf(CloudError);
    expect(error.code).toBe('internal');
  });

  it('counts a rewrite of a document read in the same attempt by what it adds, at least one', async () => {
    const { fs, raw, reservations } = setup();
    const path = 'users/u/progress/practice';
    const stored = sized(path, 120_000);
    const ref = fakeRef(path);
    const run = (payload: string) =>
      fs.transaction(
        async (transaction) => {
          await transaction.get(ref as never, { maxDocBytes: MAX_DOCUMENT_BYTES });
          transaction.set(ref as never, { text: payload });
        },
        { maxAttempts: 1, maxReads: sizeUnits(MAX_DOCUMENT_BYTES), maxWrites: 40 },
      );
    raw.runTransaction.mockImplementationOnce(async (attempt) =>
      attempt({ get: async () => stored, set: vi.fn() }),
    );
    // The same size again: Firestore bills one write and nothing more is stored.
    await run(stored.data().text);
    expect(reservations[0].settled).toEqual([{ reads: sizeUnits(120_000), writes: 1 }]);
    raw.runTransaction.mockImplementationOnce(async (attempt) =>
      attempt({ get: async () => stored, set: vi.fn() }),
    );
    // 10,000 bytes more: three units of growth.
    await run(stored.data().text + 'y'.repeat(10_000));
    expect(reservations[1].settled[0].writes).toBe(3);
    raw.runTransaction.mockImplementationOnce(async (attempt) =>
      attempt({
        get: async () => ({ exists: false, data: () => undefined }),
        set: vi.fn(),
      }),
    );
    // A document that did not exist is all new.
    await run(stored.data().text);
    expect(reservations[2].settled[0].writes).toBe(sizeUnits(120_000));
  });

  it('counts a merge or a write to a document it did not read by its whole data', async () => {
    const { fs, raw, reservations } = setup();
    const read = fakeRef('users/u/progress/practice');
    const other = fakeRef('users/u/progress/paper-law-114');
    const stored = sized(read.path, 40_000);
    raw.runTransaction.mockImplementationOnce(async (attempt) =>
      attempt({ get: async () => stored, set: vi.fn() }),
    );
    await fs.transaction(
      async (transaction) => {
        await transaction.get(read as never, { maxDocBytes: MAX_DOCUMENT_BYTES });
        transaction.set(read as never, { text: stored.data().text }, { merge: true });
        transaction.set(other as never, { text: stored.data().text });
      },
      { maxAttempts: 1, maxReads: sizeUnits(MAX_DOCUMENT_BYTES), maxWrites: 40 },
    );
    expect(reservations[0].settled[0].writes).toBe(2 * sizeUnits(40_000));
  });

  it('answers an operation that cost more than reserved only once the ledger recorded it', async () => {
    let record!: () => void;
    const recorded = new Promise<void>((resolve) => {
      record = resolve;
    });
    const settle = vi.fn(() => recorded);
    const ledger = {
      reserve: vi.fn(async (cost: Usage) => ({ reserved: cost, settle })),
    };
    const db = fakeDb().db;
    const fs = new Metered({ db, ledger });
    const big = sized('users/u/settings/interface', 100_000);
    const ref = { ...fakeRef(big.ref.path), get: vi.fn(async () => big) };
    let answered = false;
    const read = fs.getDoc(ref as never).then(() => {
      answered = true;
    });
    await vi.waitFor(() => expect(settle).toHaveBeenCalled());
    await Promise.resolve();
    expect(answered).toBe(false);
    record();
    await read;
    expect(answered).toBe(true);
    expect(settle).toHaveBeenCalledWith({ reads: sizeUnits(100_000), writes: 0 });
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

  it('reserves and charges the stated index scan cost in addition to the page', async () => {
    const { fs, reservations } = setup();
    await fs.query(fakeQuery(3).query as never, { limit: 20, indexEntryBatches: 1 });
    expect(reservations).toEqual([
      { reserved: { reads: 21, writes: 0 }, settled: [{ reads: 4, writes: 0 }] },
    ]);
    expect(() =>
      fs.query(fakeQuery(0).query as never, { limit: 1, indexEntryBatches: -1 }),
    ).toThrow('indexEntryBatches');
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
    // Units of up to 500 whole documents at most.
    expect(() =>
      fs.commitBatch(() => {}, { writes: 500 * sizeUnits(MAX_DOCUMENT_BYTES) + 1 }),
    ).toThrow('writes');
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

  it.each([
    [{ abortedCommits: 1 }, 10, 0],
    [{ lostCommitAnswer: true }, 14, 1],
  ] as const)(
    'settles the staged writes by the commit outcome %o',
    async (options, code, writes) => {
      const { fs, reservations, meter } = setup(options);
      const ref = fakeRef('items/a');
      const run = fs.transaction(
        async (transaction) => {
          await transaction.get(ref as never);
          transaction.set(ref as never, { value: true });
        },
        { maxAttempts: 1, maxReads: 2, maxWrites: 20, reserveWritesOnCommit: true },
      );
      await expect(run).rejects.toMatchObject({ code });
      expect(reservations).toEqual([
        { reserved: { reads: 2, writes: 0 }, settled: [{ reads: 1, writes: 0 }] },
        { reserved: { reads: 0, writes: 1 }, settled: [{ reads: 0, writes }] },
      ]);
      expect(fs.cost()).toEqual({ reads: 1, writes });
      expect(meter.usageOf('user-1')).toEqual(fs.cost());
    },
  );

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

describe('operations by count, for the request log', () => {
  it('counts documents as Firestore bills them, whatever their size in units', async () => {
    const { fs } = setup({ abortedCommits: 1 });
    await fs.query(fakeQuery(3).query as never, { limit: 10 });
    // A query that returns nothing is billed one read.
    await fs.query(fakeQuery(0).query as never, { limit: 10 });
    await fs.getDoc(fakeRef('a/missing') as never);
    await fs.getDocs([fakeRef('a/1'), fakeRef('a/2')] as never);
    await fs.count(fakeQuery(2_345).query as never, { upTo: 10_000 });
    await fs.set(fakeRef('a/1') as never, { n: 1 });
    await fs.delete(fakeRef('a/2') as never);
    await fs.commitBatch(
      (batch) => {
        batch.set(fakeRef('c/1') as never, { n: 1 });
        batch.update(fakeRef('c/2') as never, { n: 2 });
        batch.delete(fakeRef('c/3') as never);
      },
      { writes: 3 },
    );
    // Its first attempt aborts: both attempts read, only the last one's writes are made.
    await fs.transaction(
      async (transaction) => {
        await transaction.get(fakeRef('b/1') as never);
        transaction.set(fakeRef('b/1') as never, { n: 1 });
        transaction.delete(fakeRef('b/2') as never);
      },
      { maxAttempts: 2, maxReads: 1, maxWrites: 2 },
    );
    expect(fs.operations()).toEqual({
      reads: 3 + 1 + 1 + 2 + 2,
      writes: 1 + 2 + 1,
      deletes: 1 + 1 + 1,
      attempts: 2,
      // Its reads (three per 1,000 index entries) are in the units only.
      counts: 1,
    });
    expect(fs.cost().reads).toBe(3 + 1 + 1 + 2 + 3 + 2);
  });

  it('counts no write whose commit Firestore did not confirm, but every read', async () => {
    const { fs } = setup({ lostCommitAnswer: true });
    const run = fs.transaction(
      async (transaction) => {
        await transaction.getAll([fakeRef('b/1'), fakeRef('b/2')] as never);
        await transaction.query(fakeQuery(9).query as never, { limit: 5 });
        transaction.set(fakeRef('b/1') as never, { n: 1 });
      },
      { maxAttempts: 1, maxReads: 10, maxWrites: 1 },
    );
    await expect(run).rejects.toMatchObject({ code: 14 });
    // The fake's query in a transaction returns two documents.
    expect(fs.operations()).toEqual({
      reads: 2 + 2,
      writes: 0,
      deletes: 0,
      attempts: 1,
      counts: 0,
    });
  });

  it('lists the leases its reservations started, in order', async () => {
    const kinds: LeaseKind[] = ['new', 'renewal'];
    const reserve = vi.fn(async (cost: Usage, onLease?: (kind: LeaseKind) => void) => {
      const kind = kinds.shift();
      if (kind) onLease?.(kind);
      return { reserved: cost, settle: async () => {} };
    });
    const fs = new Metered({ db: fakeDb().db, ledger: { reserve } });
    expect(fs.leases()).toEqual([]);
    await fs.getDoc(fakeRef('a/1') as never);
    await fs.set(fakeRef('a/1') as never, { n: 1 });
    await fs.getDoc(fakeRef('a/1') as never);
    expect(fs.leases()).toEqual(['new', 'renewal']);
  });

  it('answers operations run side by side once all have finished, then with the first failure', async () => {
    const slow = Promise.withResolvers<string>();
    const later = Promise.withResolvers<void>();
    let answered = false;
    const run = allFinished([
      slow.promise,
      Promise.reject(new Error('first')),
      later.promise.then(() => {
        throw new Error('second');
      }),
    ]).finally(() => {
      answered = true;
    });
    run.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A failure is in, but the others are still reading.
    expect(answered).toBe(false);
    later.resolve();
    slow.resolve('read');
    await expect(run).rejects.toThrow('first');
    await expect(allFinished([Promise.resolve(1), 'two'])).resolves.toEqual([1, 'two']);
  });

  it('answers with the failure that came first, as Promise.all does, wherever it is in the list', async () => {
    const listedFirst = Promise.withResolvers<never>();
    const failedFirst = Promise.withResolvers<never>();
    const run = allFinished([listedFirst.promise, failedFirst.promise]);
    run.catch(() => undefined);
    // The count of likes fails at once with unavailable, the replies a moment later otherwise.
    failedFirst.reject(new CloudError('unavailable', 'Firestore is unavailable'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    listedFirst.reject(new CloudError('failed-precondition', 'Needs an index'));
    await expect(run).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('waits for the others at most its grace after a failure, so a stalled read cannot hold the answer', async () => {
    vi.useFakeTimers();
    try {
      for (const graceMs of [undefined, 300]) {
        const wait = graceMs ?? ALL_FINISHED_GRACE_MS;
        let answered = false;
        const run = allFinished(
          [new Promise<never>(() => {}), Promise.reject(new Error('refused'))],
          graceMs,
        ).finally(() => {
          answered = true;
        });
        run.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(answered).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(answered).toBe(true);
        await expect(run).rejects.toThrow('refused');
      }
      // Nothing failed: a slow read is waited for, however long it takes.
      const slow = Promise.withResolvers<string>();
      let answered = false;
      const run = allFinished([slow.promise, Promise.resolve(1)]).finally(() => {
        answered = true;
      });
      await vi.advanceTimersByTimeAsync(10 * ALL_FINISHED_GRACE_MS);
      expect(answered).toBe(false);
      slow.resolve('read');
      await expect(run).resolves.toEqual(['read', 1]);
      // No timer is left behind once it answered.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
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
