import {
  DocumentReference,
  FieldValue,
  GeoPoint,
  Query,
  Timestamp,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
  type PartialWithFieldValue,
  type Precondition,
  type QuerySnapshot,
  type SetOptions,
  type Transaction,
  type UpdateData,
  type WithFieldValue,
  type WriteBatch,
  type WriteResult,
} from 'firebase-admin/firestore';
import { CloudError } from './errors.server';
import type { AccountMeter } from './limits.server';
import type { LeaseKind, Reservation, Usage, UsageLedger } from './usage-ledger.server';

/**
 * The only way feature code touches Firestore. Each helper reserves an upper bound from the
 * day's ledger and from the account's allowance, runs the operation, counts what Firestore
 * bills (Standard pricing) and gives the rest back. A write that would go past what it
 * reserved is refused before it runs. A read is reserved at the most its call can return; only
 * a stored document bigger than the call allows (one the old direct-access app wrote) costs
 * more than reserved, and the ledger records that on the day before the answer goes out, unless
 * that takes longer than REPAY_WAIT_MS (the instance's next lease records it then).
 */

/**
 * Reads and writes count in units of a document's size: a document of up to 4 KiB is one read
 * or one write from our allowance, and every further 4 KiB or part of it one more. Firestore
 * also bills the bytes a read sends out of Google Cloud (to Vercel, internet egress) and the
 * bytes it keeps (storage), so the ledger's cap on units caps those bytes too.
 */
export const SIZE_UNIT_BYTES = 4 * 1024;
/** Firestore's own limit on one document. */
export const MAX_DOCUMENT_BYTES = 1_048_576;

/** The units of a document of `bytes`: one per started 4 KiB, at least one. */
export const sizeUnits = (bytes: number) =>
  Math.max(1, Math.ceil(bytes / SIZE_UNIT_BYTES));

/** A query bills one read per document returned, and one when it returns none. */
export const queryReads = (documents: number) => Math.max(documents, 1);
/** count() bills one read per batch of up to 1000 index entries, at least one. */
export const countReads = (count: number) => Math.max(1, Math.ceil(count / 1000));

/**
 * A request's Firestore operations by count, apart from the size units the ledger charges.
 * reads: documents read, in every transaction attempt; each fetched by reference counts, a
 * missing one too, and a query that returns none counts one, as Firestore bills them. writes
 * and deletes: documents in commits Firestore confirmed (the units still charge one whose
 * outcome is unknown). attempts: transaction attempts. counts: count() queries, billed one
 * read per 1,000 index entries (those reads are in the units only).
 */
export interface Operations {
  reads: number;
  writes: number;
  deletes: number;
  attempts: number;
  counts: number;
}

/** Bigger reads need paging; a Firestore batch takes at most 500 writes. */
export const MAX_READS_PER_CALL = 1000;
export const MAX_WRITES_PER_COMMIT = 500;
const MAX_UNITS_PER_DOCUMENT = sizeUnits(MAX_DOCUMENT_BYTES);
const MAX_READ_UNITS = MAX_READS_PER_CALL * MAX_UNITS_PER_DOCUMENT;
const MAX_WRITE_UNITS = MAX_WRITES_PER_COMMIT * MAX_UNITS_PER_DOCUMENT;
const MAX_TRANSACTION_ATTEMPTS = 10;

const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');

/** Firestore's size of a document name: each path segment plus one, and 16. */
function nameBytes(path: string) {
  return path.split('/').reduce((sum, segment) => sum + utf8(segment) + 1, 0) + 16;
}

/**
 * Firestore's size of a stored value (its storage size calculations): strings as UTF-8 plus
 * one, numbers, times and sentinels such as serverTimestamp() 8, maps their keys and values.
 */
function valueBytes(value: unknown): number {
  if (value === undefined) return 0;
  if (value === null || typeof value === 'boolean') return 1;
  if (typeof value === 'string') return utf8(value) + 1;
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof GeoPoint) return 16;
  if (value instanceof DocumentReference) return nameBytes(value.path);
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + valueBytes(item), 0);
  if (
    value &&
    typeof value === 'object' &&
    !(value instanceof FieldValue) &&
    !(value instanceof Timestamp) &&
    !(value instanceof Date) &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.entries(value).reduce(
      (sum, [key, item]) => sum + utf8(key) + 1 + valueBytes(item),
      0,
    );
  }
  return 8;
}

/** A document's size as Firestore counts it: its name, its fields' names and values, and 32. */
export function documentBytes(path: string, data: unknown) {
  return nameBytes(path) + valueBytes(data ?? {}) + 32;
}

type Readable = { exists?: boolean; ref?: { path?: string }; data(): unknown };

/** A document read: its size's units; a missing one is billed as one read. */
function readUnits(snapshot: Readable) {
  return snapshot.exists === false
    ? 1
    : sizeUnits(documentBytes(snapshot.ref?.path ?? '', snapshot.data()));
}

/** A query's documents in units, one when it returned none (a document a test leaves out is one). */
function queryUnits(snapshot: { size: number; docs?: readonly Readable[] }) {
  const docs = snapshot.docs ?? [];
  return Math.max(
    1,
    snapshot.size - docs.length + docs.reduce((sum, doc) => sum + readUnits(doc), 0),
  );
}

/**
 * What a write of `data` to `ref` counts: its units; a delete is one. A whole-document replace
 * of a document whose stored size is known (`storedBytes`, read in the same transaction attempt)
 * counts only what it adds: Firestore bills it as one write, and the stored bytes grow by the
 * difference alone. So rewriting a large record (未完成作答進度) costs one unit, not its size.
 */
function writeUnits(ref: { path?: string }, data?: unknown, storedBytes?: number) {
  if (data === undefined) return 1;
  const bytes = documentBytes(ref.path ?? '', data);
  return sizeUnits(storedBytes === undefined ? bytes : Math.max(0, bytes - storedBytes));
}

/** The units one document of a call may cost: `maxDocBytes`, Firestore's limit at most. */
function unitsEach(maxDocBytes: number) {
  return sizeUnits(bound(maxDocBytes, 'maxDocBytes', 1, MAX_DOCUMENT_BYTES));
}

/** For a read call: how big a document it may return can be, by default up to one unit. */
export interface ReadSize {
  maxDocBytes?: number;
}

function bound(value: number, name: string, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * A query or collection where a document reference belongs (through a cast) would be billed a
 * read per document it returns, with no limit: refuse it before anything is reserved.
 */
function documentsOnly(refs: readonly unknown[], helper: string) {
  if (refs.some((ref) => ref instanceof Query)) {
    throw new Error(`${helper} takes document references, not queries`);
  }
}

function overBound(kind: keyof Usage) {
  return new CloudError(
    'internal',
    `A Firestore operation went past its reserved ${kind}`,
  );
}

/** Every write helper of a batch or transaction, counted. */
export interface MeteredWriter<Self> {
  readonly db: Firestore;
  create<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ): Self;
  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: PartialWithFieldValue<A>,
    options: SetOptions,
  ): Self;
  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ): Self;
  update<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: UpdateData<D>,
    precondition?: Precondition,
  ): Self;
  delete(
    ref: DocumentReference<unknown, DocumentData>,
    precondition?: Precondition,
  ): Self;
}

export interface MeteredBatch extends MeteredWriter<MeteredBatch> {
  readonly writes: number;
}

/** Reads and writes in units (see SIZE_UNIT_BYTES), each checked against the attempt's bounds. */
export interface MeteredTransaction extends MeteredWriter<MeteredTransaction> {
  get<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    size?: ReadSize,
  ): Promise<DocumentSnapshot<A, D>>;
  getAll<A, D extends DocumentData>(
    refs: readonly DocumentReference<A, D>[],
    size?: ReadSize,
  ): Promise<DocumentSnapshot<A, D>[]>;
  /** Applies the limit itself, so no query in a transaction runs without one. */
  query<A, D extends DocumentData>(
    query: Query<A, D>,
    options: { limit: number } & ReadSize,
  ): Promise<QuerySnapshot<A, D>>;
}

/** The writes batches and transactions share; both return themselves, which is ignored here. */
type WriteTarget = Pick<WriteBatch, 'create' | 'set' | 'update' | 'delete'>;

/** Counts each write, in units of its data, against the allowed units before handing it on. */
abstract class CountingWriter<Self> implements MeteredWriter<Self> {
  writes = 0;
  /** Documents written, deletes among them. */
  documents = 0;
  deletes = 0;

  constructor(
    readonly db: Firestore,
    private readonly target: WriteTarget,
    private readonly maxWrites: number,
  ) {}

  protected abstract self(): Self;

  /**
   * Stored bytes of each document read before these writes, by path, 0 for one that did not
   * exist (see writeUnits): a transaction attempt's reads; a batch reads nothing.
   */
  protected readonly readSizes = new Map<string, number>();

  private count(ref: { path?: string }, data?: unknown, storedBytes?: number) {
    const units = writeUnits(ref, data, storedBytes);
    if (this.writes + units > this.maxWrites) throw overBound('writes');
    if (this.documents + 1 > MAX_WRITES_PER_COMMIT) {
      throw new Error(`A commit takes at most ${MAX_WRITES_PER_COMMIT} writes`);
    }
    this.writes += units;
    this.documents += 1;
  }

  create<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ) {
    this.count(ref, data);
    this.target.create(ref, data);
    return this.self();
  }

  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: PartialWithFieldValue<A>,
    options: SetOptions,
  ): Self;
  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ): Self;
  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: PartialWithFieldValue<A> | WithFieldValue<A>,
    options?: SetOptions,
  ) {
    // Only a replace without options is the whole document; a merge's result is not known.
    this.count(ref, data, options ? undefined : this.readSizes.get(ref.path));
    if (options) this.target.set(ref, data as PartialWithFieldValue<A>, options);
    else this.target.set(ref, data as WithFieldValue<A>);
    return this.self();
  }

  update<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: UpdateData<D>,
    precondition?: Precondition,
  ) {
    this.count(ref, data);
    // An explicit undefined third argument switches the SDK to its field/value-pairs form.
    if (precondition) this.target.update(ref, data, precondition);
    else this.target.update(ref, data);
    return this.self();
  }

  delete(ref: DocumentReference<unknown, DocumentData>, precondition?: Precondition) {
    this.count(ref);
    if (precondition) this.target.delete(ref, precondition);
    else this.target.delete(ref);
    this.deletes += 1;
    return this.self();
  }
}

class CountingBatch extends CountingWriter<MeteredBatch> implements MeteredBatch {
  protected self() {
    return this;
  }
}

/**
 * One attempt of a transaction: its reads and writes, each checked against the attempt's
 * bounds. A read counts its call's most first and its documents' real units once they arrive.
 * The sizes it read let a whole-document replace of the same document count its growth alone.
 */
class CountingTransaction
  extends CountingWriter<MeteredTransaction>
  implements MeteredTransaction
{
  reads = 0;
  /** As Operations counts reads. */
  documentsRead = 0;

  constructor(
    db: Firestore,
    private readonly transaction: Transaction,
    private readonly maxReads: number,
    maxWrites: number,
  ) {
    // Same parameters as a batch's writes; only the (ignored) return type differs.
    super(db, transaction as unknown as WriteTarget, maxWrites);
  }

  protected self() {
    return this;
  }

  private read(amount: number) {
    if (this.reads + amount > this.maxReads) throw overBound('reads');
    this.reads += amount;
  }

  private remember(path: string | undefined, snapshot: Readable) {
    if (!path) return;
    this.readSizes.set(
      path,
      snapshot.exists === false ? 0 : documentBytes(path, snapshot.data()),
    );
  }

  async get<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    { maxDocBytes = SIZE_UNIT_BYTES }: ReadSize = {},
  ) {
    documentsOnly([ref], 'get');
    const most = unitsEach(maxDocBytes);
    this.read(most);
    const snapshot = await this.transaction.get(ref);
    this.reads += readUnits(snapshot) - most;
    this.documentsRead += 1;
    this.remember(ref.path, snapshot);
    return snapshot;
  }

  async getAll<A, D extends DocumentData>(
    refs: readonly DocumentReference<A, D>[],
    { maxDocBytes = SIZE_UNIT_BYTES }: ReadSize = {},
  ) {
    if (!refs.length) return [];
    bound(refs.length, 'getAll refs', 1, MAX_READS_PER_CALL);
    documentsOnly(refs, 'getAll');
    const most = refs.length * unitsEach(maxDocBytes);
    this.read(most);
    const snapshots = await this.transaction.getAll<A, D>(...refs);
    this.reads +=
      snapshots.reduce((sum, snapshot) => sum + readUnits(snapshot), 0) - most;
    this.documentsRead += snapshots.length;
    snapshots.forEach((snapshot, index) => this.remember(refs[index]?.path, snapshot));
    return snapshots;
  }

  async query<A, D extends DocumentData>(
    query: Query<A, D>,
    { limit, maxDocBytes = SIZE_UNIT_BYTES }: { limit: number } & ReadSize,
  ) {
    bound(limit, 'limit', 1, MAX_READS_PER_CALL);
    // Count the most until the answer says what came back.
    const most = limit * unitsEach(maxDocBytes);
    this.read(most);
    const snapshot = await this.transaction.get(query.limit(limit));
    this.reads += queryUnits(snapshot) - most;
    this.documentsRead += queryReads(snapshot.size);
    for (const doc of snapshot.docs ?? []) this.remember(doc.ref?.path, doc);
    return snapshot;
  }
}

export interface MeteredOptions {
  db: Firestore;
  ledger: Pick<UsageLedger, 'reserve'>;
  /** The signed-in account whose daily allowance is charged too. */
  account?: { meter: Pick<AccountMeter, 'charge' | 'settle'>; uid: string } | null;
}

export class Metered {
  /** For building references and queries only; reads and writes go through the helpers. */
  readonly db: Firestore;
  private readonly ledger: Pick<UsageLedger, 'reserve'>;
  private readonly account: MeteredOptions['account'];
  private readonly spent: Usage = { reads: 0, writes: 0 };
  private readonly done: Operations = {
    reads: 0,
    writes: 0,
    deletes: 0,
    attempts: 0,
    counts: 0,
  };
  private readonly leased: LeaseKind[] = [];

  constructor({ db, ledger, account = null }: MeteredOptions) {
    this.db = db;
    this.ledger = ledger;
    this.account = account;
  }

  /** What this request's Firestore operations cost so far. */
  cost(): Usage {
    return { ...this.spent };
  }

  /** This request's Firestore operations so far, by document (see Operations). */
  operations(): Operations {
    return { ...this.done };
  }

  /** The ledger leases this request's reservations started, in order. */
  leases(): LeaseKind[] {
    return [...this.leased];
  }

  /** A commit's documents, once it went through. */
  private committed(writer: CountingWriter<unknown>) {
    this.done.writes += writer.documents - writer.deletes;
    this.done.deletes += writer.deletes;
  }

  /** One document written or deleted, once Firestore took it. */
  private async wrote<T>(kind: 'writes' | 'deletes', write: Promise<T>) {
    const result = await write;
    this.done[kind] += 1;
    return result;
  }

  /** Hold both allowances before a Firestore operation. Settle once its cost is known. */
  private async reserve(usage: Usage) {
    const account = this.account;
    account?.meter.charge(account.uid, usage);
    let reservation: Reservation;
    try {
      reservation = await this.ledger.reserve(usage, (kind) => this.leased.push(kind));
    } catch (error) {
      account?.meter.settle(account.uid, usage, { reads: 0, writes: 0 });
      throw error;
    }
    return (actual: Usage) => {
      const recorded = reservation.settle(actual);
      account?.meter.settle(account.uid, usage, actual);
      this.spent.reads += actual.reads;
      this.spent.writes += actual.writes;
      return recorded;
    };
  }

  private async run<T>(
    reserve: Usage,
    operation: (actual: Usage) => Promise<T>,
  ): Promise<T> {
    const settle = await this.reserve(reserve);
    const actual = { ...reserve };
    try {
      return await operation(actual);
    } finally {
      // Unknown costs keep their reservation. Record any legacy size overrun before returning.
      await settle(actual);
    }
  }

  /**
   * Runs `query` with `limit` applied here, so no query runs without one. Reserves
   * `limit` documents of `maxDocBytes` each and settles for the documents' real units.
   */
  query<A, D extends DocumentData>(
    query: Query<A, D>,
    {
      limit,
      maxDocBytes = SIZE_UNIT_BYTES,
      indexEntryBatches = 0,
    }: { limit: number; indexEntryBatches?: number } & ReadSize,
  ) {
    bound(limit, 'limit', 1, MAX_READS_PER_CALL);
    // A range with an explicit document-ID tiebreaker can also bill index entries.
    // Callers bound the scan using a contiguous index range and charge per 1,000 entries.
    bound(indexEntryBatches, 'indexEntryBatches', 0, MAX_READS_PER_CALL);
    return this.run(
      { reads: limit * unitsEach(maxDocBytes) + indexEntryBatches, writes: 0 },
      async (actual) => {
        const snapshot = await query.limit(limit).get();
        actual.reads = queryUnits(snapshot) + indexEntryBatches;
        this.done.reads += queryReads(snapshot.size);
        return snapshot;
      },
    );
  }

  /** The document's units, one when it does not exist. */
  getDoc<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    { maxDocBytes = SIZE_UNIT_BYTES }: ReadSize = {},
  ) {
    documentsOnly([ref], 'getDoc');
    return this.run({ reads: unitsEach(maxDocBytes), writes: 0 }, async (actual) => {
      const snapshot = await ref.get();
      actual.reads = readUnits(snapshot);
      this.done.reads += 1;
      return snapshot;
    });
  }

  /** Each document's units, one for each that does not exist. */
  async getDocs<A, D extends DocumentData>(
    refs: readonly DocumentReference<A, D>[],
    { maxDocBytes = SIZE_UNIT_BYTES }: ReadSize = {},
  ) {
    if (!refs.length) return [];
    bound(refs.length, 'getDocs refs', 1, MAX_READS_PER_CALL);
    documentsOnly(refs, 'getDocs');
    return this.run(
      { reads: refs.length * unitsEach(maxDocBytes), writes: 0 },
      async (actual) => {
        // Firestore#getAll is not generic; each reference's converter still applies.
        const snapshots = (await this.db.getAll(
          ...(refs as readonly DocumentReference[]),
        )) as DocumentSnapshot<A, D>[];
        actual.reads = snapshots.reduce((sum, snapshot) => sum + readUnits(snapshot), 0);
        this.done.reads += snapshots.length;
        return snapshots;
      },
    );
  }

  /**
   * Counts up to `upTo` documents (the count stops there), billed by index entries: reserve
   * for `upTo`, settle for the real count.
   */
  count(query: Query, { upTo }: { upTo: number }) {
    bound(upTo, 'upTo', 1, 1_000_000);
    return this.run({ reads: countReads(upTo), writes: 0 }, async (actual) => {
      const snapshot = await query.limit(upTo).count().get();
      const { count } = snapshot.data();
      actual.reads = countReads(count);
      this.done.counts += 1;
      return count;
    });
  }

  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: PartialWithFieldValue<A>,
    options: SetOptions,
  ): Promise<WriteResult>;
  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ): Promise<WriteResult>;
  set<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: PartialWithFieldValue<A> | WithFieldValue<A>,
    options?: SetOptions,
  ) {
    return this.run({ reads: 0, writes: writeUnits(ref, data) }, () =>
      this.wrote(
        'writes',
        options
          ? ref.set(data as PartialWithFieldValue<A>, options)
          : ref.set(data as WithFieldValue<A>),
      ),
    );
  }

  create<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ) {
    return this.run({ reads: 0, writes: writeUnits(ref, data) }, () =>
      this.wrote('writes', ref.create(data)),
    );
  }

  update<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: UpdateData<D>,
    precondition?: Precondition,
  ) {
    return this.run({ reads: 0, writes: writeUnits(ref, data) }, () =>
      this.wrote(
        'writes',
        precondition ? ref.update(data, precondition) : ref.update(data),
      ),
    );
  }

  /** Counted as a write for the cap. */
  delete(ref: DocumentReference<unknown, DocumentData>, precondition?: Precondition) {
    return this.run({ reads: 0, writes: 1 }, () =>
      this.wrote('deletes', precondition ? ref.delete(precondition) : ref.delete()),
    );
  }

  /** Builds one atomic batch of writes worth at most `writes` units and commits it. */
  commitBatch(build: (batch: MeteredBatch) => void, { writes }: { writes: number }) {
    bound(writes, 'writes', 1, MAX_WRITE_UNITS);
    return this.run({ reads: 0, writes }, async (actual) => {
      const writeBatch = this.db.batch();
      const batch = new CountingBatch(this.db, writeBatch, writes);
      // A builder that throws commits nothing, so it costs nothing.
      actual.writes = 0;
      build(batch);
      if (!batch.writes) return [];
      actual.writes = batch.writes;
      const results = await writeBatch.commit();
      this.committed(batch);
      return results;
    });
  }

  /**
   * A read-write transaction. Every attempt may read up to `maxReads` and write up to
   * `maxWrites` units; reads are billed on every attempt, writes only by the attempt that
   * commits.
   */
  transaction<T>(
    run: (transaction: MeteredTransaction) => Promise<T>,
    {
      maxAttempts,
      maxReads,
      maxWrites,
      reserveWritesOnCommit = false,
    }: {
      maxAttempts: number;
      maxReads: number;
      maxWrites: number;
      reserveWritesOnCommit?: boolean;
    },
  ) {
    bound(maxAttempts, 'maxAttempts', 1, MAX_TRANSACTION_ATTEMPTS);
    bound(maxReads, 'maxReads', 0, MAX_READ_UNITS);
    bound(maxWrites, 'maxWrites', 0, MAX_WRITE_UNITS);
    if (reserveWritesOnCommit && maxAttempts !== 1) {
      throw new Error(
        'A transaction reserving its writes at commit takes one SDK attempt',
      );
    }
    const reserve = {
      reads: maxAttempts * maxReads,
      writes: reserveWritesOnCommit ? 0 : maxWrites,
    };
    return this.run(reserve, async (actual) => {
      actual.reads = 0;
      actual.writes = 0;
      let settleWrites: ((cost: Usage) => Promise<void>) | undefined;
      let stagedWrites = 0;
      let last: CountingTransaction | undefined;
      try {
        const answer = await this.db.runTransaction(
          async (transaction) => {
            const attempt = new CountingTransaction(
              this.db,
              transaction,
              maxReads,
              maxWrites,
            );
            this.done.attempts += 1;
            last = attempt;
            try {
              const result = await run(attempt);
              if (reserveWritesOnCommit) {
                // SDK writes are only staged. Refusing this reservation throws before commit.
                if (attempt.writes) {
                  settleWrites = await this.reserve({ reads: 0, writes: attempt.writes });
                  stagedWrites = attempt.writes;
                }
              } else {
                actual.writes = Math.max(actual.writes, attempt.writes);
              }
              return result;
            } finally {
              actual.reads += attempt.reads;
              this.done.reads += attempt.documentsRead;
            }
          },
          { maxAttempts },
        );
        // The commit that went through was the last attempt's.
        if (last) this.committed(last);
        return answer;
      } catch (error) {
        // Firestore confirmed an abort. A disconnect with an unknown outcome keeps the charge.
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 10 || code === 409 || code === 'aborted') stagedWrites = 0;
        throw error;
      } finally {
        if (settleWrites) await settleWrites({ reads: 0, writes: stagedWrites });
      }
    });
  }
}

/** How long the other operations run side by side still have to finish once one has failed. */
export const ALL_FINISHED_GRACE_MS = 5_000;

/**
 * Promise.all for operations run side by side, but answering only once every one has finished,
 * then with the failure that came first, as Promise.all does. Promise.all answers at the first
 * failure while the others still read and charge the ledger: the request's log line and
 * X-Cloud-Cost would then leave out what they read. Not past `graceMs` after that failure,
 * though: a read stalled inside Firestore would hold the answer until the function's time runs
 * out, which leaves no log line at all. What such a read costs is then left out of it.
 */
export async function allFinished<T extends readonly unknown[] | []>(
  operations: T,
  graceMs = ALL_FINISHED_GRACE_MS,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  let failure: { reason: unknown } | undefined;
  let failed!: () => void;
  const firstFailure = new Promise<void>((resolve) => {
    failed = resolve;
  });
  // Unknowns here; the answer takes the operations' own types again below.
  const settled = Promise.allSettled(
    (operations as readonly unknown[]).map((operation) =>
      Promise.resolve(operation).catch((reason: unknown) => {
        if (!failure) {
          failure = { reason };
          failed();
        }
        throw reason;
      }),
    ),
  );
  let answered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const results = await Promise.race([
    settled,
    firstFailure.then(
      () =>
        new Promise<undefined>((resolve) => {
          if (!answered) timer = setTimeout(resolve, graceMs, undefined);
        }),
    ),
  ]);
  answered = true;
  clearTimeout(timer);
  if (failure) throw failure.reason;
  return results!.map((result) => (result as PromiseFulfilledResult<unknown>).value) as {
    -readonly [K in keyof T]: Awaited<T[K]>;
  };
}

interface MillisLike {
  toMillis(): number;
}

function isTimestamp(value: unknown): value is MillisLike {
  return (
    value instanceof Timestamp ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as MillisLike).toMillis === 'function' &&
      typeof (value as { seconds?: unknown }).seconds === 'number' &&
      typeof (value as { nanoseconds?: unknown }).nanoseconds === 'number')
  );
}

/** A stored Timestamp as integer epoch ms, the API's only time format; null for anything else. */
export function millisOf(value: unknown): number | null {
  return isTimestamp(value) ? Math.floor(value.toMillis()) : null;
}

/** A client watermark in ms as a Timestamp, for `>=` queries (boundary repeats are fine: merges are idempotent). */
export function timestampFromMillis(ms: number) {
  return Timestamp.fromMillis(ms);
}

/**
 * Stored data ready for JSON: every nested Timestamp as epoch ms. The other Firestore types,
 * which this site never stores, become something JSON can carry instead of failing the answer.
 */
export function plainData(value: unknown): unknown {
  if (isTimestamp(value)) return Math.floor(value.toMillis());
  if (Array.isArray(value)) return value.map(plainData);
  if (value instanceof DocumentReference) return value.path;
  if (value instanceof GeoPoint)
    return { latitude: value.latitude, longitude: value.longitude };
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (
    value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plainData(item)]),
    );
  }
  return value;
}

/** A document as it crosses the API, never filtered: newer app versions may store shapes this one cannot parse. */
export interface RawDoc {
  id: string;
  data: Record<string, unknown>;
  syncedAt: number | null;
}

export function toRawDoc(snapshot: Pick<DocumentSnapshot, 'id' | 'data'>): RawDoc {
  const { syncedAt, ...data } = snapshot.data() ?? {};
  return {
    id: snapshot.id,
    data: plainData(data) as Record<string, unknown>,
    syncedAt: millisOf(syncedAt),
  };
}
