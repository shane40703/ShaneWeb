import { hasPracticeProgress, parsePracticeSession, PRACTICE_SESSION_STORAGE_KEY } from '@/features/practice/practice-session';
import { parseStoredQuizProgress, QUIZ_PROGRESS_STORAGE_KEY } from '@/features/practice/mock-exam-progress';
import { REMOTE_PROGRESS_URL } from './progress-events';

export const PROGRESS_OWNER_KEY = 'shaneweb:progress-owner';
export const PROGRESS_JOURNAL_KEY = 'shaneweb:progress-journal:';
export const MAX_PROGRESS_BYTES = 700000;
export interface ProgressRecord {
  version: 1;
  payload: string | null;
  updatedAt: number;
  writer: string;
}
export type ProgressJournal = Record<string, ProgressRecord>;
/** One server version of a record. A device keeps the last one it took, and builds its edits on it. */
export type ProgressVersion = Pick<ProgressRecord, 'updatedAt' | 'writer'>;

export function validProgressId(id: string) {
  return id === 'practice' || /^paper-(law|env|construction|structure)-\d{3}$/.test(id);
}

/** Canonicalise and validate before either upload or adoption. No question bodies or images. */
export function normalizeProgress(id: string, payload: unknown): string | null | undefined {
  if (!validProgressId(id)) return undefined;
  if (payload === null) return null;
  if (typeof payload !== 'string' || new TextEncoder().encode(payload).length > MAX_PROGRESS_BYTES) return undefined;
  if (id === 'practice') {
    try {
      const value = JSON.parse(payload);
      if (typeof value?.id !== 'string' || !value.id) return undefined;
    } catch { return undefined; }
    const session = parsePracticeSession(payload);
    return session ? JSON.stringify(session) : undefined;
  }
  try {
    const scope = id.replaceAll('-', ':');
    const progress = parseStoredQuizProgress(JSON.stringify({ version: 2, scopes: { [scope]: JSON.parse(payload) } }))[scope];
    return progress ? JSON.stringify(progress) : undefined;
  } catch { return undefined; }
}

export function parseProgressRecord(id: string, value: unknown): ProgressRecord | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as ProgressRecord;
  const payload = normalizeProgress(id, data.payload);
  return data.version === 1 && payload !== undefined && Number.isSafeInteger(data.updatedAt) && data.updatedAt >= 0 &&
    typeof data.writer === 'string' && data.writer.length > 0 && data.writer.length <= 80
    ? { version: 1, payload, updatedAt: data.updatedAt, writer: data.writer } : null;
}

/** Logical time plus a stable writer breaks simultaneous-edit ties on all devices. */
export function compareProgress(a: ProgressVersion, b: ProgressVersion) {
  return a.updatedAt - b.updatedAt || (a.writer < b.writer ? -1 : a.writer > b.writer ? 1 : 0);
}

/**
 * Whether the server keeps `stored` over `upload`: a newer or equal version, or another device's
 * version the upload was not built on, whichever clock is ahead, so that device asks which to keep.
 * `base` is the version the upload was built on: null when the device has seen none, undefined from
 * a tab that does not say (the versions alone decide). A stale base is no conflict with the same
 * writer's version (this browser's other tab, or its own upload whose answer was lost), nor with
 * equal contents: then the versions alone decide too.
 */
export function keepsStoredProgress(stored: ProgressRecord, upload: ProgressRecord, base?: ProgressVersion | null) {
  if (compareProgress(stored, upload) >= 0) return true;
  const builtOnStored = base && base.updatedAt === stored.updatedAt && base.writer === stored.writer;
  return base !== undefined && !builtOnStored && stored.writer !== upload.writer && stored.payload !== upload.payload;
}

/** What a mock-exam page records in a question's entry by itself: time on it, when it was opened or last changed. */
const SELF_RECORDED_PAPER_FIELDS = new Set(['elapsedSeconds', 'startedAt', 'updatedAt', 'visitedAt']);
/** JSON with each object's keys in order, so equal values give equal strings. */
function canonicalJson(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item);
}

/**
 * The work in a draft, as one string: the answers, selections and strike-outs in it, and for a
 * daily set which set it is. Not what a page records by itself: seconds on a question, the question
 * open, when one was opened or last changed, or that it was opened at all. Two copies that differ
 * only there hold the same work. A cleared draft (交卷, a finished or abandoned set) is work too.
 * Undefined when the payload cannot be read. Only for normalized payloads: an id-less set gets a new id each time.
 */
export function progressWork(id: string, payload: string | null): string | undefined {
  if (payload === null) return 'cleared';
  try {
    if (id === 'practice') {
      const session = parsePracticeSession(payload);
      if (!session) return undefined;
      const work: Partial<typeof session> = { ...session };
      delete work.elapsedSeconds;
      delete work.currentIndex;
      return canonicalJson(work);
    }
    const scope = id.replaceAll('-', ':');
    const progress = parseStoredQuizProgress(JSON.stringify({ version: 2, scopes: { [scope]: JSON.parse(payload) } }))[scope];
    if (!progress) return undefined;
    return canonicalJson(Object.fromEntries(Object.entries(progress).flatMap(([question, entry]) => {
      const work = Object.fromEntries(Object.entries(entry ?? {}).filter(([field]) => !SELF_RECORDED_PAPER_FIELDS.has(field)));
      return Object.keys(work).length ? [[question, work]] : [];
    })));
  } catch { return undefined; }
}

/**
 * A 53-bit hash of progressWork (the cyrb53 mix, public domain), short enough to keep beside each
 * version a browser takes; undefined when the work cannot be told.
 */
export function progressWorkKey(id: string, payload: string | null): string | undefined {
  const work = progressWork(id, payload);
  if (work === undefined) return undefined;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < work.length; index++) {
    const code = work.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function readProgressJournal(storage: Storage, owner: string): ProgressJournal {
  try {
    const values = JSON.parse(storage.getItem(PROGRESS_JOURNAL_KEY + owner) ?? '{}');
    return Object.fromEntries(Object.entries(values).flatMap(([id, value]) => {
      const record = parseProgressRecord(id, value);
      return record ? [[id, record]] : [];
    }));
  } catch { return {}; }
}

export function readLocalProgress(storage: Storage): Record<string, string> {
  const result: Record<string, string> = {};
  const practice = parsePracticeSession(storage.getItem(PRACTICE_SESSION_STORAGE_KEY));
  if (practice && (hasPracticeProgress(practice) || practice.currentIndex > 0)) result.practice = JSON.stringify(practice);
  for (const [scope, progress] of Object.entries(parseStoredQuizProgress(storage.getItem(QUIZ_PROGRESS_STORAGE_KEY)))) {
    const id = scope.replaceAll(':', '-');
    if (validProgressId(id)) result[id] = JSON.stringify(progress);
  }
  return result;
}

/** Missing entries become tombstones, so completed/reset work cannot return from a stale device. */
export function captureProgress(journal: ProgressJournal, local: Record<string, string>, writer: string, now = Date.now()): ProgressJournal {
  const next = { ...journal };
  for (const id of new Set([...Object.keys(journal), ...Object.keys(local)])) {
    const payload = local[id] ?? null;
    if (journal[id]?.payload === payload) continue;
    next[id] = { version: 1, payload, writer, updatedAt: Math.max(now, (journal[id]?.updatedAt ?? -1) + 1) };
  }
  return next;
}

/** Preserve DOM order, draft schemas and native cross-tab subscriptions. No write echo. */
export function applyProgressRecord(storage: Storage, id: string, record: ProgressRecord, notify = true) {
  const key = id === 'practice' ? PRACTICE_SESSION_STORAGE_KEY : QUIZ_PROGRESS_STORAGE_KEY;
  const oldValue = storage.getItem(key);
  let newValue = record.payload;
  if (id !== 'practice') {
    const scopes = parseStoredQuizProgress(oldValue);
    const scope = id.replaceAll('-', ':');
    if (record.payload === null) delete scopes[scope];
    else scopes[scope] = JSON.parse(record.payload);
    newValue = JSON.stringify({ version: 2, scopes });
  }
  if (newValue !== oldValue) {
    if (newValue === null) storage.removeItem(key);
    else storage.setItem(key, newValue);
  }
  const event = new StorageEvent('storage', { key, oldValue, newValue, url: REMOTE_PROGRESS_URL });
  if (notify) window.dispatchEvent(event);
  return event;
}
