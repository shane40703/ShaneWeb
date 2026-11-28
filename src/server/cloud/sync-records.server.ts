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
import type { SyncKind } from '@/lib/cloud-sync-kinds';
import {
  applyDifficultChanges,
  MAX_DIFFICULT_CHANGES,
  MAX_DIFFICULT_QUESTIONS,
  parseCloudDifficultSettings,
} from '@/lib/difficult-marks';
import { SYNC_RECORD_LIMITS } from '@/lib/sync-records-limits';
import { CloudError, describeErrorForLog } from './errors.server';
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
   * collection read page by page is complete for anything synced before its first page.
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
  | { mode: 'all'; cursor: AllCursor | null }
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

function readPull(body: Record<string, unknown>, byIds: boolean): PullRequest {
  if (body.mode === 'since') {
    if (!isCount(body.after) || body.after > MAX_MILLIS) {
      throw badRequest('invalid-pull', 'after must be a time in epoch ms');
    }
    return {
      mode: 'since',
      after: body.after,
      cursor: decodeCursor(body.cursor, 's') as SinceCursor | null,
    };
  }
  if (body.mode === 'all') {
    return { mode: 'all', cursor: decodeCursor(body.cursor, 'a') as AllCursor | null };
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
 * A page of the collection. 'since': every record synced at or after `after`, by syncedAt then
 * id, so a page boundary inside a group synced at the same instant loses nothing. 'all': every
 * record by id, including ones no version of the app can read. 'ids': those records, in the
 * order asked, missing ones left out. Records are never filtered: the browser decides what it
 * can read.
 */
async function pull(
  ctx: CloudContext<'required'>,
  collection: CollectionReference,
  request: PullRequest,
  {
    pageSize,
    budget,
    maxDocBytes,
  }: { pageSize: number; budget: number; maxDocBytes: number },
): Promise<PullAnswer> {
  if (request.mode === 'ids') {
    const ids = request.ids.slice(request.start);
    const snapshots = await ctx.fs.getDocs(
      ids.map((id) => collection.doc(id)),
      { maxDocBytes },
    );
    const docs: RawDoc[] = [];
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
    }
    return {
      docs,
      nextCursor: next === null ? null : encodeCursor({ m: 'i', i: next }),
      readTime: readTimeOf(snapshots[0]?.readTime),
    };
  }
  let query: Query<DocumentData> =
    request.mode === 'since'
      ? collection
          .where('syncedAt', '>=', Timestamp.fromMillis(request.after))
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
  const snapshot = await ctx.fs.query(query, { limit: pageSize, maxDocBytes });
  const docs = snapshot.docs.map(toRawDoc);
  const kept = fitting(docs, budget);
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
  bounds: { maxReads: number; maxWrites: number },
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

/**
 * Marks these kinds changed after writes that each committed on their own. The records are
 * stored either way: when this fails, other pages see them at their next load instead.
 */
async function markChanged(ctx: CloudContext<'required'>, kinds: SyncKind[]) {
  try {
    await bumpSyncMarker(ctx.fs, ctx.uid, kinds);
  } catch (error) {
    console.warn('[cloud] sync marker not moved', describeErrorForLog(error));
  }
}

const failure = <T>(outcome: PromiseSettledResult<T>): outcome is PromiseRejectedResult =>
  outcome.status === 'rejected';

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
  // One read of the log: a copy of a deleted record is refused, and the device that sent it
  // drops it instead of sending it again.
  const log = await ctx.fs.getDoc(deletionLogRef(ctx.db, ctx.uid), LEGACY_READ);
  const logged = new Set(log.exists ? parseDeletionLog(log.data()) : []);
  const attempts = attemptsOf(ctx.db, ctx.uid);
  const writes = [...accepted].filter(([id]) => !logged.has(id));
  // Each its own commit, so each gets its own syncedAt: one shared time would make every read
  // from that time on read the whole batch again. Each field sent replaces the stored one whole
  // (a field it leaves out, such as a missing year, stays as the old tabs' merge kept it): a
  // merge would add every answers key to the ones stored, and the same id sent again with new
  // keys would grow the record past what its reads reserve, up to Firestore's 1 MiB.
  const outcomes = await Promise.allSettled(
    writes.map(([id, attempt]) =>
      ctx.fs.set(
        attempts.doc(id),
        { ...attempt, syncedAt: FieldValue.serverTimestamp() },
        { mergeFields: [...Object.keys(attempt), 'syncedAt'] },
      ),
    ),
  );
  if (outcomes.some((outcome) => outcome.status === 'fulfilled')) {
    await markChanged(ctx, ['attempts']);
  }
  // The browser sends what failed again; the records written meanwhile are written again, as
  // they were.
  const failed = outcomes.find(failure);
  if (failed) throw failed.reason;
  return {
    results: results.map((result) =>
      result.status === 'written' && logged.has(result.id)
        ? { id: result.id, status: 'deleted' as const }
        : result,
    ),
  };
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

/**
 * Each note in its own transaction: the newest version by updatedAt stays, whichever device
 * sends last. A later one on the server comes back as kept-newer for the sender to adopt.
 */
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
  const notes = notesOf(ctx.db, ctx.uid);
  const outcomes = await Promise.allSettled(
    accepted.map(({ note }) =>
      inTransaction(
        ctx,
        async (transaction) => {
          const ref = notes.doc(note.questionId);
          const snapshot = await transaction.get(ref, { maxDocBytes: NOTE_DOC_BYTES });
          const stored = snapshot.data();
          const storedVersion =
            typeof stored?.updatedAt === 'string' ? stored.updatedAt : '';
          if (snapshot.exists && storedVersion > note.updatedAt) {
            return { kept: toRawDoc(snapshot), wrote: false };
          }
          // The same version again, as when an answer was lost on the way: stored already.
          if (
            snapshot.exists &&
            storedVersion === note.updatedAt &&
            stored?.content === note.content &&
            stored?.questionId === note.questionId
          ) {
            return { kept: null, wrote: false };
          }
          transaction.set(ref, {
            questionId: note.questionId,
            content: note.content,
            updatedAt: note.updatedAt,
            syncedAt: FieldValue.serverTimestamp(),
          });
          return { kept: null, wrote: true };
        },
        { maxReads: NOTE_UNITS, maxWrites: NOTE_UNITS },
      ),
    ),
  );
  if (outcomes.some((outcome) => outcome.status === 'fulfilled' && outcome.value.wrote)) {
    await markChanged(ctx, ['notes']);
  }
  const failed = outcomes.find(failure);
  if (failed) throw failed.reason;
  outcomes.forEach((outcome, position) => {
    if (outcome.status !== 'fulfilled' || !outcome.value.kept) return;
    const { index, note } = accepted[position];
    results[index] = {
      questionId: note.questionId,
      status: 'kept-newer',
      server: outcome.value.kept,
    };
  });
  return { results };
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
