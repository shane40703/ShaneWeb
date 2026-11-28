import {
  DocumentReference,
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
import type { Reservation, Usage, UsageLedger } from './usage-ledger.server';

/**
 * The only way feature code touches Firestore. Each helper reserves an upper bound from the
 * day's ledger and from the account's allowance, runs the operation, counts what Firestore
 * bills (Standard pricing) and gives the rest back. An operation that would go past what it
 * reserved is refused before it runs, so the ledger's grant always covers the real cost.
 */

/** A query bills one read per document returned, and one when it returns none. */
export const queryReads = (documents: number) => Math.max(documents, 1);
/** count() bills one read per batch of up to 1000 index entries, at least one. */
export const countReads = (count: number) => Math.max(1, Math.ceil(count / 1000));

/** Bigger reads need paging; a Firestore batch takes at most 500 writes. */
export const MAX_READS_PER_CALL = 1000;
export const MAX_WRITES_PER_COMMIT = 500;
const MAX_TRANSACTION_ATTEMPTS = 10;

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

export interface MeteredTransaction extends MeteredWriter<MeteredTransaction> {
  get<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
  ): Promise<DocumentSnapshot<A, D>>;
  getAll<A, D extends DocumentData>(
    refs: readonly DocumentReference<A, D>[],
  ): Promise<DocumentSnapshot<A, D>[]>;
  /** Applies the limit itself, so no query in a transaction runs without one. */
  query<A, D extends DocumentData>(
    query: Query<A, D>,
    options: { limit: number },
  ): Promise<QuerySnapshot<A, D>>;
}

/** The writes batches and transactions share; both return themselves, which is ignored here. */
type WriteTarget = Pick<WriteBatch, 'create' | 'set' | 'update' | 'delete'>;

/** Counts each write against a fixed number of allowed writes before handing it on. */
abstract class CountingWriter<Self> implements MeteredWriter<Self> {
  writes = 0;

  constructor(
    readonly db: Firestore,
    private readonly target: WriteTarget,
    private readonly maxWrites: number,
  ) {}

  protected abstract self(): Self;

  private count() {
    if (this.writes + 1 > this.maxWrites) throw overBound('writes');
    this.writes += 1;
  }

  create<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ) {
    this.count();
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
    this.count();
    if (options) this.target.set(ref, data as PartialWithFieldValue<A>, options);
    else this.target.set(ref, data as WithFieldValue<A>);
    return this.self();
  }

  update<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: UpdateData<D>,
    precondition?: Precondition,
  ) {
    this.count();
    // An explicit undefined third argument switches the SDK to its field/value-pairs form.
    if (precondition) this.target.update(ref, data, precondition);
    else this.target.update(ref, data);
    return this.self();
  }

  delete(ref: DocumentReference<unknown, DocumentData>, precondition?: Precondition) {
    this.count();
    if (precondition) this.target.delete(ref, precondition);
    else this.target.delete(ref);
    return this.self();
  }
}

class CountingBatch extends CountingWriter<MeteredBatch> implements MeteredBatch {
  protected self() {
    return this;
  }
}

/** One attempt of a transaction: its reads and writes, each checked against the attempt's bounds. */
class CountingTransaction
  extends CountingWriter<MeteredTransaction>
  implements MeteredTransaction
{
  reads = 0;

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

  async get<A, D extends DocumentData>(ref: DocumentReference<A, D>) {
    documentsOnly([ref], 'get');
    this.read(1);
    return this.transaction.get(ref);
  }

  async getAll<A, D extends DocumentData>(refs: readonly DocumentReference<A, D>[]) {
    if (!refs.length) return [];
    bound(refs.length, 'getAll refs', 1, MAX_READS_PER_CALL);
    documentsOnly(refs, 'getAll');
    this.read(refs.length);
    return this.transaction.getAll<A, D>(...refs);
  }

  async query<A, D extends DocumentData>(
    query: Query<A, D>,
    { limit }: { limit: number },
  ) {
    bound(limit, 'limit', 1, MAX_READS_PER_CALL);
    // Count the limit until the answer says how many documents came back.
    this.read(limit);
    const snapshot = await this.transaction.get(query.limit(limit));
    this.reads += queryReads(snapshot.size) - limit;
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

  constructor({ db, ledger, account = null }: MeteredOptions) {
    this.db = db;
    this.ledger = ledger;
    this.account = account;
  }

  /** What this request's Firestore operations cost so far. */
  cost(): Usage {
    return { ...this.spent };
  }

  /**
   * Reserves `reserve`, runs `operation`, then settles with `actual`, which the operation
   * updates as it learns the real cost. Until it does, the whole reservation counts as spent.
   */
  private async run<T>(
    reserve: Usage,
    operation: (actual: Usage) => Promise<T>,
  ): Promise<T> {
    const account = this.account;
    account?.meter.charge(account.uid, reserve);
    let reservation: Reservation;
    try {
      reservation = await this.ledger.reserve(reserve);
    } catch (error) {
      account?.meter.settle(account.uid, reserve, { reads: 0, writes: 0 });
      throw error;
    }
    const actual = { ...reserve };
    try {
      return await operation(actual);
    } finally {
      reservation.settle(actual);
      account?.meter.settle(account.uid, reserve, actual);
      this.spent.reads += actual.reads;
      this.spent.writes += actual.writes;
    }
  }

  /** Runs `query` with `limit` applied here, so no query runs without one. */
  query<A, D extends DocumentData>(query: Query<A, D>, { limit }: { limit: number }) {
    bound(limit, 'limit', 1, MAX_READS_PER_CALL);
    return this.run({ reads: limit, writes: 0 }, async (actual) => {
      const snapshot = await query.limit(limit).get();
      actual.reads = queryReads(snapshot.size);
      return snapshot;
    });
  }

  /** One read, also when the document does not exist. */
  getDoc<A, D extends DocumentData>(ref: DocumentReference<A, D>) {
    documentsOnly([ref], 'getDoc');
    return this.run({ reads: 1, writes: 0 }, () => ref.get());
  }

  /** One read per reference. */
  async getDocs<A, D extends DocumentData>(refs: readonly DocumentReference<A, D>[]) {
    if (!refs.length) return [];
    bound(refs.length, 'getDocs refs', 1, MAX_READS_PER_CALL);
    documentsOnly(refs, 'getDocs');
    return this.run(
      { reads: refs.length, writes: 0 },
      () =>
        // Firestore#getAll is not generic; each reference's converter still applies.
        this.db.getAll(...(refs as readonly DocumentReference[])) as Promise<
          DocumentSnapshot<A, D>[]
        >,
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
    return this.run({ reads: 0, writes: 1 }, () =>
      options
        ? ref.set(data as PartialWithFieldValue<A>, options)
        : ref.set(data as WithFieldValue<A>),
    );
  }

  create<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: WithFieldValue<A>,
  ) {
    return this.run({ reads: 0, writes: 1 }, () => ref.create(data));
  }

  update<A, D extends DocumentData>(
    ref: DocumentReference<A, D>,
    data: UpdateData<D>,
    precondition?: Precondition,
  ) {
    return this.run({ reads: 0, writes: 1 }, () =>
      precondition ? ref.update(data, precondition) : ref.update(data),
    );
  }

  /** Counted as a write for the cap. */
  delete(ref: DocumentReference<unknown, DocumentData>, precondition?: Precondition) {
    return this.run({ reads: 0, writes: 1 }, () =>
      precondition ? ref.delete(precondition) : ref.delete(),
    );
  }

  /** Builds one atomic batch of at most `writes` writes and commits it. */
  commitBatch(build: (batch: MeteredBatch) => void, { writes }: { writes: number }) {
    bound(writes, 'writes', 1, MAX_WRITES_PER_COMMIT);
    return this.run({ reads: 0, writes }, async (actual) => {
      const writeBatch = this.db.batch();
      const batch = new CountingBatch(this.db, writeBatch, writes);
      // A builder that throws commits nothing, so it costs nothing.
      actual.writes = 0;
      build(batch);
      if (!batch.writes) return [];
      actual.writes = batch.writes;
      return writeBatch.commit();
    });
  }

  /**
   * A read-write transaction. Every attempt may read up to `maxReads` and write up to
   * `maxWrites`; reads are billed on every attempt, writes only by the attempt that commits.
   */
  transaction<T>(
    run: (transaction: MeteredTransaction) => Promise<T>,
    {
      maxAttempts,
      maxReads,
      maxWrites,
    }: { maxAttempts: number; maxReads: number; maxWrites: number },
  ) {
    bound(maxAttempts, 'maxAttempts', 1, MAX_TRANSACTION_ATTEMPTS);
    bound(maxReads, 'maxReads', 0, MAX_READS_PER_CALL);
    bound(maxWrites, 'maxWrites', 0, MAX_WRITES_PER_COMMIT);
    return this.run(
      { reads: maxAttempts * maxReads, writes: maxWrites },
      async (actual) => {
        actual.reads = 0;
        actual.writes = 0;
        return this.db.runTransaction(
          async (transaction) => {
            const attempt = new CountingTransaction(
              this.db,
              transaction,
              maxReads,
              maxWrites,
            );
            try {
              const result = await run(attempt);
              // Reached commit: these writes may be applied (and billed) even if the commit fails.
              actual.writes = Math.max(actual.writes, attempt.writes);
              return result;
            } finally {
              actual.reads += attempt.reads;
            }
          },
          { maxAttempts },
        );
      },
    );
  }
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
