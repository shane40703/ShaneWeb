import { hasPracticeAnswers, latestPracticeStamp, parsePracticeSession, PRACTICE_SESSION_STORAGE_KEY, type PracticeSession } from '@/features/practice/practice-session';
import { parseStoredQuizProgress, QUIZ_PROGRESS_STORAGE_KEY, type QuizProgressByQuestion, type QuizQuestionProgress } from '@/features/practice/mock-exam-progress';
import { isMockExamStarted } from '@/features/practice/mock-exam';
import { nextChangeStamp, readChangeStamp } from '@/features/practice/change-stamps';
import { REMOTE_PROGRESS_URL } from './progress-events';

export const PROGRESS_OWNER_KEY = 'shaneweb:progress-owner';
export const PROGRESS_JOURNAL_KEY = 'shaneweb:progress-journal:';
/** The name this browser writes its versions under, one for all its tabs (see trackLocalProgress). */
export const PROGRESS_WRITER_KEY = 'shaneweb:progress-writer';
export const MAX_PROGRESS_BYTES = 700000;
export interface ProgressRecord {
  version: 1;
  /**
   * The draft, as JSON. Null for none: none was held, it was removed, or a release that kept no
   * cleared draft cleared it (交卷, a daily set finished, abandoned or redrawn). This release keeps
   * the cleared draft itself (see mergeProgress).
   */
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
 * version the upload was not built on, whichever clock is ahead, so that device takes it or merges
 * it with its own (mergeProgress) and sends that built on it.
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

/**
 * What a mock-exam page records in a question's entry besides its work: time on it, when it was
 * opened or last changed, and when its work changed (workAt, the change stamp). The mark 交卷
 * leaves on each entry it empties (handedIn) is work.
 */
const SELF_RECORDED_PAPER_FIELDS = new Set(['elapsedSeconds', 'startedAt', 'updatedAt', 'visitedAt', 'workAt']);
/** JSON with each object's keys in order, so equal values give equal strings. */
function canonicalJson(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item);
}

/**
 * The work in a draft, as one string: the answers, selections and strike-outs in it, the marks
 * 交卷 leaves on a paper's entries, and for a daily set which set it is. Not what a page records
 * by itself: seconds on a question, the question open, when one was opened or last changed, or
 * that it was opened at all; nor the change stamps, when the work changed. Two copies that differ
 * only there hold the same work. No draft (null) gives 'cleared'.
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
      delete work.startAt;
      delete work.changedAt;
      delete work.resetAt;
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
 * The change stamps in a draft, as one string: in a paper each question's workAt, in a daily set
 * its startAt and resetAt and each question's changedAt; one missing or not a stamp counts as 0, as
 * in mergeProgress. Only work moves them, never what a page records by itself, and work that
 * ends as it began (an answer changed and changed back) still leaves them later: two copies with
 * the same work and the same stamps differ at most in what a page records by itself. A daily set
 * holds no changedAt at or before its resetAt (normalizeProgress drops it: the clear is the later
 * change of that question), so the same stamps give the same string. No draft (null) gives
 * 'cleared'. Undefined when the payload cannot be read.
 */
export function progressStamps(id: string, payload: string | null): string | undefined {
  if (payload === null) return 'cleared';
  try {
    if (id === 'practice') {
      const session = parsePracticeSession(payload);
      if (!session) return undefined;
      const changedAt = Object.entries(session.changedAt ?? {}).filter(([, stamp]) => readChangeStamp(stamp) > 0);
      return canonicalJson({
        startAt: readChangeStamp(session.startAt),
        resetAt: readChangeStamp(session.resetAt),
        changedAt: Object.fromEntries(changedAt),
      });
    }
    const progress = readPaperDraft(id, payload);
    if (!progress) return undefined;
    return canonicalJson(Object.fromEntries(Object.entries(progress).flatMap(([question, entry]) => {
      const stamp = readChangeStamp(entry?.workAt);
      return stamp > 0 ? [[question, stamp]] : [];
    })));
  } catch { return undefined; }
}

/** A 53-bit hash of `text` (the cyrb53 mix, public domain), as a short string. */
function shortHash(text: string) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * progressWork as a short hash, short enough to keep beside each version a browser takes;
 * undefined when the work cannot be told.
 */
export function progressWorkKey(id: string, payload: string | null): string | undefined {
  const work = progressWork(id, payload);
  return work === undefined ? undefined : shortHash(work);
}

/** progressStamps as a short hash, kept beside progressWorkKey; undefined when the stamps cannot be told. */
export function progressStampKey(id: string, payload: string | null): string | undefined {
  const stamps = progressStamps(id, payload);
  return stamps === undefined ? undefined : shortHash(stamps);
}

/** progressStampKey of a draft that holds no change stamps, as drafts saved before there were any. */
export function unstampedProgressKey(id: string) {
  return shortHash(canonicalJson(id === 'practice' ? { startAt: 0, resetAt: 0, changedAt: {} } : {}));
}

/**
 * This device's copy of a draft (`local`) and the cloud's (`remote`) as one, never asking which to
 * keep. Each question keeps its later change by the change stamps, a tie going to the cloud: of a
 * paper, its entry's workAt; of a daily set, the later of the question's changedAt and the set's
 * resetAt (a missing or invalid stamp counts as 0). A paper's entries changed before there were
 * stamps go by their updatedAt first. A question both copies hold alike keeps the later of its
 * two stamps: work changed and changed back is still the later change, which an older change on a
 * third copy must not undo.
 * A clear is kept as the cleared draft itself, a change of every question in it: a daily set
 * finished, abandoned or redone (完成練習, 放棄, 重做) has every question emptied at its resetAt,
 * and a paper handed in (交卷) has every entry emptied and marked handed in, at one stamp after all
 * it held. So what the other copy did before a clear does not come back and what it did after it
 * stays, whichever copy went up first, and whatever this browser took or sent before. In a daily
 * set a confirmed answer stays unless the other copy cleared the set after it. Of a question
 * neither copy changed after the later of the two copies' clears, the seconds are those of the
 * copy cleared then, and so is the question open when the other copy changed nothing after that
 * clear: what a copy that never saw a finish counted does not come back with it. Of two different
 * daily sets the one worked on last stays whole: the later of its start (drawn or redone) and the
 * last change of a question that still holds an answer, selection or strike-out, so a set with no
 * work counts from its start; seconds, the question open and a clear do not count.
 * A side with no draft (null) was cleared by a release that kept no cleared draft, if it held one:
 * a daily set on the other side stays whole when worked on after that version, and goes
 * otherwise; of a paper, the entries changed after it stay.
 * Normalized; the cloud's copy when the merge would be more than the server takes.
 */
export function mergeProgress(id: string, local: ProgressRecord, remote: ProgressRecord): string | null {
  if (local.payload === remote.payload) return remote.payload;
  const merged = id === 'practice' ? mergePractice(local, remote) : mergePaper(id, local, remote);
  if (merged === null) return null;
  const payload = normalizeProgress(id, typeof merged === 'string' ? merged : JSON.stringify(merged));
  return payload === undefined || (payload !== null && new TextEncoder().encode(payload).length > MAX_PROGRESS_BYTES)
    ? remote.payload : payload;
}

/** A paper draft's entries as normalizeProgress keeps them; undefined when the payload cannot be read. */
function readPaperDraft(id: string, payload: string): QuizProgressByQuestion | undefined {
  try {
    const scope = id.replaceAll('-', ':');
    return parseStoredQuizProgress(JSON.stringify({ version: 2, scopes: { [scope]: JSON.parse(payload) } }))[scope];
  } catch { return undefined; }
}

/** An entry's answer and strike-outs, as one string: what is left besides the self-recorded fields. */
const entryWork = (entry: QuizQuestionProgress) =>
  canonicalJson(Object.fromEntries(Object.entries(entry).filter(([field]) => !SELF_RECORDED_PAPER_FIELDS.has(field))));

/**
 * Of one question's two entries, the one to keep: the later change. For the same work, the
 * cloud's entry, stamped with the later of the two changes.
 */
function laterEntry(local: QuizQuestionProgress, remote: QuizQuestionProgress) {
  const localAt = readChangeStamp(local.workAt);
  const remoteAt = readChangeStamp(remote.workAt);
  if (entryWork(local) === entryWork(remote)) return localAt > remoteAt ? { ...remote, workAt: localAt } : remote;
  if (localAt !== remoteAt) return localAt > remoteAt ? local : remote;
  // Entries changed before there were stamps: the later updatedAt, which time on them moves too.
  const updated = (entry: QuizQuestionProgress) => (typeof entry.updatedAt === 'string' ? entry.updatedAt : '');
  return updated(local) > updated(remote) ? local : remote;
}

function mergePaper(id: string, local: ProgressRecord, remote: ProgressRecord): QuizProgressByQuestion | string | null {
  if (local.payload === null || remote.payload === null) {
    // No draft on one side, as a 交卷 by a release that kept none leaves: of the other side's
    // draft, only what changed after it stays.
    const [cleared, kept] = local.payload === null ? [local, remote] : [remote, local];
    const entries = Object.entries(kept.payload === null ? {} : readPaperDraft(id, kept.payload) ?? {})
      .filter(([, entry]) => readChangeStamp(entry?.workAt) > cleared.updatedAt);
    return entries.length ? Object.fromEntries(entries) : null;
  }
  const own = readPaperDraft(id, local.payload) ?? {};
  const cloud = readPaperDraft(id, remote.payload);
  if (!cloud) return remote.payload;
  // Every question either side has: one side's entry as it is, both sides' the later, an entry
  // 交卷 emptied and marked counting as emptied then.
  const merged: QuizProgressByQuestion = {};
  for (const question of new Set([...Object.keys(cloud), ...Object.keys(own)])) {
    const mine = own[question];
    const theirs = cloud[question];
    merged[question] = mine && theirs ? laterEntry(mine, theirs) : theirs ?? mine;
  }
  return merged;
}

/** A question's confirmed answer, selection and strike-outs in a set, as one string. */
const questionState = (session: PracticeSession, question: string) =>
  canonicalJson({ answer: session.answers[question], draft: session.drafts[question], eliminated: session.eliminated[question] });

/** When a question of a set last changed: the later of its own stamp and the set's last clear (resetAt). */
const questionStamp = (session: PracticeSession, question: string) =>
  Math.max(readChangeStamp(session.changedAt?.[question]), readChangeStamp(session.resetAt));

/**
 * Of two copies of one set, the one whose state of `question` to keep, or null when both hold the
 * same. A confirmed answer stays unless the other copy cleared the set after it; otherwise the
 * later change, the cloud's on a tie.
 */
function laterQuestion(local: PracticeSession, remote: PracticeSession, question: string) {
  if (questionState(local, question) === questionState(remote, question)) return null;
  if (Boolean(local.answers[question]) !== Boolean(remote.answers[question])) {
    const [confirmed, other] = local.answers[question] ? [local, remote] : [remote, local];
    return readChangeStamp(other.resetAt) > questionStamp(confirmed, question) ? other : confirmed;
  }
  return questionStamp(local, question) > questionStamp(remote, question) ? local : remote;
}

/** The larger of two numbers, either of which may be missing. */
const larger = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));

/**
 * When a daily set was last worked on, which tells two different sets apart in a merge: the later
 * of its start (startAt: drawn, or redone with 重做) and the last change of a question that still
 * holds an answer, selection or strike-out. Seconds, the question open and a clear (完成練習,
 * 放棄) do not count, so a set with no work counts from its start.
 */
function workedOn(set: PracticeSession) {
  const worked = set.questionIds.filter((question) =>
    set.answers[question] || set.drafts[question] !== undefined || set.eliminated[question]?.length);
  return Math.max(readChangeStamp(set.startAt), ...worked.map((question) => questionStamp(set, question)));
}

function mergePractice(local: ProgressRecord, remote: ProgressRecord): PracticeSession | string | null {
  if (local.payload === null || remote.payload === null) {
    // No draft on one side, as a set finished, abandoned or redrawn by a release that kept none
    // leaves: the set on the other side stays whole when worked on after it, and goes otherwise.
    const [cleared, kept] = local.payload === null ? [local, remote] : [remote, local];
    const set = parsePracticeSession(kept.payload);
    if (!set) return null;
    return workedOn(set) > cleared.updatedAt ? kept.payload : null;
  }
  const own = parsePracticeSession(local.payload);
  const cloud = parsePracticeSession(remote.payload);
  if (!own || !cloud) return remote.payload;
  // Two different sets: the one worked on last, whole; on a tie, the cloud's.
  if (own.id !== cloud.id || own.questionIds.length !== cloud.questionIds.length ||
    own.questionIds.some((question, index) => question !== cloud.questionIds[index])) {
    return workedOn(own) > workedOn(cloud) ? local.payload : remote.payload;
  }
  const resetAt = larger(own.resetAt, cloud.resetAt);
  const reset = readChangeStamp(resetAt);
  // The copy cleared after the other one, if either was: finished, abandoned or redone later.
  const ownReset = readChangeStamp(own.resetAt);
  const cloudReset = readChangeStamp(cloud.resetAt);
  const newer = ownReset > cloudReset ? own : cloudReset > ownReset ? cloud : undefined;
  const answers: PracticeSession['answers'] = {};
  const drafts: PracticeSession['drafts'] = {};
  const eliminated: PracticeSession['eliminated'] = {};
  const elapsedSeconds: PracticeSession['elapsedSeconds'] = {};
  const changedAt: Record<string, number> = {};
  for (const question of cloud.questionIds) {
    const winner = laterQuestion(own, cloud, question);
    const kept = winner ?? cloud;
    if (kept.answers[question]) answers[question] = kept.answers[question];
    if (kept.drafts[question] !== undefined) drafts[question] = kept.drafts[question];
    if (kept.eliminated[question]) eliminated[question] = kept.eliminated[question];
    // Changed on neither copy since the later clear: the seconds of the copy cleared then.
    // Otherwise those of the state kept; the same on both, the more of the two.
    const changedSince = readChangeStamp(own.changedAt?.[question]) > reset || readChangeStamp(cloud.changedAt?.[question]) > reset;
    const seconds = newer && !changedSince ? newer.elapsedSeconds[question]
      : winner ? winner.elapsedSeconds[question] : larger(own.elapsedSeconds[question], cloud.elapsedSeconds[question]);
    if (seconds !== undefined) elapsedSeconds[question] = seconds;
    // The change of the state kept, or the later of the two for the same state. One no later than
    // the clear is the clear itself, which resetAt stands for.
    const stamp = winner ? questionStamp(winner, question) : Math.max(questionStamp(own, question), questionStamp(cloud, question));
    if (stamp > reset) changedAt[question] = stamp;
  }
  // The question open: of the copy cleared later when the other changed nothing after that clear;
  // otherwise of the copy saved last.
  const older = newer === own ? cloud : own;
  const currentIndex = newer && latestPracticeStamp(older) < reset ? newer.currentIndex
    : local.updatedAt > remote.updatedAt ? own.currentIndex : cloud.currentIndex;
  // The rest (option order, subject, range, category) is the cloud's: one set has one of each.
  return {
    ...cloud, answers, drafts, eliminated, elapsedSeconds, changedAt, currentIndex,
    // A stamp missing on both stays missing: JSON leaves out what is undefined.
    startAt: larger(own.startAt, cloud.startAt),
    resetAt,
  };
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

/**
 * This browser's copy of a record as its journal holds it, a draft or none (null); undefined when
 * it holds nothing of the record or storage cannot be read. Its version (updatedAt) is at least
 * every change stamp in it, so work that takes its place (a new daily set, a paper started again
 * after a 交卷 that left none) is stamped after it.
 */
export function readOwnProgress(id: string, storage?: Storage): ProgressRecord | undefined {
  try {
    const store = storage ?? window.localStorage;
    return readProgressJournal(store, store.getItem(PROGRESS_OWNER_KEY) ?? '')[id];
  } catch { return undefined; }
}

/**
 * A new daily set, as just created, as it takes the place of this browser's: its start (startAt)
 * stamped after every stamp of the set it replaces and after the version of this browser's copy,
 * whatever the clocks say. Of two different sets a merge keeps the one worked on last, a set
 * counting from its start until it holds work: the new set so stays over a copy of the set it
 * replaced, from another device, worked on before it.
 */
export function stampNewPracticeSet(session: PracticeSession, storage?: Storage): PracticeSession {
  let after = 0;
  try {
    const store = storage ?? window.localStorage;
    const replaced = parsePracticeSession(store.getItem(PRACTICE_SESSION_STORAGE_KEY));
    after = Math.max(readOwnProgress('practice', store)?.updatedAt ?? 0, replaced ? latestPracticeStamp(replaced) : 0);
  } catch { /* Storage cannot be read: there is no copy here to follow. */ }
  const startAt = readChangeStamp(session.startAt);
  return startAt > after ? session : { ...session, startAt: nextChangeStamp(after, startAt) };
}

/**
 * Whether a draft holds work: of a daily set, an answer, selection or strike-out; of a paper, one
 * in an entry 交卷 did not empty. Not a set just drawn, finished or abandoned, nor a paper handed
 * in or only opened.
 */
export function progressHoldsWork(id: string, payload: string | null) {
  if (payload === null) return false;
  if (id === 'practice') {
    const session = parsePracticeSession(payload);
    return Boolean(session && hasPracticeAnswers(session));
  }
  const draft = readPaperDraft(id, payload);
  return Boolean(draft && isMockExamStarted(draft));
}

/**
 * This browser's drafts, as its journal keeps them: the daily set whenever the page holds one,
 * with work or none (just drawn, or kept cleared after 完成練習, 放棄 or 重做), and each paper's
 * draft (handed in too, kept cleared after 交卷).
 */
export function readLocalProgress(storage: Storage): Record<string, string> {
  const result: Record<string, string> = {};
  const practice = parsePracticeSession(storage.getItem(PRACTICE_SESSION_STORAGE_KEY));
  if (practice) result.practice = JSON.stringify(practice);
  for (const [scope, progress] of Object.entries(parseStoredQuizProgress(storage.getItem(QUIZ_PROGRESS_STORAGE_KEY)))) {
    const id = scope.replaceAll(':', '-');
    if (validProgressId(id)) result[id] = JSON.stringify(progress);
  }
  return result;
}

/** Missing entries become tombstones: a draft no longer held here goes up as none (null). */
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
