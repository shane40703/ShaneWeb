import type { NextApiRequest } from 'next';
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type CollectionReference,
  type DocumentData,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import { parseDeletionLog, withDeletions } from '@/lib/cloud-sync-checkpoint';
import {
  applyDifficultChanges,
  MAX_DIFFICULT_CHANGES,
  MAX_DIFFICULT_QUESTIONS,
  parseCloudDifficultSettings,
} from '@/lib/difficult-marks';
import { fullReadReason, type FullReadReason } from '@/lib/sync-read-reasons';
import { SYNC_RECORD_LIMITS } from '@/lib/sync-records-limits';
import { CloudError } from './errors.server';
import type { CloudContext } from './handler.server';
import {
  documentBytes,
  MAX_DOCUMENT_BYTES,
  millisOf,
  sizeUnits,
  toRawDoc,
  type MeteredTransaction,
  type RawDoc,
} from './metered.server';
import type { CloudRouteTable } from './router.server';
import { bumpSyncMarker } from './sync.server';

/**
 * 作答紀錄 (users/{uid}/attempts), 筆記 (notes), 難題標記 (settings/difficult) and the deletion
 * log (deletions/attempts) of the signed-in account. Documents keep exactly the shapes
 * firestore.rules accepted, checked here as the rules checked them, because tabs of the old
 * app still read and write them directly. Every write marks its kinds changed in the account's
 * sync marker, so the account's other pages read them at their next poll.
 */

export const ATTEMPTS_PAGE_SIZE = 100;
export const NOTES_PAGE_SIZE = 50;
/**
 * Vercel refuses a function answer over 4.5 MB. A page stops adding documents past this much
 * JSON and hands back a cursor for the rest: a short page costs a request, a dropped document
 * would cost the record.
 */
export const ANSWER_BUDGET_BYTES = 3_500_000;
/** count() stops here, so it bills 50 reads at most; a count that reaches it is unknown. */
export const COUNT_UP_TO = 50_000;
/**
 * How far before `after` a since-read of attempts or notes starts. syncedAt is the server time
 * of a write, which may become visible to queries only after a later read time: read from
 * exactly that time, such a note would be missed until it changes again or a full read, and
 * such an attempt until the count check. Records read again merge as no-ops in the browser.
 * Drafts are read from `after` itself: each is billed by its size, and the version check on
 * upload protects them.
 */
export const SINCE_READ_OVERLAP_MS = 30_000;

const PULL_BODY_BYTES = 64 * 1024;
const PUSH_BODY_BYTES = 2 * 1024 * 1024;
const DELETE_BODY_BYTES = 192 * 1024;
const DIFFICULT_BODY_BYTES = 64 * 1024;
const TRANSACTION_TRIES = 3;
/** Firestore's own limit is 1500 bytes; ids of records the server already holds are within it. */
const MAX_DOCUMENT_ID = 1500;
const MAX_ATTEMPT_ID = 200;
const MAX_QUESTION_ID = 80;
const MAX_SUBJECT = 40;
const MAX_TIME_TEXT = 40;
const MAX_ATTEMPT_QUESTIONS = 200;
const MAX_NOTE_CHARACTERS = 20_000;
const MAX_CURSOR_LENGTH = 4096;
/**
 * The most a stored document can be, which reads reserve and writes stay within (see
 * SIZE_UNIT_BYTES). An attempt is at most 64 KB of JSON, stored a little bigger (numbers take
 * 8 bytes); a note is 20,000 characters of up to 4 bytes. The deletion log and the 難題標記
 * list are single documents of id lists, held to a size here: the log drops its oldest ids
 * past it, and a list past it is refused. Neither comes near it with the app's own ids.
 */
export const ATTEMPT_DOC_BYTES = SYNC_RECORD_LIMITS.attemptBytes + 4 * 1024;
const NOTE_DOC_BYTES = 84 * 1024;
export const DELETION_LOG_BYTES = 128 * 1024;
export const DIFFICULT_DOC_BYTES = 160 * 1024;
const NOTE_UNITS = sizeUnits(NOTE_DOC_BYTES);
const LOG_UNITS = sizeUnits(DELETION_LOG_BYTES);
const DIFFICULT_UNITS = sizeUnits(DIFFICULT_DOC_BYTES);
/**
 * Single documents the old rules let a tab fill with ids of any length (the deletion log's
 * 1000 and the 難題標記 list's 5000): their reads reserve Firestore's own limit, so one written
 * before the deny-all rules never costs more than reserved. Writes stay within the bounds above.
 */
const LEGACY_READ = { maxDocBytes: MAX_DOCUMENT_BYTES } as const;
const LEGACY_UNITS = sizeUnits(MAX_DOCUMENT_BYTES);
/** Timestamp's range ends with the year 9999. */
const MAX_MILLIS = 253_402_300_799_999;

const ATTEMPT_FIELDS = new Set([
  'id',
  'mode',
  'subject',
  'year',
  'questionIds',
  'answers',
  'startedAt',
  'submittedAt',
  'elapsedSeconds',
  'correctCount',
  'wrongCount',
  'unansweredCount',
]);
const ATTEMPT_COUNTS = [
  'elapsedSeconds',
  'correctCount',
  'wrongCount',
  'unansweredCount',
] as const;
const NOTE_FIELDS = new Set(['questionId', 'content', 'updatedAt']);

const accountOf = (db: Firestore, uid: string) => db.collection('users').doc(uid);
export const attemptsOf = (db: Firestore, uid: string) =>
  accountOf(db, uid).collection('attempts');
export const notesOf = (db: Firestore, uid: string) =>
  accountOf(db, uid).collection('notes');
export const deletionLogRef = (db: Firestore, uid: string) =>
  accountOf(db, uid).collection('deletions').doc('attempts');
export const difficultRef = (db: Firestore, uid: string) =>
  accountOf(db, uid).collection('settings').doc('difficult');

export interface AttemptPushResult {
  id: string;
  /** deleted: the account's deletion log lists it, so it was not written back. */
  status: 'written' | 'deleted' | 'rejected';
  reason?: string;
}

export interface NotePushResult {
  questionId: string;
  /** kept-newer: the server holds a later version, sent back as `server` to adopt. */
  status: 'written' | 'kept-newer' | 'rejected';
  server?: RawDoc;
  reason?: string;
}

export interface PullAnswer {
  docs: RawDoc[];
  nextCursor: string | null;
  /**
   * When the page was read (ms). A record written after it has a later syncedAt, so a whole
   * collection read page by page is complete for anything synced before its first page; the
   * next since-read of attempts or notes still starts SINCE_READ_OVERLAP_MS before it.
   */
  readTime: number | null;
}

function badRequest(reason: string, message: string) {
  return new CloudError('invalid-argument', message, { reason });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function jsonBody(req: NextApiRequest): Record<string, unknown> {
  let body: unknown = req.body;
  if (typeof body === 'string' && body) {
    try {
      body = JSON.parse(body);
    } catch {
      body = null;
    }
  }
  if (!isPlainObject(body))
    throw badRequest('invalid-body', 'The body must be a JSON object');
  return body;
}

/** What Firestore takes as a document id, no longer than `max`. */
function isDocumentId(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !value.includes('/') &&
    value !== '.' &&
    value !== '..' &&
    !/^__.*__$/.test(value)
  );
}

/** A map key Firestore stores as written. */
function isFieldName(value: string) {
  return value.length > 0 && value.length <= MAX_QUESTION_ID && !/^__.*__$/.test(value);
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * Why an attempt cannot be stored, or null: firestore.rules' validAttempt (only these fields,
 * a known mode, typed fields) with caps on sizes it never had.
 */
export function attemptProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return 'not-an-object';
  if (Object.keys(value).some((key) => !ATTEMPT_FIELDS.has(key))) return 'unknown-field';
  if (!isDocumentId(value.id, MAX_ATTEMPT_ID)) return 'invalid-id';
  if (value.mode !== 'paper' && value.mode !== 'practice') return 'invalid-mode';
  if (!isText(value.subject, MAX_SUBJECT)) return 'invalid-subject';
  if (value.year !== undefined && value.year !== null && !isCount(value.year)) {
    return 'invalid-year';
  }
  const { questionIds, answers } = value;
  if (
    !Array.isArray(questionIds) ||
    questionIds.length > MAX_ATTEMPT_QUESTIONS ||
    !questionIds.every((questionId) => isText(questionId, MAX_QUESTION_ID))
  ) {
    return 'invalid-question-ids';
  }
  if (!isPlainObject(answers)) return 'invalid-answers';
  const choices = Object.entries(answers);
  if (
    choices.length > MAX_ATTEMPT_QUESTIONS ||
    !choices.every(([questionId, choice]) => isFieldName(questionId) && isCount(choice))
  ) {
    return 'invalid-answers';
  }
  if (
    !isText(value.startedAt, MAX_TIME_TEXT) ||
    !isText(value.submittedAt, MAX_TIME_TEXT)
  ) {
    return 'invalid-time';
  }
  if (!ATTEMPT_COUNTS.every((field) => isCount(value[field]))) return 'invalid-count';
  if (jsonBytes(value) > SYNC_RECORD_LIMITS.attemptBytes) return 'too-large';
  return null;
}

/** firestore.rules' size() counts characters, not UTF-16 units. */
function characters(text: string) {
  return text.length <= MAX_NOTE_CHARACTERS ? text.length : [...text].length;
}

/** Why a note version cannot be stored, or null: firestore.rules' validNote. */
export function noteProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return 'not-an-object';
  if (Object.keys(value).some((key) => !NOTE_FIELDS.has(key))) return 'unknown-field';
  if (!isDocumentId(value.questionId, MAX_QUESTION_ID)) return 'invalid-question-id';
  if (
    typeof value.content !== 'string' ||
    characters(value.content) > MAX_NOTE_CHARACTERS
  ) {
    return 'invalid-content';
  }
  if (
    typeof value.updatedAt !== 'string' ||
    !value.updatedAt ||
    value.updatedAt.length > MAX_TIME_TEXT
  ) {
    return 'invalid-updated-at';
  }
  return null;
}

type SinceCursor = { m: 's'; s: number; n: number; id: string };
type AllCursor = { m: 'a'; id: string };
type IdsCursor = { m: 'i'; i: number };
type Cursor = SinceCursor | AllCursor | IdsCursor;

/** Opaque to the browser: where the last page stopped, exactly. */
export function encodeCursor(cursor: Cursor) {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function badCursor() {
  return badRequest('invalid-cursor', 'The cursor is not one this route gave');
}

function decodeCursor(value: unknown, mode: Cursor['m']): Cursor | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value || value.length > MAX_CURSOR_LENGTH) {
    throw badCursor();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (!isPlainObject(parsed) || parsed.m !== mode) throw badCursor();
  const { s, n, id, i } = parsed;
  if (
    mode === 's' &&
    isCount(s) &&
    s * 1000 <= MAX_MILLIS &&
    isCount(n) &&
    n < 1e9 &&
    isDocumentId(id, MAX_DOCUMENT_ID)
  ) {
    return { m: 's', s, n, id };
  }
  if (mode === 'a' && isDocumentId(id, MAX_DOCUMENT_ID)) return { m: 'a', id };
  if (mode === 'i' && isCount(i) && i > 0) return { m: 'i', i };
  throw badCursor();
}

type PullRequest =
  | { mode: 'since'; after: number; cursor: SinceCursor | null }
  | { mode: 'all'; cursor: AllCursor | null; reason: FullReadReason | null }
  | { mode: 'ids'; ids: string[]; start: number };

function readIds(value: unknown, max: number, name: string) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > max ||
    !value.every((id) => isDocumentId(id, MAX_DOCUMENT_ID))
  ) {
    throw badRequest(`invalid-${name}`, `${name} must be 1 to ${max} document ids`);
  }
  return [...new Set(value as string[])];
}

export function readSince(
  body: Record<string, unknown>,
): Extract<PullRequest, { mode: 'since' }> {
  if (!isCount(body.after) || body.after > MAX_MILLIS) {
    throw badRequest('invalid-pull', 'after must be a time in epoch ms');
  }
  return {
    mode: 'since',
    after: body.after,
    cursor: decodeCursor(body.cursor, 's') as SinceCursor | null,
  };
}

function readPull(body: Record<string, unknown>, byIds: boolean): PullRequest {
  if (body.mode === 'since') return readSince(body);
  if (body.mode === 'all') {
    return {
      mode: 'all',
      cursor: decodeCursor(body.cursor, 'a') as AllCursor | null,
      // For the log only: anything else is ignored, never refused.
      reason: fullReadReason(body.reason),
    };
  }
  if (body.mode === 'ids' && byIds) {
    const ids = readIds(body.ids, SYNC_RECORD_LIMITS.idsPerPull, 'ids');
    const cursor = decodeCursor(body.cursor, 'i') as IdsCursor | null;
    if (cursor && cursor.i >= ids.length) throw badCursor();
    return { mode: 'ids', ids, start: cursor?.i ?? 0 };
  }
  throw badRequest(
    'invalid-pull',
    byIds ? "mode must be 'since', 'all' or 'ids'" : "mode must be 'since' or 'all'",
  );
}

/** How many of the leading documents fit in `budget` bytes of JSON; never none. */
function fitting(docs: readonly RawDoc[], budget: number) {
  let used = 0;
  let count = 0;
  for (const doc of docs) {
    used += jsonBytes(doc) + 1;
    if (count > 0 && used > budget) break;
    count += 1;
  }
  return count;
}

function sinceCursor(doc: QueryDocumentSnapshot): SinceCursor {
  const syncedAt: unknown = doc.get('syncedAt');
  if (!(syncedAt instanceof Timestamp)) {
    throw new CloudError('internal', 'A since-read returned a record without syncedAt');
  }
  return { m: 's', s: syncedAt.seconds, n: syncedAt.nanoseconds, id: doc.id };
}

const readTimeOf = (time: Timestamp | undefined) =>
  time ? Math.floor(time.toMillis()) : null;

/**
 * A pull's fields on the request log: its mode, whether it is the first page, and why the
 * browser reads the whole collection, when it said so (FULL_READ_REASONS).
 */
export function logPull(
  ctx: CloudContext,
  {
    mode,
    next,
    reason = null,
  }: { mode: PullRequest['mode']; next: boolean; reason?: FullReadReason | null },
) {
  ctx.log({ mode, page: next ? 'next' : 'first' });
  if (reason) ctx.log({ reason });
}

/**
 * How long after its syncedAt (ms) a returned document's last write became visible
 * (updateTime); null unless it carries both.
 */
export function syncedAtGap(snapshot: { readonly updateTime?: Timestamp }, doc: RawDoc) {
  const updated = millisOf(snapshot.updateTime);
  return updated === null || doc.syncedAt === null ? null : updated - doc.syncedAt;
}

/**
 * A page's largest syncedAtGap on the request log, and a warning once it reaches the overlap
 * a since-read of attempts or notes keeps (SINCE_READ_OVERLAP_MS): such a write could have
 * been missed. `kind` is the collection's name, never a document's.
 */
export function logSyncedAtGaps(
  ctx: CloudContext,
  kind: string,
  gaps: readonly (number | null)[],
) {
  const known = gaps.filter((gap): gap is number => gap !== null);
  if (!known.length) return;
  const largest = Math.max(...known);
  ctx.log({ syncedAtGapMs: largest });
  if (largest >= SINCE_READ_OVERLAP_MS) {
    console.warn(
      `[cloud] ${kind}: a record's last write became visible ${largest} ms after its syncedAt; since-reads of attempts and notes reach back ${SINCE_READ_OVERLAP_MS} ms`,
    );
  }
}

/**
 * A page of the collection. 'since': every record synced at or after `after` (`overlapMs`
 * earlier for attempts and notes, never before 0), by syncedAt then id, so a page boundary
 * inside a group synced at the same instant loses nothing. 'all': every record by id,
 * including ones no version of the app can read. 'ids': those records, in the order asked,
 * missing ones left out. Records are never filtered: the browser decides what it can read.
 */
export async function pull(
  ctx: CloudContext<'required'>,
  collection: CollectionReference,
  request: PullRequest,
  {
    pageSize,
    budget,
    maxDocBytes,
    overlapMs = 0,
  }: { pageSize: number; budget: number; maxDocBytes: number; overlapMs?: number },
): Promise<PullAnswer> {
  logPull(ctx, {
    mode: request.mode,
    next: request.mode === 'ids' ? request.start > 0 : request.cursor !== null,
    reason: request.mode === 'all' ? request.reason : null,
  });
  if (request.mode === 'ids') {
    const ids = request.ids.slice(request.start);
    const snapshots = await ctx.fs.getDocs(
      ids.map((id) => collection.doc(id)),
      { maxDocBytes },
    );
    const docs: RawDoc[] = [];
    const gaps: (number | null)[] = [];
    let used = 0;
    let next: number | null = null;
    for (const [index, snapshot] of snapshots.entries()) {
      if (!snapshot.exists) continue;
      const doc = toRawDoc(snapshot);
      used += jsonBytes(doc) + 1;
      if (docs.length && used > budget) {
        next = request.start + index;
        break;
      }
      docs.push(doc);
      gaps.push(syncedAtGap(snapshot, doc));
    }
    logSyncedAtGaps(ctx, collection.id, gaps);
    return {
      docs,
      nextCursor: next === null ? null : encodeCursor({ m: 'i', i: next }),
      readTime: readTimeOf(snapshots[0]?.readTime),
    };
  }
  let query: Query<DocumentData> =
    request.mode === 'since'
      ? collection
          .where(
            'syncedAt',
            '>=',
            Timestamp.fromMillis(Math.max(0, request.after - overlapMs)),
          )
          .orderBy('syncedAt')
          .orderBy(FieldPath.documentId())
      : collection.orderBy(FieldPath.documentId());
  if (request.mode === 'since' && request.cursor) {
    query = query.startAfter(
      new Timestamp(request.cursor.s, request.cursor.n),
      request.cursor.id,
    );
  }
  if (request.mode === 'all' && request.cursor)
    query = query.startAfter(request.cursor.id);
  const snapshot = await ctx.fs.query(query, {
    limit: pageSize,
    maxDocBytes,
    // A single contiguous range ordered by syncedAt and __name__.
    indexEntryBatches: request.mode === 'since' ? Math.ceil(pageSize / 1000) : 0,
  });
  const docs = snapshot.docs.map(toRawDoc);
  const kept = fitting(docs, budget);
  logSyncedAtGaps(
    ctx,
    collection.id,
    docs.slice(0, kept).map((doc, index) => syncedAtGap(snapshot.docs[index], doc)),
  );
  const last = snapshot.docs[kept - 1];
  const more = kept < docs.length || snapshot.size === pageSize;
  return {
    docs: docs.slice(0, kept),
    nextCursor:
      more && last
        ? encodeCursor(
            request.mode === 'since' ? sinceCursor(last) : { m: 'a', id: last.id },
          )
        : null,
    readTime: readTimeOf(snapshot.readTime),
  };
}

const ABORTED = new Set<unknown>([10, 409, 'aborted']);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One metered transaction of a single SDK attempt, tried again (three tries in all) only when
 * Firestore aborted it for contention, so nothing was written. Over REST the SDK's own retry
 * waits 30–90 s, longer than this function may run. Any other failure, a commit whose outcome
 * is unknown among them, is not tried again.
 */
async function inTransaction<T>(
  ctx: CloudContext<'required'>,
  run: (transaction: MeteredTransaction) => Promise<T>,
  bounds: { maxReads: number; maxWrites: number; reserveWritesOnCommit?: boolean },
) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await ctx.fs.transaction(run, { maxAttempts: 1, ...bounds });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (tries >= TRANSACTION_TRIES || !ABORTED.has(code)) throw error;
      await pause(100 * 2 ** (tries - 1) * (0.5 + Math.random()));
    }
  }
}

async function pushAttempts(ctx: CloudContext<'required'>, req: NextApiRequest) {
  const items = jsonBody(req).attempts;
  const max = SYNC_RECORD_LIMITS.attemptsPerPush;
  if (!Array.isArray(items) || !items.length || items.length > max) {
    throw badRequest('invalid-attempts', `attempts must hold 1 to ${max} attempts`);
  }
  const results: AttemptPushResult[] = [];
  const accepted = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const id = isPlainObject(item) && typeof item.id === 'string' ? item.id : '';
    const problem = attemptProblem(item) ?? (accepted.has(id) ? 'repeated-id' : null);
    results.push(
      problem ? { id, status: 'rejected', reason: problem } : { id, status: 'written' },
    );
    if (!problem) accepted.set(id, item as Record<string, unknown>);
  }
  if (!accepted.size) return { results };
  const attempts = attemptsOf(ctx.db, ctx.uid);
  const candidates = [...accepted].map(([id, attempt]) => ({
    ref: attempts.doc(id),
    data: { ...attempt, syncedAt: FieldValue.serverTimestamp() },
  }));
  const maxWrites = candidates.reduce(
    (units, { ref, data }) => units + sizeUnits(documentBytes(ref.path, data)),
    1,
  );
  return inTransaction(
    ctx,
    async (transaction) => {
      // A competing delete changes this log in the same commit as the deletion. Firestore
      // serializes the two transactions so a late upload cannot resurrect a deleted attempt.
      const log = await transaction.get(deletionLogRef(ctx.db, ctx.uid), LEGACY_READ);
      const logged = new Set(parseDeletionLog(log.data()));
      const writes = candidates.filter(({ ref }) => !logged.has(ref.id));
      for (const { ref, data } of writes) {
        // Replace the answers map as a whole, retaining omitted fields such as an older year.
        transaction.set(ref, data, { mergeFields: Object.keys(data) });
      }
      if (writes.length) bumpSyncMarker(transaction, ctx.uid, ['attempts']);
      return {
        results: results.map((result) =>
          result.status === 'written' && logged.has(result.id)
            ? { id: result.id, status: 'deleted' as const }
            : result,
        ),
      };
    },
    { maxReads: LEGACY_UNITS, maxWrites, reserveWritesOnCommit: true },
  );
}

/**
 * The log as stored: its latest ids (withDeletions keeps 1000), fewer when long ids would take
 * it past DELETION_LOG_BYTES.
 */
export function storedDeletionLog(path: string, attemptIds: readonly string[]) {
  let kept = [...attemptIds];
  const size = (ids: readonly string[]) =>
    documentBytes(path, { attemptIds: ids, syncedAt: FieldValue.serverTimestamp() });
  while (kept.length > 1 && size(kept) > DELETION_LOG_BYTES) {
    kept = kept.slice(Math.max(1, Math.ceil(kept.length / 20)));
  }
  return kept;
}

/**
 * Deletes these attempts and lists them in the deletion log in one transaction, so no page
 * sees one without the other. The log keeps the latest 1000, oldest first, each once.
 */
async function deleteAttempts(ctx: CloudContext<'required'>, req: NextApiRequest) {
  const ids = readIds(jsonBody(req).ids, SYNC_RECORD_LIMITS.deletionsPerRequest, 'ids');
  const log = deletionLogRef(ctx.db, ctx.uid);
  const attempts = attemptsOf(ctx.db, ctx.uid);
  await inTransaction(
    ctx,
    async (transaction) => {
      const snapshot = await transaction.get(log, LEGACY_READ);
      const logged = snapshot.exists ? parseDeletionLog(snapshot.data()) : [];
      ids.forEach((id) => transaction.delete(attempts.doc(id)));
      transaction.set(log, {
        attemptIds: storedDeletionLog(log.path, withDeletions(logged, ids)),
        syncedAt: FieldValue.serverTimestamp(),
      });
      bumpSyncMarker(transaction, ctx.uid, ['deletions', 'attempts']);
    },
    // Each delete, the log and the marker.
    { maxReads: LEGACY_UNITS, maxWrites: ids.length + LOG_UNITS + 1 },
  );
  return { deleted: ids };
}

async function readDeletionLog(ctx: CloudContext<'required'>) {
  const snapshot = await ctx.fs.getDoc(deletionLogRef(ctx.db, ctx.uid), LEGACY_READ);
  const data = snapshot.data();
  return {
    exists: snapshot.exists,
    attemptIds: snapshot.exists ? parseDeletionLog(data) : [],
    syncedAt: millisOf(data?.syncedAt),
  };
}

async function countAttempts(ctx: CloudContext<'required'>, upTo: number) {
  const count = await ctx.fs.count(attemptsOf(ctx.db, ctx.uid), { upTo });
  // Reaching the bound says only that there are at least that many.
  return { count: count >= upTo ? null : count };
}

interface Note {
  questionId: string;
  content: string;
  updatedAt: string;
}

/** Resolve note versions and move their sync marker in the same bounded commit. */
async function pushNotes(ctx: CloudContext<'required'>, req: NextApiRequest) {
  const items = jsonBody(req).notes;
  const max = SYNC_RECORD_LIMITS.notesPerPush;
  if (!Array.isArray(items) || !items.length || items.length > max) {
    throw badRequest('invalid-notes', `notes must hold 1 to ${max} notes`);
  }
  const results: NotePushResult[] = [];
  const accepted: { index: number; note: Note }[] = [];
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const questionId =
      isPlainObject(item) && typeof item.questionId === 'string' ? item.questionId : '';
    const problem =
      noteProblem(item) ?? (seen.has(questionId) ? 'repeated-question' : null);
    results.push(
      problem
        ? { questionId, status: 'rejected', reason: problem }
        : { questionId, status: 'written' },
    );
    if (problem) return;
    seen.add(questionId);
    accepted.push({ index, note: item as unknown as Note });
  });
  if (!accepted.length) return { results };
  const notes = notesOf(ctx.db, ctx.uid);
  const candidates = accepted.map(({ index, note }) => ({
    index,
    ref: notes.doc(note.questionId),
    data: { ...note, syncedAt: FieldValue.serverTimestamp() },
  }));
  const refs = candidates.map(({ ref }) => ref);
  // A new document consumes its submitted size. Replacing one may cost less after the read.
  const maxWrites = candidates.reduce(
    (units, { ref, data }) => units + sizeUnits(documentBytes(ref.path, data)),
    1, // One marker when anything changed.
  );
  return inTransaction(
    ctx,
    async (transaction) => {
      const snapshots = await transaction.getAll([...refs], {
        maxDocBytes: NOTE_DOC_BYTES,
      });
      // A retry compares fresh snapshots and must not retain decisions from the aborted attempt.
      const resolved = [...results];
      let changed = false;
      candidates.forEach(({ index, ref, data }, position) => {
        const snapshot = snapshots[position];
        const stored = snapshot.data();
        const version = typeof stored?.updatedAt === 'string' ? stored.updatedAt : '';
        if (version > data.updatedAt) {
          resolved[index] = {
            questionId: data.questionId,
            status: 'kept-newer',
            server: toRawDoc(snapshot),
          };
          return;
        }
        if (
          version === data.updatedAt &&
          stored?.content === data.content &&
          stored?.questionId === data.questionId
        )
          return;
        transaction.set(ref, data);
        changed = true;
      });
      if (changed) bumpSyncMarker(transaction, ctx.uid, ['notes']);
      return { results: resolved };
    },
    { maxReads: candidates.length * NOTE_UNITS, maxWrites, reserveWritesOnCommit: true },
  );
}

async function readDifficult(ctx: CloudContext<'required'>) {
  const snapshot = await ctx.fs.getDoc(difficultRef(ctx.db, ctx.uid), LEGACY_READ);
  const data = snapshot.data();
  const questionIds = snapshot.exists ? parseCloudDifficultSettings(data) : [];
  return {
    exists: snapshot.exists,
    questionIds,
    updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
    syncedAt: millisOf(data?.syncedAt),
    valid: questionIds !== null,
  };
}

function readChanges(value: unknown) {
  const entries = isPlainObject(value) ? Object.entries(value) : [];
  if (
    !entries.length ||
    entries.length > MAX_DIFFICULT_CHANGES ||
    !entries.every(
      ([questionId, marked]) =>
        questionId.length > 0 &&
        questionId.length <= MAX_QUESTION_ID &&
        typeof marked === 'boolean',
    )
  ) {
    throw badRequest(
      'invalid-changes',
      `changes must map 1 to ${MAX_DIFFICULT_CHANGES} question ids to true or false`,
    );
  }
  return Object.fromEntries(entries) as Record<string, boolean>;
}

const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

/**
 * Applies only these changes to the latest stored list, in one transaction. A stored list this
 * version cannot read is never written over: the marks wait on the device.
 */
async function applyDifficult(ctx: CloudContext<'required'>, req: NextApiRequest) {
  const changes = readChanges(jsonBody(req).changes);
  const ref = difficultRef(ctx.db, ctx.uid);
  return inTransaction(
    ctx,
    async (transaction) => {
      const snapshot = await transaction.get(ref, LEGACY_READ);
      const data = snapshot.data();
      const stored = snapshot.exists ? parseCloudDifficultSettings(data) : [];
      if (!stored) {
        throw new CloudError('failed-precondition', 'The stored list cannot be read', {
          reason: 'invalid-stored-difficult',
        });
      }
      const questionIds = applyDifficultChanges(stored, changes);
      if (questionIds.length > MAX_DIFFICULT_QUESTIONS) {
        throw badRequest(
          'too-many-difficult',
          `At most ${MAX_DIFFICULT_QUESTIONS} questions can be marked`,
        );
      }
      // Already so on the server: nothing to write or to tell other pages.
      if (snapshot.exists && sameList(stored, questionIds)) {
        return {
          questionIds,
          updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
          syncedAt: millisOf(data?.syncedAt),
        };
      }
      const updatedAt = ctx.now.toISOString();
      const next = { questionIds, updatedAt, syncedAt: FieldValue.serverTimestamp() };
      if (documentBytes(ref.path, next) > DIFFICULT_DOC_BYTES) {
        throw badRequest(
          'too-many-difficult',
          `The marked questions' ids are past ${DIFFICULT_DOC_BYTES} bytes`,
        );
      }
      transaction.set(ref, next);
      bumpSyncMarker(transaction, ctx.uid, ['difficult']);
      // The commit's time is not known here.
      return { questionIds, updatedAt, syncedAt: null };
    },
    { maxReads: LEGACY_UNITS, maxWrites: DIFFICULT_UNITS + 1 },
  );
}

export interface SyncRecordRouteOptions {
  attemptsPageSize?: number;
  notesPageSize?: number;
  answerBudgetBytes?: number;
  countUpTo?: number;
}

export function createSyncRecordRoutes({
  attemptsPageSize = ATTEMPTS_PAGE_SIZE,
  notesPageSize = NOTES_PAGE_SIZE,
  answerBudgetBytes = ANSWER_BUDGET_BYTES,
  countUpTo = COUNT_UP_TO,
}: SyncRecordRouteOptions = {}): CloudRouteTable {
  // Room for the answer's other fields and the cursor.
  const budget = answerBudgetBytes - 8 * 1024;
  return [
    {
      path: '/sync/attempts/pull',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: PULL_BODY_BYTES,
        handle: (ctx, req) =>
          pull(ctx, attemptsOf(ctx.db, ctx.uid), readPull(jsonBody(req), true), {
            pageSize: attemptsPageSize,
            budget,
            maxDocBytes: ATTEMPT_DOC_BYTES,
            overlapMs: SINCE_READ_OVERLAP_MS,
          }),
      },
    },
    {
      path: '/sync/attempts/count',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: 1024,
        handle: (ctx) => countAttempts(ctx, countUpTo),
      },
    },
    {
      path: '/sync/attempts/push',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: PUSH_BODY_BYTES,
        handle: pushAttempts,
      },
    },
    {
      path: '/sync/attempts/delete',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: DELETE_BODY_BYTES,
        handle: deleteAttempts,
      },
    },
    {
      path: '/sync/deletions',
      route: {
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        handle: readDeletionLog,
      },
    },
    {
      path: '/sync/notes/pull',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: PULL_BODY_BYTES,
        handle: (ctx, req) =>
          pull(ctx, notesOf(ctx.db, ctx.uid), readPull(jsonBody(req), false), {
            pageSize: notesPageSize,
            budget,
            maxDocBytes: NOTE_DOC_BYTES,
            overlapMs: SINCE_READ_OVERLAP_MS,
          }),
      },
    },
    {
      path: '/sync/notes/push',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: PUSH_BODY_BYTES,
        handle: pushNotes,
      },
    },
    {
      path: '/sync/difficult',
      route: {
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        handle: readDifficult,
      },
    },
    {
      path: '/sync/difficult',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: DIFFICULT_BODY_BYTES,
        handle: applyDifficult,
      },
    },
  ];
}

/** 作答紀錄, 筆記, 難題標記 and the deletion log under /api/cloud/sync. */
export const syncRecordRoutes: CloudRouteTable = createSyncRecordRoutes();
