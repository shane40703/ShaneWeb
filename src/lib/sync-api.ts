import { CloudApiError, cloudFetch } from '@/lib/cloud-api';
import type { FullReadReason } from '@/lib/sync-read-reasons';
import { SYNC_PUSH_BODY_BYTES } from '@/lib/sync-records-limits';
import type { QuizAttempt, SyncedNote } from '@/lib/types';

/**
 * The signed-in account's 作答紀錄, 筆記, 難題標記 and deletion log through /api/cloud/sync.
 * A read pages through to its end or fails as a whole, so a caller never takes part of the
 * server for all of it. An answer of the wrong shape (a proxy's page, a newer server) fails
 * like a dropped connection, never as an empty server.
 */

/** A server document as it is stored, syncedAt aside (epoch ms, rounded down). */
export interface RawDoc {
  id: string;
  data: Record<string, unknown>;
  syncedAt: number | null;
}

export interface SyncRead {
  docs: RawDoc[];
  /**
   * When the first page was read (server ms). A record written while later pages were read has
   * a later syncedAt, so a read of the whole collection is complete up to this time.
   */
  readTime: number | null;
}

/**
 * since: synced at or after `after` (ms); all: the whole collection, with why it is read in
 * full for the server's log (every page carries it); ids: these, by id.
 */
export type SyncPull =
  | { mode: 'since'; after: number }
  | { mode: 'all'; reason?: FullReadReason }
  | { mode: 'ids'; ids: readonly string[] };

export interface AttemptPushResult {
  id: string;
  /** deleted: the account's deletion log lists it, so it was not written back. */
  status: 'written' | 'deleted' | 'rejected';
  reason?: string;
}

export interface NotePushResult {
  questionId: string;
  /** kept-newer: the server holds a later version, `server`, to adopt. */
  status: 'written' | 'kept-newer' | 'rejected';
  server?: RawDoc;
  reason?: string;
}

export interface DeletionLog {
  exists: boolean;
  /** Oldest first. */
  attemptIds: string[];
  syncedAt: number | null;
}

export interface CloudDifficult {
  exists: boolean;
  /** Sorted, each once; null when the stored list is not one (valid false). */
  questionIds: string[] | null;
  updatedAt: string | null;
  syncedAt: number | null;
  valid: boolean;
}

export interface AppliedDifficult {
  questionIds: string[];
  updatedAt: string | null;
  syncedAt: number | null;
}

/** A read that keeps answering with more pages than any account holds is a fault, not data. */
const MAX_PAGES = 2000;

function unreadable(what: string) {
  return new CloudApiError({
    code: 'unavailable',
    message: `The ${what} answer could not be read`,
    status: 200,
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const isMillis = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isMillisOrNull = (value: unknown) => value === null || isMillis(value);
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function isRawDoc(value: unknown): value is RawDoc {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    isObject(value.data) &&
    isMillisOrNull(value.syncedAt)
  );
}

function post<T>(path: string, body: unknown, signal?: AbortSignal) {
  return cloudFetch<T>(path, { method: 'POST', auth: true, body, signal });
}

async function pull(
  kind: 'attempts' | 'notes',
  request: SyncPull,
  signal?: AbortSignal,
): Promise<SyncRead> {
  const docs: RawDoc[] = [];
  let readTime: number | null = null;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer: unknown = await post(
      `/sync/${kind}/pull`,
      cursor === null ? request : { ...request, cursor },
      signal,
    );
    if (
      !isObject(answer) ||
      !Array.isArray(answer.docs) ||
      !answer.docs.every(isRawDoc) ||
      (answer.nextCursor !== null && typeof answer.nextCursor !== 'string') ||
      // The same page again would never end.
      (cursor !== null && answer.nextCursor === cursor)
    ) {
      throw unreadable(kind);
    }
    if (
      page === 0 &&
      isMillis(answer.readTime) &&
      Number.isSafeInteger(answer.readTime) &&
      answer.readTime >= 0
    )
      readTime = answer.readTime;
    docs.push(...answer.docs);
    if (answer.nextCursor === null) return { docs, readTime };
    cursor = answer.nextCursor;
  }
  throw unreadable(kind);
}

/** Every page of the attempts asked for; at most SYNC_RECORD_LIMITS.idsPerPull ids at once. */
export function pullAttempts(request: SyncPull, signal?: AbortSignal) {
  return pull('attempts', request, signal);
}

export function pullNotes(
  request: Exclude<SyncPull, { mode: 'ids' }>,
  signal?: AbortSignal,
) {
  return pull('notes', request, signal);
}

/**
 * How many attempts the server holds, readable or not. Null when there are too many to count
 * for one load, which must then remove nothing.
 */
export async function countAttempts(signal?: AbortSignal): Promise<number | null> {
  const answer: unknown = await post('/sync/attempts/count', {}, signal);
  const count = isObject(answer) ? answer.count : undefined;
  if (count !== null && !(Number.isSafeInteger(count) && (count as number) >= 0)) {
    throw unreadable('count');
  }
  return count as number | null;
}

function isAttemptResult(value: unknown): value is AttemptPushResult {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    (value.status === 'written' ||
      value.status === 'deleted' ||
      value.status === 'rejected')
  );
}

function isNoteResult(value: unknown): value is NotePushResult {
  return (
    isObject(value) &&
    typeof value.questionId === 'string' &&
    (value.status === 'written' ||
      value.status === 'rejected' ||
      (value.status === 'kept-newer' && isRawDoc(value.server)))
  );
}

/** One request: at most SYNC_RECORD_LIMITS.attemptsPerPush, as uploadBatches splits them. */
export async function pushAttempts(
  attempts: readonly QuizAttempt[],
  signal?: AbortSignal,
): Promise<AttemptPushResult[]> {
  const answer: unknown = await post('/sync/attempts/push', { attempts }, signal);
  const results = isObject(answer) ? answer.results : undefined;
  if (!Array.isArray(results) || !results.every(isAttemptResult))
    throw unreadable('push');
  return results;
}

/** One request: at most SYNC_RECORD_LIMITS.notesPerPush, as uploadBatches splits them. */
export async function pushNotes(
  notes: readonly SyncedNote[],
  signal?: AbortSignal,
): Promise<NotePushResult[]> {
  const answer: unknown = await post(
    '/sync/notes/push',
    {
      notes: notes.map(({ questionId, content, updatedAt }) => ({
        questionId,
        content,
        updatedAt,
      })),
    },
    signal,
  );
  const results = isObject(answer) ? answer.results : undefined;
  if (!Array.isArray(results) || !results.every(isNoteResult)) throw unreadable('push');
  return results;
}

/**
 * Deletes these attempts and lists them in the deletion log, in one transaction; at most
 * SYNC_RECORD_LIMITS.deletionsPerRequest. Returns the ids deleted.
 */
export async function deleteAttempts(
  attemptIds: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const answer: unknown = await post(
    '/sync/attempts/delete',
    { ids: attemptIds },
    signal,
  );
  const deleted = isObject(answer) ? answer.deleted : undefined;
  if (!isStringList(deleted)) throw unreadable('delete');
  return deleted;
}

export async function readDeletionLog(signal?: AbortSignal): Promise<DeletionLog> {
  const answer: unknown = await cloudFetch('/sync/deletions', { auth: true, signal });
  if (
    !isObject(answer) ||
    typeof answer.exists !== 'boolean' ||
    !isStringList(answer.attemptIds) ||
    !isMillisOrNull(answer.syncedAt)
  ) {
    throw unreadable('deletion log');
  }
  return answer as unknown as DeletionLog;
}

export async function readDifficult(signal?: AbortSignal): Promise<CloudDifficult> {
  const answer: unknown = await cloudFetch('/sync/difficult', { auth: true, signal });
  if (
    !isObject(answer) ||
    typeof answer.exists !== 'boolean' ||
    typeof answer.valid !== 'boolean' ||
    (answer.questionIds !== null && !isStringList(answer.questionIds)) ||
    (answer.valid && answer.questionIds === null) ||
    (answer.updatedAt !== null && typeof answer.updatedAt !== 'string') ||
    !isMillisOrNull(answer.syncedAt)
  ) {
    throw unreadable('difficult');
  }
  return answer as unknown as CloudDifficult;
}

/**
 * Applies these changes to the latest server list; returns the list as stored. One request:
 * at most MAX_DIFFICULT_CHANGES (difficult-marks.ts), as the provider splits them.
 */
export async function applyDifficult(
  changes: Readonly<Record<string, boolean>>,
  signal?: AbortSignal,
): Promise<AppliedDifficult> {
  const answer: unknown = await post('/sync/difficult', { changes }, signal);
  if (
    !isObject(answer) ||
    !isStringList(answer.questionIds) ||
    (answer.updatedAt !== null && typeof answer.updatedAt !== 'string') ||
    !isMillisOrNull(answer.syncedAt)
  ) {
    throw unreadable('difficult');
  }
  return answer as unknown as AppliedDifficult;
}

const encoder = new TextEncoder();
/** Room for the body's own braces and key. */
const BODY_OVERHEAD = 64;

/**
 * Uploads split into requests of at most `maxItems`, each body under `maxBytes` of JSON. One
 * record bigger than that still goes, alone: the server refuses it, not the whole upload.
 */
export function uploadBatches<T>(
  items: readonly T[],
  maxItems: number,
  maxBytes = SYNC_PUSH_BODY_BYTES,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = BODY_OVERHEAD;
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (batch.length && (batch.length >= maxItems || bytes + size > maxBytes)) {
      batches.push(batch);
      batch = [];
      bytes = BODY_OVERHEAD;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
