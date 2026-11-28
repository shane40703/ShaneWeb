import {
  createContext,
  type Dispatch,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  GoogleAuthProvider,
  getRedirectResult,
  onAuthStateChanged,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import { CloudApiError, isCloudPaused } from '@/lib/cloud-api';
import {
  createVisiblePoller,
  defaultPollBackoff,
  PAUSE_RECHECK_MS,
  POLL_BACKOFF,
  type VisiblePoller,
} from '@/lib/cloud-poll';
import {
  SYNC_MARKER_MIN_GAP_MS,
  subscribeSyncMarker,
  type SyncKind,
} from '@/lib/cloud-sync-marker';
import {
  attemptsGoneFromServer,
  CLOUD_SYNC_CHECKPOINT_PREFIX,
  cloudSyncCheckpointIsValid,
  loadCloudSyncCheckpoint,
  otherAttemptsDue,
  saveCloudSyncCheckpoint,
} from '@/lib/cloud-sync-checkpoint';
import { MAX_DIFFICULT_CHANGES } from '@/lib/difficult-marks';
import {
  firebaseConfigurationAvailable,
  getFirebaseServices,
} from '@/lib/firebase-client';
import { firestoreErrorCode } from '@/lib/firestore-error-code';
import { isQuizAttempt } from '@/lib/study';
import {
  applyDifficult,
  countAttempts,
  deleteAttempts,
  pullAttempts,
  pullNotes,
  pushAttempts,
  pushNotes,
  readDeletionLog,
  readDifficult,
  uploadBatches,
  type SyncRead,
} from '@/lib/sync-api';
import { SYNC_RECORD_LIMITS } from '@/lib/sync-records-limits';
import type { QuizAttempt, SyncedNote } from '@/lib/types';
import type { AppAction } from '@/state/app-reducer';
import { useAppState } from '@/state/app-state';
import { ProgressSyncBridge } from './progress-sync-bridge';
import type { ProgressConflict, ProgressSyncState } from '@/lib/progress-sync-client';
import { PROGRESS_RESOLVE_EVENT, PROGRESS_SYNC_NOW_EVENT } from '@/lib/progress-events';

// The server applies 難題標記 changes the same way, in its transaction.
export { applyDifficultChanges, parseCloudDifficultSettings } from '@/lib/difficult-marks';

type CloudSyncStatus =
  | 'disabled'
  | 'signed-out'
  | 'syncing'
  | 'pending'
  | 'synced'
  | 'error'
  | 'paused';

interface CloudSyncContextValue {
  user: User | null;
  status: CloudSyncStatus;
  error: string;
  /** With status 'paused': when the day's cloud budget comes back (epoch ms), if known. */
  pausedUntil: number | null;
  progressConflicts: ProgressConflict[];
  syncProgressNow: () => void;
  resolveProgressConflict: (id: string, choice: 'local' | 'remote') => void;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
}

const CloudSyncContext = createContext<CloudSyncContextValue | null>(null);

/** What the card says when a step fails. */
const MESSAGES = {
  load: '作答紀錄同步失敗，請檢查網路連線。',
  notConfigured: '雲端同步暫時無法使用，紀錄都保存在這台裝置。',
  someAttempts: '部分作答紀錄暫時無法同步到雲端，已保存在本機。',
  attemptsLater: '最新作答仍保存在本機，恢復連線後會自動同步。',
  attemptsRefused: '最新作答仍保存在本機，恢復連線後請重新登入同步。',
  notesLater: '最新筆記仍保存在本機，恢復連線後會自動同步。',
  notesRefused: '最新筆記仍保存在本機，恢復連線後請重新登入同步。',
  deletionLater: '紀錄已從本機移除，恢復連線後會自動刪除雲端紀錄。',
  deletionRefused: '紀錄已從本機移除，恢復連線後請重新登入以刪除雲端紀錄。',
  difficult: '最新難題標記仍保存在本機，恢復連線後會重試同步。',
  difficultInvalid: '雲端難題標記資料異常，本機標記仍保留。',
  readAttempts: '無法讀取雲端作答紀錄，請稍後再試。',
  readNotes: '無法讀取雲端筆記，請稍後再試。',
  readDifficult: '無法讀取雲端難題標記，請稍後再試。',
} as const;

function firebaseAuthErrorCode(reason: unknown) {
  return reason && typeof reason === 'object' && 'code' in reason &&
    typeof reason.code === 'string'
    ? reason.code
    : '';
}

/** Set while the page is away at Google, so the way back says 登入中 until Firebase answers. */
const SIGN_IN_PENDING_KEY = 'shaneweb:sign-in-pending';

function signInPending() {
  try {
    return sessionStorage.getItem(SIGN_IN_PENDING_KEY) === '1';
  } catch {
    return false;
  }
}

function setSignInPending(pending: boolean) {
  try {
    if (pending) sessionStorage.setItem(SIGN_IN_PENDING_KEY, '1');
    else sessionStorage.removeItem(SIGN_IN_PENDING_KEY);
  } catch {
    // Without storage the way back shows 跨裝置同步 until Firebase answers.
  }
}

export function getFirebaseSignInErrorMessage(reason: unknown) {
  switch (firebaseAuthErrorCode(reason)) {
    case 'auth/unauthorized-domain':
      return '目前網域尚未加入 Firebase Authorized domains。';
    case 'auth/operation-not-allowed':
      return 'Firebase 尚未啟用 Google 登入方式。';
    case 'auth/network-request-failed':
      return '無法連線至 Google 登入服務，請檢查網路後重試。';
    case 'auth/invalid-api-key':
    case 'auth/api-key-not-valid.-please-pass-a-valid-api-key.':
      return 'Firebase API Key 設定無效，請檢查正式環境變數。';
    default:
      return 'Google 登入未完成，請稍後重試。';
  }
}

function cloudAttempt(data: unknown): QuizAttempt | null {
  if (!data || typeof data !== 'object') return null;
  const attempt = { ...(data as Record<string, unknown>) };
  delete attempt.syncedAt;
  return isQuizAttempt(attempt) ? attempt : null;
}

/**
 * What a batch of attempt changes means for this device. `confirmed` holds the records the
 * server has accepted; only those can be deleted from elsewhere. A pending change, this
 * device's own write on its way, is not incoming: local state has it already, and merging it
 * would send it again. A removal of a record never confirmed changes nothing. A record in
 * `deleted` that the server holds again was sent back by a device that missed its deletion:
 * it is neither merged nor confirmed, only listed in `sentBack` to delete again. A read
 * through /api/cloud brings only records the server holds, none of them pending.
 */
export function readAttemptChanges(
  changes: readonly {
    type: 'added' | 'modified' | 'removed';
    id: string;
    data: unknown;
    pending: boolean;
  }[],
  confirmed: Set<string>,
  deleted: ReadonlySet<string> = new Set(),
) {
  const incoming: QuizAttempt[] = [];
  const removed: string[] = [];
  const sentBack: string[] = [];
  changes.forEach((change) => {
    if (change.type === 'removed') {
      if (confirmed.delete(change.id)) removed.push(change.id);
      return;
    }
    if (change.pending) return;
    if (deleted.has(change.id)) {
      sentBack.push(change.id);
      return;
    }
    const attempt = cloudAttempt(change.data);
    if (!attempt) return;
    confirmed.add(attempt.id);
    incoming.push(attempt);
  });
  return { incoming, removed, sentBack };
}

/**
 * Attempts are immutable by id. Existing server records must not be rewritten at every login,
 * nor records still on their way or refused for good (`skippedIds`).
 */
export function pendingAttemptUploads<T extends { id: string }>(items: readonly T[], confirmedIds: ReadonlySet<string>, ...skippedIds: ReadonlySet<string>[]) {
  return items.filter((item) => !confirmedIds.has(item.id) && !skippedIds.some((ids) => ids.has(item.id)));
}

/**
 * Keys of the records being written now, and of those the server refused. `retired` is set
 * when the account changes, so a write still settling for the last one marks nothing.
 */
interface WriteGuards {
  inFlight: Set<string>;
  rejected: Set<string>;
  retired: boolean;
}

function writeGuards(): WriteGuards {
  return { inFlight: new Set(), rejected: new Set(), retired: false };
}

/**
 * How a failed request ends. 'paused': a daily budget is spent, and the cloud waits until it
 * comes back while the device keeps everything. 'final': the server refused the request, or
 * this deployment has no server key, so sending it again this session fails the same way.
 * 'passing': no network, a busy server, or a 404 from a deployment without these routes
 * during a rollback (none of them answers 404 on purpose): what was not confirmed goes again.
 */
type Failure = 'paused' | 'passing' | 'final';

const FINAL_CODES = new Set([
  'invalid-argument',
  'permission-denied',
  'unauthenticated',
  'failed-precondition',
  'already-exists',
  'out-of-range',
  'unimplemented',
  'data-loss',
]);

function failureOf(reason: unknown): Failure {
  if (isCloudPaused(reason)) return 'paused';
  // Only a cloud answer, or the lack of one, can pass; anything else is this code's mistake.
  if (!(reason instanceof CloudApiError)) return 'final';
  return FINAL_CODES.has(reason.code) ? 'final' : 'passing';
}

const refusedForGood = (reason: unknown) => failureOf(reason) === 'final';
/** A request this page called off itself, leaving or switching accounts: nothing to report. */
const calledOff = (reason: unknown) => reason instanceof CloudApiError && reason.code === 'cancelled';
const reasonOf = (reason: unknown) => (reason instanceof CloudApiError ? reason.reason : undefined);
const notConfigured = (reason: unknown) => reasonOf(reason) === 'not-configured';

/** A stored 難題標記 list this version cannot read: the load stops and nothing overwrites it. */
class InvalidDifficultList extends Error {}

/**
 * The wait after `failures` passing failures in a row: 1 minute doubling to 30, or 5 minutes
 * doubling over a budget, or until the time the server gave.
 */
function retryDelay(reason: unknown, failures: number) {
  // listenRetryDelay waits for a reload after a 404; here it is a deployment without the route.
  const passing = firestoreErrorCode(reason) === 'not-found' ? { code: 'unavailable' } : reason;
  return defaultPollBackoff(passing, failures) ?? POLL_BACKOFF.max;
}

/** When a spent budget comes back: the time the server gave, else in 5 minutes. */
function pausedUntilOf(reason: unknown, now = Date.now()) {
  const retryAt = reason instanceof CloudApiError ? reason.retryAt : undefined;
  return retryAt !== undefined && retryAt > now ? retryAt : now + POLL_BACKOFF.quota;
}

/** One kind of request's next automatic try after a failure. */
interface RetryTimer {
  failures: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Waiting out a passing failure, or due while the tab was hidden: going online or the tab coming back may try sooner. */
  waiting: boolean;
  /** Waiting for a spent budget: only its time ends the wait. */
  paused: boolean;
  /** When the last try failed (epoch ms). */
  failedAt: number;
  /** Until when a throttle holds every try (epoch ms), 0 for no throttle. */
  holdUntil: number;
}

const idleRetry = (): RetryTimer => ({
  failures: 0,
  timer: undefined,
  waiting: false,
  paused: false,
  failedAt: 0,
  holdUntil: 0,
});

/** The time a refusal for too many requests names, while it is still to come; else 0. */
function throttledUntil(reason: unknown, now: number) {
  const retryAt = reason instanceof CloudApiError ? reason.retryAt : undefined;
  return firestoreErrorCode(reason) === 'resource-exhausted' && retryAt !== undefined && retryAt > now ? retryAt : 0;
}

/**
 * Tries again once the backoff ends. With `whileVisible`, a timer that ends while the tab is
 * hidden only leaves the try due for the tab coming back: hidden tabs read nothing.
 */
function retryLater(retry: RetryTimer, reason: unknown, again: () => void, whileVisible = false) {
  const now = Date.now();
  retry.failures += 1;
  clearTimeout(retry.timer);
  retry.paused = isCloudPaused(reason);
  retry.waiting = !retry.paused;
  retry.failedAt = now;
  retry.holdUntil = throttledUntil(reason, now);
  retry.timer = setTimeout(() => {
    retry.timer = undefined;
    retry.paused = false;
    retry.holdUntil = 0;
    retry.waiting = whileVisible && document.visibilityState !== 'visible';
    if (!retry.waiting) again();
  }, retryDelay(reason, retry.failures));
}

/** A spent budget or a throttle: only its time ends the wait, online or not. */
function retryHeld(retry: RetryTimer, now = Date.now()) {
  return retry.paused || now < retry.holdUntil;
}

/**
 * The tab came back: a try that waits out a passing failure goes now, but not within the
 * marker's own gap after the last one failed (phones switch apps often), nor while held.
 */
function retryNow(retry: RetryTimer, again: () => void) {
  const now = Date.now();
  if (!retry.waiting || retryHeld(retry, now) || now - retry.failedAt < SYNC_MARKER_MIN_GAP_MS) return;
  clearTimeout(retry.timer);
  retry.timer = undefined;
  retry.waiting = false;
  again();
}

function stopRetry(retry: RetryTimer) {
  clearTimeout(retry.timer);
  Object.assign(retry, idleRetry());
}

/** Each pause ends when a call of its own kind goes through, or at its time. */
interface Pauses {
  reads: number | null;
  writes: number | null;
}

const NO_PAUSE: Pauses = { reads: null, writes: null };
/** Tabs come back up to a minute apart once a budget does, not all in the same second. */
const PAUSE_SPREAD_MS = 60_000;

const latest = (left: number | null, right: number | null) =>
  left === null ? right : right === null ? left : Math.max(left, right);

/**
 * Sends one write while `inFlight` holds its keys, so a re-render meanwhile does not send it
 * again. On success `confirm` runs first, so the record never looks unsent in between; after
 * an account change it confirms nothing. A failure no retry can fix moves the keys to
 * `rejected` for the session; any other leaves them to send again. A synchronous throw
 * settles like a failed write.
 */
function guardedWrite<T>(
  keys: readonly string[],
  guards: WriteGuards,
  write: () => Promise<T>,
  confirm: (result: T) => void,
) {
  keys.forEach((key) => guards.inFlight.add(key));
  return new Promise<T>((resolve) => resolve(write())).then(
    (result) => {
      if (!guards.retired) confirm(result);
      keys.forEach((key) => guards.inFlight.delete(key));
      return result;
    },
    (reason: unknown) => {
      const forGood = refusedForGood(reason);
      keys.forEach((key) => {
        guards.inFlight.delete(key);
        if (forGood) guards.rejected.add(key);
      });
      throw reason;
    },
  );
}

/**
 * Sends `batches` one after another while `guards` hold every key in them, so a render
 * meanwhile sends none again. Each answer is settled (confirmed, adopted, refused) before its
 * keys are released. The first failure stops the rest, which stay to send again, and is
 * rethrown; one no retry can fix marks its batch refused for the session. After an account
 * change nothing more is sent or settled.
 */
async function sendInBatches<T, R>(
  batches: readonly T[][],
  keyOf: (item: T) => string,
  guards: WriteGuards,
  send: (batch: T[]) => Promise<R>,
  settle: (batch: T[], answer: R) => void,
) {
  const held = new Set(batches.flat().map(keyOf));
  held.forEach((key) => guards.inFlight.add(key));
  const release = (keys: Iterable<string>, refused = false) => {
    for (const key of [...keys]) {
      guards.inFlight.delete(key);
      held.delete(key);
      if (refused) guards.rejected.add(key);
    }
  };
  try {
    for (const batch of batches) {
      if (guards.retired) return;
      const keys = batch.map(keyOf);
      let answer: R;
      try {
        answer = await send(batch);
      } catch (reason) {
        release(keys, refusedForGood(reason));
        throw reason;
      }
      if (!guards.retired) settle(batch, answer);
      release(keys);
    }
  } finally {
    release(held);
  }
}

/**
 * Deletes these attempts and adds them to the deletion log in one transaction on the server,
 * guarded by their ids. A failure that passes leaves them to send again.
 */
function guardedDeletion(
  attemptIds: readonly string[],
  guards: WriteGuards,
  signal: AbortSignal,
  confirm: (attemptIds: readonly string[]) => void,
) {
  return guardedWrite(attemptIds, guards, () => deleteAttempts(attemptIds, signal), () => confirm(attemptIds));
}

const DELETIONS_PER_REQUEST = SYNC_RECORD_LIMITS.deletionsPerRequest;
/** Background reads that fail this many times in a row put their error on screen. */
const READ_FAILURES_SHOWN = 3;
/** The marker says when to read; this timer only gives a read stuck in a backoff a beat. */
const CHANGES_IDLE_MS = 30 * 60_000;

/** The kinds of this area, in the order a poll reads them: deletions first, so nothing deleted is merged. */
const RECORD_KINDS = ['deletions', 'attempts', 'notes', 'difficult'] as const;
type RecordKind = (typeof RECORD_KINDS)[number];

function isRecordKind(kind: SyncKind): kind is RecordKind {
  return (RECORD_KINDS as readonly string[]).includes(kind);
}

const READ_MESSAGES: Record<RecordKind, string> = {
  deletions: MESSAGES.readAttempts,
  attempts: MESSAGES.readAttempts,
  notes: MESSAGES.readNotes,
  difficult: MESSAGES.readDifficult,
};

function chunks<T>(items: readonly T[], size: number) {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size));
  }
  return result;
}

/** Changes as JSON of their sorted entries, to tell one set of 難題標記 changes from another. */
function changesSignature(items: Readonly<Record<string, boolean>>) {
  return JSON.stringify(Object.entries(items).sort(([a], [b]) => a.localeCompare(b)));
}

/** Attempts the server has confirmed deleted, as this browser's checkpoint lists them now. */
function deletedOnServer(uid: string) {
  return new Set(loadCloudSyncCheckpoint(uid)?.deletedAttemptIds);
}

/**
 * Removes from this device the records of `deleted` it still holds: a tab that never heard of
 * a deletion may have saved the record back into this browser.
 */
function dropDeletedOnServer(deleted: ReadonlySet<string>, held: readonly QuizAttempt[], dispatch: Dispatch<AppAction>) {
  held.forEach((attempt) => {
    if (deleted.has(attempt.id)) dispatch({ type: 'remove-synced-attempt', attemptId: attempt.id });
  });
}

/** One version of one note; each edit makes a new one. */
function noteVersion(questionId: string, updatedAt: string) {
  return `${questionId} ${updatedAt}`;
}

export function parseCloudNote(data: Readonly<Record<string, unknown>>): SyncedNote | null {
  return typeof data.questionId === 'string' &&
    typeof data.content === 'string' &&
    typeof data.updatedAt === 'string'
    ? {
        questionId: data.questionId,
        content: data.content,
        updatedAt: data.updatedAt,
      }
    : null;
}

/** A read with each record decoded once. */
interface DecodedRead<T> {
  records: { id: string; syncedAt: number | null; value: T | null }[];
  /**
   * For a read of the whole collection, page by page: when its first page was read. A record
   * written meanwhile may be missing from it, and is newer than that.
   */
  readTime: number | null;
}

function decodeRead<T>(read: SyncRead, parse: (data: Record<string, unknown>) => T | null, whole = false): DecodedRead<T> {
  return {
    records: read.docs.map((doc) => ({ id: doc.id, syncedAt: doc.syncedAt, value: parse(doc.data) })),
    readTime: whole ? read.readTime : null,
  };
}

function readValues<T>(read: DecodedRead<T>) {
  return read.records.flatMap((record) => (record.value ? [record.value] : []));
}

/**
 * Where the next read starts: the latest server syncedAt in a read, but for a whole read no
 * later than its first page, so a record written while it ran is read next time.
 */
function latestSyncedAt(read: DecodedRead<unknown>) {
  const newest = read.records.reduce((latestAt, record) => Math.max(latestAt, record.syncedAt ?? 0), 0);
  return read.readTime === null ? newest : Math.min(newest, Math.floor(read.readTime));
}

/**
 * What a read the server answered confirms, for the checkpoint. Records this app cannot read
 * are listed apart: the server's count includes them too. Copies of `deleted` records, sent
 * back by a device that missed the deletion, confirm nothing.
 */
function serverAttempts(read: DecodedRead<QuizAttempt>, deleted: ReadonlySet<string>) {
  const attemptIds: string[] = [];
  const otherAttemptIds: string[] = [];
  read.records.forEach((record) => {
    if (deleted.has(record.id)) return;
    if (record.value) attemptIds.push(record.value.id);
    else otherAttemptIds.push(record.id);
  });
  return { attemptIds, otherAttemptIds, attemptsAfter: latestSyncedAt(read) };
}

function serverNotes(read: DecodedRead<SyncedNote>) {
  return {
    noteVersions: Object.fromEntries(read.records.flatMap((record) =>
      record.value ? [[record.value.questionId, record.value.updatedAt] as const] : [],
    )),
    notesAfter: latestSyncedAt(read),
  };
}

/** Notes the server holds in an older version than this device: another device's late write. */
function olderOnServer(versions: Readonly<Record<string, string>>, noteUpdatedAt: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(versions).filter(([questionId, updatedAt]) => (noteUpdatedAt[questionId] ?? '') > updatedAt),
  );
}

export function CloudSyncProvider({ children }: { children: ReactNode }) {
  const { state, dispatch, hydrated } = useAppState();
  const [user, setUser] = useState<User | null>(null);
  const [status, setStatus] = useState<CloudSyncStatus>(() =>
    firebaseConfigurationAvailable() ? 'signed-out' : 'disabled',
  );
  const [error, setErrorText] = useState('');
  // The message on screen, so a read that works again clears only the error reads put there.
  const shownError = useRef('');
  const [progressSync, setProgressSync] = useState<ProgressSyncState>({ status: 'idle', error: '' });
  const [paused, setPaused] = useState<Pauses>(NO_PAUSE);
  const [readyUserId, setReadyUserId] = useState<string | null>(null);
  const [cloudRetryEpoch, setCloudRetryEpoch] = useState(0);
  const authenticatedUserId = useRef<string | null>(null);
  const syncedAttemptIds = useRef(new Set<string>());
  const syncedNoteVersions = useRef(new Map<string, string>());
  // Deleted on the server, as the log, this browser or an upload's answer said: never merged
  // or sent again.
  const deletedIds = useRef(new Set<string>());
  // Replaced at each sign-in, so a write still settling for the last account changes nothing.
  const attemptWrites = useRef(writeGuards());
  const noteWrites = useRef(writeGuards());
  const deletionWrites = useRef(writeGuards());
  // Aborted when the account changes, so nothing on its way lands after it.
  const session = useRef(new AbortController());
  // Bumped when the connection returns, the tab comes back or a timer fires, to send again
  // what failed on its way; the timer waits longer after each failure in a row.
  const [deletionRetryEpoch, setDeletionRetryEpoch] = useState(0);
  const [attemptRetryEpoch, setAttemptRetryEpoch] = useState(0);
  // Bumped too when the server holds an older note than this device, to offer ours again.
  const [noteResendEpoch, setNoteResendEpoch] = useState(0);
  const loadRetry = useRef(idleRetry());
  const deletionRetry = useRef(idleRetry());
  const attemptRetry = useRef(idleRetry());
  const noteRetry = useRef(idleRetry());
  const difficultRetry = useRef(idleRetry());
  const difficultSyncInFlight = useRef(new Set<string>());
  // Counted as each starts: a read one of them may have overtaken is not taken over its answer.
  const difficultWritesStarted = useRef(0);
  const retryDifficultAfterFlight = useRef(new Set<string>());
  // Changes the server refused for good: sent again only once the marks change, or online.
  const refusedDifficultChanges = useRef<string | null>(null);
  const [difficultSyncEpoch, setDifficultSyncEpoch] = useState(0);
  const latestDifficultChanges = useRef(state.difficultPendingChanges);
  const localAttempts = useRef(state.attempts);
  const localDeletedAttemptIds = useRef(state.deletedAttemptIds);
  const localNotes = useRef({
    notes: state.notes,
    noteUpdatedAt: state.noteUpdatedAt,
  });
  const writesPaused = paused.writes !== null;
  // For writes sent outside an effect of their own: a pause holds every write.
  const writesPausedNow = useRef(writesPaused);

  const showError = useCallback((message: string) => {
    shownError.current = message;
    setErrorText(message);
  }, []);

  // A spent budget pauses that kind of call until its time, or until one goes through.
  const pause = useCallback((kind: keyof Pauses, reason: unknown) => {
    const until = pausedUntilOf(reason);
    setPaused((current) => {
      const previous = current[kind];
      return previous !== null && previous >= until ? current : { ...current, [kind]: until };
    });
  }, []);

  const resume = useCallback((kind: keyof Pauses) => {
    setPaused((current) => (current[kind] === null ? current : { ...current, [kind]: null }));
  }, []);

  /** After an upload failed: wait out a pause, try again later, or say it was refused. */
  const uploadFailed = useCallback((reason: unknown, retry: RetryTimer, again: () => void, later: string, refused: string) => {
    if (calledOff(reason)) return;
    const failure = failureOf(reason);
    if (failure === 'paused') {
      // The card says 同步暫停 meanwhile; the pause's end runs the upload again, which says
      // 同步中 if anything is left to send.
      pause('writes', reason);
      setStatus((value) => (value === 'syncing' ? 'synced' : value));
      return;
    }
    showError(failure === 'passing' ? later : notConfigured(reason) ? MESSAGES.notConfigured : refused);
    setStatus('error');
    if (failure === 'passing') retryLater(retry, reason, again);
  }, [pause, showError]);

  useEffect(() => {
    latestDifficultChanges.current = state.difficultPendingChanges;
  }, [state.difficultPendingChanges]);

  useEffect(() => {
    writesPausedNow.current = writesPaused;
  }, [writesPaused]);

  useEffect(() => {
    localAttempts.current = state.attempts;
    localDeletedAttemptIds.current = state.deletedAttemptIds;
  }, [state.attempts, state.deletedAttemptIds]);

  useEffect(() => {
    localNotes.current = {
      notes: state.notes,
      noteUpdatedAt: state.noteUpdatedAt,
    };
  }, [state.noteUpdatedAt, state.notes]);

  useEffect(() => {
    // Mounted again (React's development double run): calls start from a live signal.
    if (session.current.signal.aborted) session.current = new AbortController();
    const retries = [loadRetry, deletionRetry, attemptRetry, noteRetry, difficultRetry];
    const ending = session;
    return () => {
      ending.current.abort();
      retries.forEach((retry) => stopRetry(retry.current));
    };
  }, []);

  useEffect(() => {
    const firebase = getFirebaseServices();
    if (!firebase) return;
    let active = true;
    // Back from Google: Firebase reads the result before it reports the user.
    if (signInPending()) void Promise.resolve().then(() => active && setStatus('syncing'));
    const stopListening = onAuthStateChanged(firebase.auth, (nextUser) => {
      setSignInPending(false);
      authenticatedUserId.current = nextUser?.uid ?? null;
      setUser(nextUser);
      setReadyUserId(null);
      syncedAttemptIds.current.clear();
      syncedNoteVersions.current.clear();
      deletedIds.current = new Set();
      [attemptWrites, noteWrites, deletionWrites].forEach((writes) => {
        writes.current.retired = true;
        writes.current = writeGuards();
      });
      session.current.abort();
      session.current = new AbortController();
      [loadRetry, deletionRetry, attemptRetry, noteRetry, difficultRetry].forEach((retry) => stopRetry(retry.current));
      refusedDifficultChanges.current = null;
      setPaused(NO_PAUSE);
      showError('');
      setStatus(nextUser ? 'syncing' : 'signed-out');
    });
    // Why a trip to Google came back without a user; the listener above has already run.
    getRedirectResult(firebase.auth).catch((reason) => {
      if (active && !authenticatedUserId.current) showError(getFirebaseSignInErrorMessage(reason));
    });
    return () => {
      active = false;
      stopListening();
    };
  }, [showError]);

  useEffect(() => {
    // Leaving Google with Back or ✕ can bring this page back exactly as it was left, on 登入中.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted || authenticatedUserId.current) return;
      setSignInPending(false);
      setStatus((current) => (current === 'syncing' ? 'signed-out' : current));
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  useEffect(() => {
    const firebase = getFirebaseServices();
    if (!firebase || !user || !hydrated) return;

    const uid = user.uid;
    let active = true;
    // Nothing that comes back after the account changed, or after this load gave way to the
    // next one, changes anything.
    const current = () => active && authenticatedUserId.current === uid;
    const controller = new AbortController();
    const { signal } = controller;
    const sessionSignal = session.current.signal;
    const deleted = deletedIds.current;
    // What the server's deletion log lists, as far as this page knows.
    const logged = new Set<string>();
    // Kinds the marker reported changed: read once the load is done, kept while a read fails.
    const dirty = new Set<RecordKind>();
    let changes: VisiblePoller | null = null;
    let failedKind: RecordKind = 'attempts';
    let markerFailures = 0;
    // The error a background read put on screen, which the next read that works takes back.
    let readError: string | null = null;
    // Where the next read of each collection starts: the newest syncedAt this page has read.
    const watermarks = { attempts: 0, notes: 0 };

    const readFailed = (reason: unknown, message: string) => {
      readError = notConfigured(reason) ? MESSAGES.notConfigured : message;
      showError(readError);
      setStatus('error');
    };
    const readWorked = () => {
      // A read went through: a pause of reads is over, and so is an error only reads showed.
      resume('reads');
      if (readError !== null && shownError.current === readError) {
        setStatus((value) => (value === 'error' ? 'synced' : value));
      }
      readError = null;
    };

    // One poll of the account's change marker for every page's personal data; this page reads
    // a kind again only when its marker moved.
    const subscription = subscribeSyncMarker(uid, {
      onChange(kinds) {
        kinds.forEach((kind) => {
          if (isRecordKind(kind)) dirty.add(kind);
        });
        markerFailures = 0;
        if (dirty.size) changes?.now();
      },
      onSuccess() {
        if (!current()) return;
        markerFailures = 0;
        readWorked();
      },
      onError(reason) {
        if (!current()) return;
        if (isCloudPaused(reason)) {
          pause('reads', reason);
          return;
        }
        // A phone that loses its connection now and then shows nothing until it stays lost.
        markerFailures += 1;
        if (failureOf(reason) === 'final' || markerFailures >= READ_FAILURES_SHOWN) {
          readFailed(reason, MESSAGES.load);
        }
      },
    });

    // Copies still to delete again: held by a spent write budget, or failed on their way. The
    // read that found them has moved past them, so the next read the marker asks for sends them.
    const againLater = new Set<string>();
    // Sent back after their deletion by a device that missed it: deleted again, and logged, so
    // the device that sent it back drops it at its next load instead of sending it once more.
    const deleteAgain = (attemptIds: Iterable<string> = []) => {
      const guards = deletionWrites.current;
      const free = (attemptId: string) => !guards.inFlight.has(attemptId) && !guards.rejected.has(attemptId);
      // One on its way already is another request's to settle.
      for (const attemptId of attemptIds) if (free(attemptId)) againLater.add(attemptId);
      if (writesPausedNow.current) return;
      const again = [...againLater].filter(free);
      if (!again.length) return;
      // One request after another: each changes the log. A later read may have sent some
      // meanwhile.
      void (async () => {
        for (let start = 0; start < again.length && current(); start += DELETIONS_PER_REQUEST) {
          const chunk = again.slice(start, start + DELETIONS_PER_REQUEST).filter(free);
          if (!chunk.length) continue;
          try {
            await guardedDeletion(chunk, guards, sessionSignal, (attemptIds) => {
              attemptIds.forEach((attemptId) => {
                againLater.delete(attemptId);
                logged.add(attemptId);
                deleted.add(attemptId);
              });
              saveCloudSyncCheckpoint(uid, { deletedAttemptIds: attemptIds });
              resume('writes');
            });
          } catch (reason) {
            if (!current()) return;
            const failure = failureOf(reason);
            // Refused for good: guardedWrite keeps them from going again this session.
            if (failure === 'final') chunk.forEach((attemptId) => againLater.delete(attemptId));
            else if (failure === 'paused') pause('writes', reason);
            // The rest wait with these.
            return;
          }
        }
      })();
    };
    const sentBack = new Set<string>();
    // Decodes a read of the attempts once and merges what it holds into this device, but for
    // copies of deleted records, which are only kept aside to delete again.
    const mergeRead = (answer: SyncRead, whole = false) => {
      const read = decodeRead(answer, cloudAttempt, whole);
      read.records.forEach((record) => {
        if (deleted.has(record.id)) sentBack.add(record.id);
      });
      const remoteAttempts = readValues(read).filter((attempt) => !deleted.has(attempt.id));
      remoteAttempts.forEach((attempt) =>
        syncedAttemptIds.current.add(attempt.id),
      );
      dispatch({ type: 'merge-attempts', attempts: remoteAttempts });
      return read;
    };

    // What each kind's marker moving makes this page read, after the load.
    const readers: Record<RecordKind, (runSignal: AbortSignal) => Promise<void>> = {
      // Deletions made on another device, older attempts included, which a read of what was
      // synced since never shows: each id new to this page leaves it and joins the checkpoint.
      async deletions(runSignal) {
        const log = await readDeletionLog(runSignal);
        if (!current()) return;
        const fresh = log.attemptIds.filter((attemptId) => !logged.has(attemptId));
        if (!fresh.length) return;
        // Nothing to delete again here: the deletion took the server's copy with it. A copy
        // written back after it moves the attempts marker again, and attempts are read after
        // the log, so that read finds the copy among what was synced since.
        fresh.forEach((attemptId) => {
          logged.add(attemptId);
          deleted.add(attemptId);
          syncedAttemptIds.current.delete(attemptId);
        });
        saveCloudSyncCheckpoint(uid, { deletedAttemptIds: fresh });
        dropDeletedOnServer(new Set(fresh), localAttempts.current, dispatch);
      },
      async attempts(runSignal) {
        const answer = await pullAttempts({ mode: 'since', after: watermarks.attempts }, runSignal);
        if (!current()) return;
        // Another tab may have confirmed a deletion since.
        const deletedNow = new Set([...deleted, ...deletedOnServer(uid)]);
        const { incoming, sentBack: sentBackNow } = readAttemptChanges(
          answer.docs.map((doc) => ({ type: 'added' as const, id: doc.id, data: doc.data, pending: false })),
          syncedAttemptIds.current,
          deletedNow,
        );
        if (incoming.length) dispatch({ type: 'merge-attempts', attempts: incoming });
        deleteAgain(sentBackNow);
        const seen = serverAttempts(decodeRead(answer, cloudAttempt), deletedNow);
        saveCloudSyncCheckpoint(uid, seen);
        watermarks.attempts = Math.max(watermarks.attempts, seen.attemptsAfter);
      },
      async notes(runSignal) {
        const answer = await pullNotes({ mode: 'since', after: watermarks.notes }, runSignal);
        if (!current()) return;
        const read = decodeRead(answer, parseCloudNote);
        const incoming = readValues(read);
        incoming.forEach((note) => syncedNoteVersions.current.set(note.questionId, note.updatedAt));
        if (incoming.length) dispatch({ type: 'merge-notes', notes: incoming });
        // Another device's late write took the server back to an older version: send ours
        // again. The upload effect skips a version on its way or refused.
        if (incoming.some((note) => (localNotes.current.noteUpdatedAt[note.questionId] ?? '') > note.updatedAt)) {
          setNoteResendEpoch((value) => value + 1);
        }
        const seen = serverNotes(read);
        saveCloudSyncCheckpoint(uid, {
          ...seen,
          replaceNoteVersions: olderOnServer(seen.noteVersions, localNotes.current.noteUpdatedAt),
        });
        watermarks.notes = Math.max(watermarks.notes, seen.notesAfter);
      },
      async difficult(runSignal) {
        const writesBefore = difficultWritesStarted.current;
        const writing = difficultSyncInFlight.current.has(uid);
        const difficult = await readDifficult(runSignal);
        if (!current()) return;
        // This page's own write may have landed after this read; its answer, newer than this
        // one, set the list, which an older one must not undo. Read again at the next poll.
        if (writing || difficultSyncInFlight.current.has(uid) || difficultWritesStarted.current !== writesBefore) {
          dirty.add('difficult');
          return;
        }
        if (!difficult.exists) return;
        if (!difficult.valid || !difficult.questionIds) {
          showError(MESSAGES.difficultInvalid);
          setStatus('error');
          return;
        }
        dispatch({ type: 'merge-cloud-difficult', questionIds: difficult.questionIds, authoritative: true });
      },
    };

    const readChanges = async (runSignal: AbortSignal) => {
      // Copies left to delete again go first, unless writes are paused.
      deleteAgain();
      let read = false;
      for (const kind of RECORD_KINDS) {
        if (!dirty.has(kind)) continue;
        dirty.delete(kind);
        failedKind = kind;
        try {
          await readers[kind](runSignal);
        } catch (reason) {
          // Read again at the next try, with whatever else came due.
          dirty.add(kind);
          throw reason;
        }
        if (!current()) return;
        read = true;
      }
      if (read) readWorked();
    };
    const changesFailed = (reason: unknown, failures: number) => {
      if (!current()) return null;
      const failure = failureOf(reason);
      if (failure === 'paused') pause('reads', reason);
      else if (failure === 'final' || failures >= READ_FAILURES_SHOWN) readFailed(reason, READ_MESSAGES[failedKind]);
      // Problems no timer fixes wait for going online or the tab coming back.
      return failure === 'final' ? null : retryDelay(reason, failures);
    };

    void (async () => {
      try {
        // Changes after the marker's first read reach this page through a later poll; the
        // ones before it are in the reads below.
        await subscription.baseline;
        if (!current()) return;
        // The deletion log first, so nothing deleted on any device is merged or sent again.
        // Without the server's answer this load goes by what the checkpoint already knows,
        // and an upload's answer still names what the log lists.
        try {
          const log = await readDeletionLog(signal);
          log.attemptIds.forEach((attemptId) => logged.add(attemptId));
        } catch {
          // A later poll reads it once it can.
        }
        if (!current()) return;
        // What this browser already holds is not read again, but only while its data still
        // covers the checkpoint; otherwise both collections are read in full.
        const stored = loadCloudSyncCheckpoint(uid);
        // Deleted on the server, as the log or this browser knows. A tab that never heard of
        // it may have saved it back. Later reads add to it.
        [...logged, ...(stored?.deletedAttemptIds ?? [])].forEach((attemptId) => deleted.add(attemptId));
        if (logged.size) saveCloudSyncCheckpoint(uid, { deletedAttemptIds: [...logged] });
        dropDeletedOnServer(deleted, localAttempts.current, dispatch);
        // Deleted since this browser confirmed them: neither on the server nor counted there.
        const known = stored && {
          ...stored,
          attemptIds: stored.attemptIds.filter((attemptId) => !deleted.has(attemptId)),
          otherAttemptIds: stored.otherAttemptIds.filter((attemptId) => !deleted.has(attemptId)),
        };
        const checkpoint = known && cloudSyncCheckpointIsValid(known, {
          attempts: localAttempts.current,
          deletedAttemptIds: localDeletedAttemptIds.current,
          noteUpdatedAt: localNotes.current.noteUpdatedAt,
        }) ? known : null;
        checkpoint?.attemptIds.forEach((attemptId) => syncedAttemptIds.current.add(attemptId));
        Object.entries(checkpoint?.noteVersions ?? {}).forEach(([questionId, updatedAt]) =>
          syncedNoteVersions.current.set(questionId, updatedAt),
        );

        // Every page of it, or a failure: a read that broke off part-way removes nothing.
        const answer = await pullAttempts(checkpoint ? { mode: 'since', after: checkpoint.attemptsAfter } : { mode: 'all' }, signal);
        if (!current()) return;
        const read = mergeRead(answer, !checkpoint);
        let attemptsSeen = serverAttempts(read, deleted);
        // Missing from the server without having been deleted: they only leave the checkpoint.
        const unlisted = new Set<string>();
        // The whole collection: read at once without a checkpoint, or when the count differs.
        let full = checkpoint ? null : read;
        if (checkpoint) {
          // A since-read cannot see records deleted on another device; one count can.
          let count: number | null = null;
          try {
            count = await countAttempts(signal);
          } catch {
            // Without it this load removes nothing; the next one counts again.
          }
          if (!current()) return;
          const readIds = new Set(read.records.map((record) => record.id));
          // Deleted records the checkpoint listed are not expected; a copy sent back that
          // this read found is on the server, and counted there.
          const expected = new Set([...checkpoint.attemptIds, ...checkpoint.otherAttemptIds, ...readIds]).size;
          if (count !== null && count !== expected) {
            const whole = await pullAttempts({ mode: 'all' }, signal);
            if (!current()) return;
            full = mergeRead(whole, true);
          } else if (count !== null && otherAttemptsDue(checkpoint, Date.now())) {
            // The since-read skips the records this app could not read: those alone are read
            // again, as this version may read them, or a page older than them listed them.
            const ids = checkpoint.otherAttemptIds.filter((attemptId) => !readIds.has(attemptId));
            try {
              const answers = await Promise.all(
                chunks(ids, SYNC_RECORD_LIMITS.idsPerPull).map((part) => pullAttempts({ mode: 'ids', ids: part }, signal)),
              );
              if (!current()) return;
              const reads = answers.map((item) => mergeRead(item));
              const found = new Set(reads.flatMap((item) => item.records.map((record) => record.id)));
              saveCloudSyncCheckpoint(uid, {
                attemptIds: reads.flatMap((item) => serverAttempts(item, deleted).attemptIds),
                // Gone since the count: they only leave the list.
                removedAttemptIds: ids.filter((attemptId) => !found.has(attemptId)),
                otherCheckedAt: Date.now(),
              });
            } catch {
              // Without them the list is read again at the next load.
            }
          }
        }
        if (full && stored) {
          const onServer = new Set(full.records.map((record) => record.id));
          // Only records the server once confirmed: one never uploaded stays. A checkpoint
          // this browser's data no longer covers lists such records too. The deleted ones
          // left this device above; the lost ones stay and are sent again.
          const { lost } = attemptsGoneFromServer(stored.attemptIds, onServer, deleted);
          lost.forEach((attemptId) => {
            syncedAttemptIds.current.delete(attemptId);
            unlisted.add(attemptId);
          });
          if (checkpoint) {
            // The read replaces the list of records this app cannot read.
            checkpoint.otherAttemptIds.forEach((attemptId) => {
              if (!onServer.has(attemptId)) unlisted.add(attemptId);
            });
            const fullSeen = serverAttempts(full, deleted);
            attemptsSeen = {
              ...fullSeen,
              attemptsAfter: Math.max(fullSeen.attemptsAfter, attemptsSeen.attemptsAfter),
            };
          }
        }
        if (checkpoint) {
          saveCloudSyncCheckpoint(uid, {
            ...attemptsSeen,
            removedAttemptIds: [...unlisted],
            // A full read has read every record this app cannot read.
            otherCheckedAt: full ? Date.now() : undefined,
          });
        }
        deleteAgain(sentBack);

        const noteAnswer = await pullNotes(checkpoint ? { mode: 'since', after: checkpoint.notesAfter } : { mode: 'all' }, signal);
        if (!current()) return;
        const noteRead = decodeRead(noteAnswer, parseCloudNote, !checkpoint);
        const remoteNotes = readValues(noteRead);
        remoteNotes.forEach((note) =>
          syncedNoteVersions.current.set(note.questionId, note.updatedAt),
        );
        dispatch({ type: 'merge-notes', notes: remoteNotes });
        const notesSeen = serverNotes(noteRead);
        if (!checkpoint) {
          // Read in full: what the server holds now starts the checkpoint over, keeping the
          // deletions.
          saveCloudSyncCheckpoint(uid, {
            ...attemptsSeen,
            ...notesSeen,
            otherCheckedAt: Date.now(),
          }, true);
        } else {
          saveCloudSyncCheckpoint(uid, {
            ...notesSeen,
            replaceNoteVersions: olderOnServer(notesSeen.noteVersions, localNotes.current.noteUpdatedAt),
          });
        }

        const difficult = await readDifficult(signal);
        if (!current()) return;
        if (!difficult.valid || !difficult.questionIds) throw new InvalidDifficultList();
        dispatch({
          type: 'merge-cloud-difficult',
          questionIds: difficult.questionIds,
          authoritative: true,
        });

        const remoteNoteIds = new Set([
          ...remoteNotes.map((note) => note.questionId),
          // On the server although not read again.
          ...Object.keys(checkpoint?.noteVersions ?? {}),
        ]);
        const legacyLocalNotes = Object.keys(localNotes.current.notes)
          .filter(
            (questionId) =>
              !localNotes.current.noteUpdatedAt[questionId] &&
              !remoteNoteIds.has(questionId),
          )
          .map((questionId) => ({
            questionId,
            content: localNotes.current.notes[questionId],
            updatedAt: new Date().toISOString(),
          }));
        // Notes saved before versions existed get one here and go up with the other notes.
        if (legacyLocalNotes.length) dispatch({ type: 'merge-notes', notes: legacyLocalNotes });

        // Reads from here on start where this load's reads ended.
        watermarks.attempts = Math.max(checkpoint?.attemptsAfter ?? 0, attemptsSeen.attemptsAfter);
        watermarks.notes = Math.max(checkpoint?.notesAfter ?? 0, notesSeen.notesAfter);
        stopRetry(loadRetry.current);
        resume('reads');
        // The upload effects send what this device holds that the server does not.
        setReadyUserId(uid);
        setStatus('synced');
        changes = createVisiblePoller({
          intervalMs: CHANGES_IDLE_MS,
          minGapMs: SYNC_MARKER_MIN_GAP_MS,
          immediate: false,
          lastRunAt: Date.now(),
          run: readChanges,
          onError: changesFailed,
        });
        changes.start();
        // Reported while this load ran.
        if (dirty.size) changes.now();
      } catch (reason) {
        if (!current()) return;
        const failure = reason instanceof InvalidDifficultList ? 'final' : failureOf(reason);
        if (failure === 'paused') {
          pause('reads', reason);
        } else {
          showError(reason instanceof InvalidDifficultList ? MESSAGES.difficultInvalid : notConfigured(reason) ? MESSAGES.notConfigured : MESSAGES.load);
          setStatus('error');
        }
        // Going online tries again too; a problem no retry fixes waits for that, or a reload.
        // A hidden tab tries only once it comes back.
        if (failure !== 'final') retryLater(loadRetry.current, reason, () => setCloudRetryEpoch((value) => value + 1), true);
      }
    })();

    return () => {
      active = false;
      controller.abort();
      changes?.stop();
      subscription.unsubscribe();
    };
  }, [dispatch, hydrated, user, cloudRetryEpoch, pause, resume, showError]);

  useEffect(() => {
    if (!getFirebaseServices() || !user || readyUserId !== user.uid || writesPaused) return;
    const uid = user.uid;
    const guards = deletionWrites.current;
    // Each confirmed deletion changes the list: the others still on their way, or refused,
    // are not sent again. Oldest first, as the log keeps them; past one request's worth, the
    // rest go once these are confirmed.
    const deletions = state.deletedAttemptIds.filter(
      (attemptId) => !guards.inFlight.has(attemptId) && !guards.rejected.has(attemptId),
    ).reverse().slice(0, DELETIONS_PER_REQUEST);
    if (!deletions.length) return;

    setStatus('syncing');
    // All of them in one transaction, which logs them for the other devices. One that fails
    // on its way leaves them pending for the next run: going online, the tab coming back, a
    // timer, another deletion, or the next sign-in or page load.
    void guardedDeletion(deletions, guards, session.current.signal, (attemptIds) => {
      attemptIds.forEach((attemptId) => {
        syncedAttemptIds.current.delete(attemptId);
        deletedIds.current.add(attemptId);
      });
      saveCloudSyncCheckpoint(uid, { deletedAttemptIds: attemptIds });
      attemptIds.forEach((attemptId) => dispatch({ type: 'confirm-attempt-deletion', attemptId }));
    })
      .then(() => {
        if (authenticatedUserId.current !== uid) return;
        stopRetry(deletionRetry.current);
        resume('writes');
        setStatus('synced');
      })
      .catch((reason: unknown) => {
        if (authenticatedUserId.current !== uid) return;
        uploadFailed(
          reason,
          deletionRetry.current,
          () => setDeletionRetryEpoch((value) => value + 1),
          MESSAGES.deletionLater,
          MESSAGES.deletionRefused,
        );
      });
  }, [deletionRetryEpoch, dispatch, readyUserId, state.deletedAttemptIds, user, writesPaused, resume, uploadFailed]);

  useEffect(() => {
    if (!getFirebaseServices() || !user || readyUserId !== user.uid || writesPaused) return;
    const uid = user.uid;
    const guards = attemptWrites.current;
    // Not again while its write is on its way, nor after the server refused it, nor one whose
    // deletion this page or another tab knows of (its storage event drops it here).
    const uploads = pendingAttemptUploads(
      state.attempts,
      syncedAttemptIds.current,
      guards.inFlight,
      guards.rejected,
      new Set(state.deletedAttemptIds),
      new Set([...deletedIds.current, ...deletedOnServer(uid)]),
    );
    if (!uploads.length) return;
    const signal = session.current.signal;
    let refusedSome = false;

    setStatus('syncing');
    void sendInBatches(
      uploadBatches(uploads, SYNC_RECORD_LIMITS.attemptsPerPush),
      (attempt) => attempt.id,
      guards,
      (batch) => pushAttempts(batch, signal),
      (batch, results) => {
        const sent = new Set(batch.map((attempt) => attempt.id));
        const written: string[] = [];
        const dropped: string[] = [];
        results.forEach((result) => {
          if (!sent.has(result.id)) return;
          if (result.status === 'written') written.push(result.id);
          else if (result.status === 'deleted') dropped.push(result.id);
          else {
            // Stays on this device and is offered again at the next sign-in or page load.
            guards.rejected.add(result.id);
            refusedSome = true;
          }
        });
        written.forEach((attemptId) => syncedAttemptIds.current.add(attemptId));
        if (written.length) saveCloudSyncCheckpoint(uid, { attemptIds: written });
        if (dropped.length) {
          // Deleted on another device, which this page had not heard of yet: it goes here too.
          dropped.forEach((attemptId) => {
            deletedIds.current.add(attemptId);
            syncedAttemptIds.current.delete(attemptId);
          });
          saveCloudSyncCheckpoint(uid, { deletedAttemptIds: dropped });
          dropDeletedOnServer(new Set(dropped), localAttempts.current, dispatch);
        }
      },
    )
      .then(() => {
        if (authenticatedUserId.current !== uid) return;
        stopRetry(attemptRetry.current);
        resume('writes');
        if (refusedSome) {
          showError(MESSAGES.someAttempts);
          setStatus('error');
        } else {
          setStatus('synced');
        }
      })
      .catch((reason: unknown) => {
        if (authenticatedUserId.current !== uid) return;
        uploadFailed(
          reason,
          attemptRetry.current,
          () => setAttemptRetryEpoch((value) => value + 1),
          MESSAGES.attemptsLater,
          MESSAGES.attemptsRefused,
        );
      });
  }, [attemptRetryEpoch, dispatch, readyUserId, state.attempts, state.deletedAttemptIds, user, writesPaused, resume, showError, uploadFailed]);

  useEffect(() => {
    if (!getFirebaseServices() || !user || readyUserId !== user.uid || writesPaused) return;
    const uid = user.uid;
    const guards = noteWrites.current;
    // A version on its way, or refused, is not sent again; a later edit is a new version
    // and is. A cleared note goes as '' (notes are never deleted).
    const changedNotes: SyncedNote[] = Object.entries(state.noteUpdatedAt).flatMap(([questionId, updatedAt]) => {
      const version = noteVersion(questionId, updatedAt);
      return syncedNoteVersions.current.get(questionId) !== updatedAt &&
        !guards.inFlight.has(version) &&
        !guards.rejected.has(version)
        ? [{ questionId, content: state.notes[questionId] ?? '', updatedAt }]
        : [];
    });
    if (!changedNotes.length) return;
    const signal = session.current.signal;
    let refusedSome = false;

    setStatus('syncing');
    void sendInBatches(
      uploadBatches(changedNotes, SYNC_RECORD_LIMITS.notesPerPush),
      (note) => noteVersion(note.questionId, note.updatedAt),
      guards,
      (batch) => pushNotes(batch, signal),
      (batch, results) => {
        const sent = new Map(batch.map((note) => [note.questionId, note]));
        const confirmed: Record<string, string> = {};
        const adopted: SyncedNote[] = [];
        results.forEach((result) => {
          const note = sent.get(result.questionId);
          if (!note) return;
          const newer = result.status === 'kept-newer' && result.server ? parseCloudNote(result.server.data) : null;
          if (result.status === 'written') {
            confirmed[note.questionId] = note.updatedAt;
          } else if (newer && newer.questionId === note.questionId && newer.updatedAt > note.updatedAt) {
            // Another device wrote a later version: it replaces this one here too.
            confirmed[note.questionId] = newer.updatedAt;
            adopted.push(newer);
          } else {
            guards.rejected.add(noteVersion(note.questionId, note.updatedAt));
            refusedSome = true;
          }
        });
        Object.entries(confirmed).forEach(([questionId, updatedAt]) =>
          syncedNoteVersions.current.set(questionId, updatedAt),
        );
        if (Object.keys(confirmed).length) saveCloudSyncCheckpoint(uid, { noteVersions: confirmed });
        if (adopted.length) dispatch({ type: 'merge-notes', notes: adopted });
      },
    )
      .then(() => {
        if (authenticatedUserId.current !== uid) return;
        stopRetry(noteRetry.current);
        resume('writes');
        if (refusedSome) {
          showError(MESSAGES.notesRefused);
          setStatus('error');
        } else {
          setStatus('synced');
        }
      })
      .catch((reason: unknown) => {
        if (authenticatedUserId.current !== uid) return;
        uploadFailed(
          reason,
          noteRetry.current,
          () => setNoteResendEpoch((value) => value + 1),
          MESSAGES.notesLater,
          MESSAGES.notesRefused,
        );
      });
  }, [dispatch, noteResendEpoch, readyUserId, state.noteUpdatedAt, state.notes, user, writesPaused, resume, showError, uploadFailed]);

  useEffect(() => {
    if (!user) return;
    // Another tab confirmed a deletion that this tab, reading only what is new, cannot see:
    // drop the record here too, or this tab would save it back.
    const dropDeleted = (event: StorageEvent) => {
      if (event.key !== CLOUD_SYNC_CHECKPOINT_PREFIX + user.uid) return;
      dropDeletedOnServer(deletedOnServer(user.uid), localAttempts.current, dispatch);
    };
    window.addEventListener('storage', dropDeleted);
    return () => window.removeEventListener('storage', dropDeleted);
  }, [dispatch, user]);

  useEffect(() => {
    if (!user) return;
    const uid = user.uid;
    const ready = readyUserId === uid;
    const difficultAgain = () => {
      if (difficultSyncInFlight.current.has(uid)) retryDifficultAfterFlight.current.add(uid);
      else setDifficultSyncEpoch((value) => value + 1);
    };
    const online = () => {
      if (!ready) {
        // A spent budget or a throttle waits for its time, online or not.
        if (retryHeld(loadRetry.current)) return;
        if (document.visibilityState !== 'visible') {
          // Hidden tabs read nothing: the tab coming back loads.
          loadRetry.current.waiting = true;
          return;
        }
        stopRetry(loadRetry.current);
        setCloudRetryEpoch((value) => value + 1);
        return;
      }
      if (!retryHeld(difficultRetry.current)) {
        refusedDifficultChanges.current = null;
        difficultAgain();
      }
      if (!retryHeld(deletionRetry.current)) setDeletionRetryEpoch((value) => value + 1);
      if (!retryHeld(attemptRetry.current)) setAttemptRetryEpoch((value) => value + 1);
      if (!retryHeld(noteRetry.current)) setNoteResendEpoch((value) => value + 1);
    };
    // Back on the tab, what waits out a passing failure goes at once, unless it failed just
    // now; a pause or a throttle keeps waiting.
    const visible = () => {
      if (document.visibilityState !== 'visible') return;
      if (!ready) {
        retryNow(loadRetry.current, () => setCloudRetryEpoch((value) => value + 1));
        return;
      }
      retryNow(deletionRetry.current, () => setDeletionRetryEpoch((value) => value + 1));
      retryNow(attemptRetry.current, () => setAttemptRetryEpoch((value) => value + 1));
      retryNow(noteRetry.current, () => setNoteResendEpoch((value) => value + 1));
      retryNow(difficultRetry.current, difficultAgain);
    };
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [readyUserId, user]);

  useEffect(() => {
    if (!getFirebaseServices() || !user || readyUserId !== user.uid || writesPaused) return;
    const uid = user.uid;
    const pending = state.difficultPendingChanges;
    if (!Object.keys(pending).length || difficultSyncInFlight.current.has(uid)) return;
    // Refused for good: only other changes, or going online, send them again.
    if (refusedDifficultChanges.current === changesSignature(pending)) return;
    // As many as one request may carry; the rest go once these are confirmed.
    const changes = Object.fromEntries(Object.entries(pending).slice(0, MAX_DIFFICULT_CHANGES));
    difficultSyncInFlight.current.add(uid);
    difficultWritesStarted.current += 1;
    setStatus('syncing');
    void applyDifficult(changes, session.current.signal)
      .then((stored) => {
        if (authenticatedUserId.current === uid) {
          dispatch({ type: 'confirm-difficult-changes', changes });
          // The list as the server holds it now; marks made meanwhile stay on top of it.
          dispatch({ type: 'merge-cloud-difficult', questionIds: stored.questionIds, authoritative: true });
          stopRetry(difficultRetry.current);
          resume('writes');
          setStatus('synced');
        }
        difficultSyncInFlight.current.delete(uid);
        retryDifficultAfterFlight.current.delete(uid);
        // Marks made while this request ran, and changes it left for later, get their own.
        setDifficultSyncEpoch((value) => value + 1);
      })
      .catch((reason: unknown) => {
        difficultSyncInFlight.current.delete(uid);
        const retryRequested = retryDifficultAfterFlight.current.delete(uid);
        if (authenticatedUserId.current !== uid || calledOff(reason)) return;
        const failure = failureOf(reason);
        if (failure === 'paused') {
          pause('writes', reason);
          setStatus((value) => (value === 'syncing' ? 'synced' : value));
          return;
        }
        showError(
          reasonOf(reason) === 'invalid-stored-difficult'
            ? MESSAGES.difficultInvalid
            : notConfigured(reason) ? MESSAGES.notConfigured : MESSAGES.difficult,
        );
        setStatus('error');
        if (failure === 'passing') retryLater(difficultRetry.current, reason, () => setDifficultSyncEpoch((value) => value + 1));
        else refusedDifficultChanges.current = changesSignature(pending);
        // If the user changed another mark during the failed request, or the connection came
        // back meanwhile, try once more now.
        if (retryRequested || changesSignature(pending) !== changesSignature(latestDifficultChanges.current)) {
          setDifficultSyncEpoch((value) => value + 1);
        }
      });
  }, [dispatch, readyUserId, state.difficultPendingChanges, user, difficultSyncEpoch, writesPaused, pause, resume, showError]);

  useEffect(() => {
    const ends = [paused.reads, paused.writes].filter((time): time is number => time !== null);
    if (!ends.length) return;
    // Held writes try again within half an hour even before their time: the owner may have
    // lifted the pause or raised the limit; one still refused pauses again until the same time.
    // A read pause ends at its time or when the marker's own retry goes through.
    const recheck = paused.writes === null ? Infinity : Date.now() + PAUSE_RECHECK_MS;
    const due = Math.min(...ends, recheck);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A timer and Date.now() round differently, and a clock being corrected can fall behind: the
    // timer can run while the clock still reads a little before `due`. Nothing has ended then and
    // this effect would not run again, so wait again. The spread comes before the first wait only.
    const wait = (delay: number) => {
      timer = setTimeout(() => {
        const now = Date.now();
        if (now < due) {
          wait(due - now);
          return;
        }
        setPaused((current) => {
          const reads = current.reads !== null && current.reads <= now ? null : current.reads;
          const writes = current.writes !== null && (current.writes <= now || recheck <= now) ? null : current.writes;
          return reads === current.reads && writes === current.writes ? current : { reads, writes };
        });
      }, Math.min(2 ** 31 - 1, delay));
    };
    wait(Math.max(0, due - Date.now()) + Math.round(Math.random() * PAUSE_SPREAD_MS));
    return () => clearTimeout(timer);
  }, [paused]);

  const handleSignIn = useCallback(async () => {
    const firebase = getFirebaseServices();
    if (!firebase) return;
    setStatus('syncing');
    showError('');
    setSignInPending(true);
    try {
      // The whole page goes to Google and back. In an iPhone Home Screen web app a popup
      // cannot report being closed, so the button would stay on 登入中.
      await signInWithRedirect(firebase.auth, new GoogleAuthProvider());
    } catch (reason) {
      setSignInPending(false);
      setStatus('signed-out');
      showError(getFirebaseSignInErrorMessage(reason));
    }
  }, [showError]);

  const handleSignOut = useCallback(async () => {
    const firebase = getFirebaseServices();
    if (!firebase) return;
    await signOut(firebase.auth);
  }, []);

  const progressFailed = progressSync.status === 'error' || progressSync.status === 'conflict';
  const progressPaused = progressSync.status === 'paused';
  const ownPausedUntil = latest(paused.reads, paused.writes);
  const showPause = Boolean(user) && !progressFailed && (ownPausedUntil !== null || progressPaused);

  return (
    <CloudSyncContext.Provider
      value={{
        user,
        status: user && progressFailed ? 'error'
          : showPause ? 'paused'
          : user && progressSync.status === 'syncing' && status === 'synced' ? 'syncing'
          : user && progressSync.status === 'pending' && status === 'synced' ? 'pending' : status,
        error: user && progressFailed ? progressSync.error : error,
        // The later of the two: syncing as a whole resumes only once both have.
        pausedUntil: showPause ? latest(ownPausedUntil, progressPaused ? progressSync.pausedUntil ?? null : null) : null,
        progressConflicts: user ? progressSync.conflicts ?? [] : [],
        syncProgressNow: () => window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT)),
        resolveProgressConflict: (id, choice) => window.dispatchEvent(new CustomEvent(PROGRESS_RESOLVE_EVENT, { detail: { id, choice } })),
        signIn: handleSignIn,
        signOut: handleSignOut,
      }}
    >
      <ProgressSyncBridge userId={user?.uid ?? null} onStatus={setProgressSync} />
      {children}
    </CloudSyncContext.Provider>
  );
}

export function useCloudSync() {
  const context = useOptionalCloudSync();
  if (!context) throw new Error('useCloudSync must be used within CloudSyncProvider');
  return context;
}

export function useOptionalCloudSync() {
  return useContext(CloudSyncContext);
}
