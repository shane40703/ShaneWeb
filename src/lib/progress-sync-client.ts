import {
  applyProgressRecord, captureProgress, compareProgress, MAX_PROGRESS_BYTES,
  parseProgressRecord, PROGRESS_JOURNAL_KEY, PROGRESS_OWNER_KEY,
  readLocalProgress, readProgressJournal, type ProgressRecord,
} from './progress-sync';
import { isBudgetReason } from './cloud-api';
import { firestoreErrorCode } from './firestore-error-code';
import { PROGRESS_CHANGED_EVENT, PROGRESS_RESOLVE_EVENT, PROGRESS_SYNC_NOW_EVENT, REMOTE_PROGRESS_URL } from './progress-events';

export interface ProgressConflict { id: string; localUpdatedAt: number; remoteUpdatedAt: number }
export interface ProgressSyncState { status: 'idle' | 'pending' | 'syncing' | 'synced' | 'error' | 'conflict' | 'paused'; error: string; conflicts?: ProgressConflict[]; /** With status 'paused': when the day's cloud budget comes back (epoch ms). */ pausedUntil?: number }
export const PROGRESS_SYNC_INTERVAL_MS = 60_000;
/**
 * Each upload reads the stored record and replaces it whole, both billed by size: a record past
 * this (a whole category's daily set reaches 200 KB) goes at most every five minutes, and still
 * at once when the page is hidden or closed, or on 立即同步.
 */
export const LARGE_PROGRESS_CHARACTERS = 16 * 1024;
export const LARGE_PROGRESS_INTERVAL_MS = 5 * 60_000;
export const PROGRESS_BASELINE_KEY = 'shaneweb:progress-baseline:';
const QUOTA_RETRY_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 30 * 60_000;
/** A write that failed for these had no network; it is not a refusal. */
const NETWORK_ERRORS = new Set(['unavailable', 'deadline-exceeded']);
/**
 * A failure that names when trying again can work waits until then. A spent daily budget
 * (resetOf) waits exactly until its reset, but asks again within half an hour: the owner may lift
 * a pause or raise the limit before then. No backoff is added on top, so the first try after the
 * reset is at the reset. A throttle's time only ever lengthens the usual backoff.
 */
const MAX_RETRY_AT_MS = 30 * 60_000;
/** Never sooner than this, whatever time a failure names. */
const MIN_RETRY_AT_MS = 1_000;
/** When to try again after `cause`, if it names a time still ahead; 0 otherwise. */
function retryAtOf(cause: unknown) {
  const at = cause && typeof cause === 'object' ? (cause as { retryAt?: unknown }).retryAt : undefined;
  const now = Date.now();
  return typeof at === 'number' && Number.isFinite(at) && at > now
    ? Math.max(now + MIN_RETRY_AT_MS, Math.min(at, now + MAX_RETRY_AT_MS)) : 0;
}
/**
 * A refusal of one record that no retry can change on this server: an id outside its catalog
 * (after a rollback past a newer year), a record it cannot read back, or a stored version it
 * keeps because it cannot read it. That record stays on this device and the others still go.
 */
const RECORD_REFUSALS = new Set(['invalid-progress-id', 'invalid-progress', 'progress-too-large', 'invalid-stored-progress']);
/** Refusals of the id or of the stored copy: no newer version of the record changes them. */
const ID_REFUSALS = new Set(['invalid-progress-id', 'invalid-stored-progress']);
/** What the server refused for good, or null: 'record' for that version, 'id' for every version. */
function refusedForGood(cause: unknown): 'record' | 'id' | null {
  const reason = cause && typeof cause === 'object' ? (cause as { reason?: unknown }).reason : undefined;
  if (typeof reason !== 'string' || !RECORD_REFUSALS.has(reason) ||
    !['invalid-argument', 'failed-precondition'].includes(firestoreErrorCode(cause))) return null;
  return ID_REFUSALS.has(reason) ? 'id' : 'record';
}
const REFUSED_MESSAGE = '部分未完成作答無法同步，進度仍保存在本機。';
/**
 * A clock running ahead of the server's reaches a reset before the server does: that try is
 * refused again, naming the same reset, now behind this clock. It is still due, so the next try
 * comes this soon while it is less than RESET_SKEW_WINDOW_MS behind; past that, the usual backoff.
 */
export const RESET_SKEW_RETRY_MS = 5_000;
export const RESET_SKEW_WINDOW_MS = 60_000;
/** When a spent daily budget comes back, as the failure says; 0 for any other failure. */
function resetOf(cause: unknown) {
  if (!isBudgetReason(cause)) return 0;
  const ahead = retryAtOf(cause);
  if (ahead) return ahead;
  const at = (cause as { retryAt?: unknown }).retryAt;
  const now = Date.now();
  return typeof at === 'number' && Number.isFinite(at) && at > now - RESET_SKEW_WINDOW_MS ? now + RESET_SKEW_RETRY_MS : 0;
}
export interface ProgressTransport {
  listen(receive: (records: Record<string, unknown>) => void, error: (cause?: unknown) => void): () => void;
  /** Atomically writes only if newer, and returns the accepted server version. */
  write(id: string, record: ProgressRecord): Promise<ProgressRecord>;
}

/** Tracks local edits even while signed out. Journals remain bound to their original account. */
export function trackLocalProgress(storage: Storage, writer: string) {
  const capture = (initial = false) => {
    const owner = storage.getItem(PROGRESS_OWNER_KEY) ?? '';
    const journal = readProgressJournal(storage, owner);
    storage.setItem(PROGRESS_JOURNAL_KEY + owner, JSON.stringify(captureProgress(journal, readLocalProgress(storage), writer, initial ? 0 : Date.now())));
  };
  const changed = () => { try { capture(); } catch { /* The app's storage warning owns local failures. */ } };
  const otherTab = (event: StorageEvent) => {
    if (event.url !== REMOTE_PROGRESS_URL && ['shaneweb:practice-session', 'shaneweb:quiz-progress'].includes(event.key ?? '')) changed();
  };
  try { capture(true); } catch { /* Keep local practice usable without storage. */ }
  window.addEventListener(PROGRESS_CHANGED_EVENT, changed);
  window.addEventListener('storage', otherTab);
  return () => {
    window.removeEventListener(PROGRESS_CHANGED_EVENT, changed);
    window.removeEventListener('storage', otherTab);
  };
}

export function connectProgressSync(storage: Storage, uid: string, transport: ProgressTransport, report: (state: ProgressSyncState) => void) {
  let active = true;
  let ready = false;
  let running = false;
  let again = false;
  let failed = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let retryAfter = 0;
  let writeFailures = 0;
  let networkFailure = false;
  const conflicts = new Map<string, ProgressRecord>();
  const acknowledged = new Map<string, ProgressRecord>();
  /**
   * What the server refused for good of each record (see refusedForGood): a newer version goes
   * again, unless the refusal was of the id or the stored copy; 立即同步 tries each once more.
   */
  const refused = new Map<string, { record: ProgressRecord; every: boolean }>();
  const waiting = (id: string, record: ProgressRecord) => {
    const refusal = refused.get(id);
    return (!refusal || (!refusal.every && compareProgress(record, refusal.record) > 0)) &&
      (!acknowledged.has(id) || compareProgress(record, acknowledged.get(id)!) > 0);
  };
  const baselineKey = PROGRESS_BASELINE_KEY + uid;
  let baseline: Record<string, Pick<ProgressRecord, 'updatedAt' | 'writer'>> = {};
  try {
    const saved = JSON.parse(storage.getItem(baselineKey) ?? '{}');
    baseline = Object.fromEntries(Object.entries(saved).flatMap(([id, value]) => {
      if (!value || typeof value !== 'object') return [];
      const item = value as Partial<ProgressRecord>;
      return Number.isSafeInteger(item.updatedAt) && (item.updatedAt ?? -1) >= 0 &&
        typeof item.writer === 'string' && item.writer.length > 0 && item.writer.length <= 80
        ? [[id, { updatedAt: item.updatedAt!, writer: item.writer }]] : [];
    }));
  } catch { /* A missing baseline is handled conservatively as a conflict. */ }
  const quotaError = (cause?: unknown) => firestoreErrorCode(cause) === 'resource-exhausted';
  // A deployment without the server's key: no connection or 立即同步 can help.
  const notConfigured = (cause?: unknown) =>
    Boolean(cause) && typeof cause === 'object' && (cause as { reason?: unknown }).reason === 'not-configured';
  // `uploading`: a failed upload, which flush() always tries again after a pause. A failed
  // read waits for the bridge, which tries a refused one again only on 立即同步 or online.
  const error = (cause?: unknown, uploading = false) => {
    if (!active) return;
    failed = true;
    const quota = quotaError(cause);
    if (quota) retryAfter = resetOf(cause) || Math.max(Date.now() + QUOTA_RETRY_MS, retryAtOf(cause));
    report({ status: 'error', error: quota
      ? '雲端用量暫時達上限，進度保留在本機，稍後會再嘗試同步。'
      : notConfigured(cause) ? '雲端同步暫時無法使用，紀錄都保存在這台裝置。'
      : uploading ? '未完成作答暫時無法同步，進度仍保存在本機，稍後會自動再試。'
      : '未完成作答暫時無法同步，進度仍保存在本機。請確認網路連線，再按「立即同步作答進度」。' });
  };
  const ownsStorage = () => active && storage.getItem(PROGRESS_OWNER_KEY) === uid;
  const persist = (journal: ReturnType<typeof readProgressJournal>) => storage.setItem(PROGRESS_JOURNAL_KEY + uid, JSON.stringify(journal));
  function assertJournalCurrent() {
    const owner = storage.getItem(PROGRESS_OWNER_KEY) ?? '';
    const journal = readProgressJournal(storage, owner);
    const local = readLocalProgress(storage);
    for (const id of new Set([...Object.keys(journal), ...Object.keys(local)])) {
      if (journal[id]?.payload !== (local[id] ?? null)) throw new Error('Local progress journal could not be saved');
    }
  }

  // Guest work may join the first account. Another account's work never does.
  assertJournalCurrent();
  const owner = storage.getItem(PROGRESS_OWNER_KEY) ?? '';
  if (owner !== uid) {
    const previous = readProgressJournal(storage, owner);
    let next = readProgressJournal(storage, uid);
    if (!owner) next = { ...previous, ...next };
    const keys = [PROGRESS_JOURNAL_KEY + uid, 'shaneweb:practice-session', 'shaneweb:quiz-progress', PROGRESS_OWNER_KEY];
    const original = keys.map(key => [key, storage.getItem(key)] as const);
    const events: StorageEvent[] = [];
    try {
      persist(next);
      for (const id of new Set([...Object.keys(readLocalProgress(storage)), ...Object.keys(next)])) {
        events.push(applyProgressRecord(storage, id, next[id] ?? { version: 1, payload: null, updatedAt: 0, writer: 'account-switch' }, false));
      }
      storage.setItem(PROGRESS_OWNER_KEY, uid);
    } catch (cause) {
      // A quota failure must not relabel the previous account's drafts as the new account's.
      for (const [key, value] of original) {
        if (value === null) storage.removeItem(key);
        else storage.setItem(key, value);
      }
      throw cause;
    }
    events.forEach(event => window.dispatchEvent(event));
  }

  function remember(id: string, remote: ProgressRecord) {
    const next = { ...baseline, [id]: { updatedAt: remote.updatedAt, writer: remote.writer } };
    storage.setItem(baselineKey, JSON.stringify(next));
    baseline = next;
    acknowledged.set(id, remote);
  }
  function showConflict() {
    const journal = readProgressJournal(storage, uid);
    report({ status: 'conflict', error: '本機與雲端都有不同進度，請選擇要保留哪一份。', conflicts:
      [...conflicts].map(([id, remote]) => ({ id, localUpdatedAt: journal[id]?.updatedAt ?? 0, remoteUpdatedAt: remote.updatedAt })) });
  }
  /** Takes the server's copy of a record; true when that ends what the server refused of it. */
  function adopt(id: string, remote: ProgressRecord) {
    if (!ownsStorage()) return false;
    const journal = readProgressJournal(storage, uid);
    const local = journal[id];
    const base = baseline[id];
    const sameVersion = (record: ProgressRecord) => base && record.updatedAt === base.updatedAt && record.writer === base.writer;
    const localChanged = local && !sameVersion(local);
    const remoteChanged = !sameVersion(remote);
    if (local && local.writer !== remote.writer && local.payload !== remote.payload && localChanged && remoteChanged) {
      conflicts.set(id, remote);
      showConflict();
      return false;
    }
    conflicts.delete(id);
    if (!journal[id] || compareProgress(remote, journal[id]) > 0) {
      // Do not acknowledge an unapplied draft if storage is full. Publish only once both
      // the draft and its version are saved; React listeners must not echo remote writes.
      const event = applyProgressRecord(storage, id, remote, false);
      persist({ ...journal, [id]: remote });
      window.dispatchEvent(event);
    }
    remember(id, remote);
    // The server holds this device's copy or a newer one (another device or tab sent it): what
    // was refused of it no longer stands.
    return (!journal[id] || compareProgress(remote, journal[id]) >= 0) && refused.delete(id);
  }

  async function flush() {
    if (!ownsStorage() || !ready || Date.now() < retryAfter) return;
    if (running) { again = true; return; }
    running = true;
    try {
      assertJournalCurrent();
      const pending = Object.entries(readProgressJournal(storage, uid)).filter(([id, record]) =>
        !conflicts.has(id) && waiting(id, record));
      if (pending.length) report({ status: 'syncing', error: '' });
      for (const [id, record] of pending) {
        if (!ownsStorage()) return;
        // A read while this flush waited may have shown it in conflict: the choice comes first.
        if (conflicts.has(id)) continue;
        if (record.payload && new TextEncoder().encode(record.payload).length > MAX_PROGRESS_BYTES) throw new Error('Progress too large');
        let accepted: ProgressRecord;
        try {
          accepted = await transport.write(id, record);
        } catch (cause) {
          // One record this server never takes must not hold back the ones after it.
          const refusal = refusedForGood(cause);
          if (!refusal) throw cause;
          refused.set(id, { record, every: refusal === 'id' });
          continue;
        }
        refused.delete(id);
        adopt(id, accepted);
      }
      if (ownsStorage()) {
        failed = false;
        writeFailures = 0;
        retryAfter = 0;
        if (conflicts.size) showConflict();
        else if (Object.entries(readProgressJournal(storage, uid)).some(([id, record]) => waiting(id, record))) schedule();
        else if (refused.size) report({ status: 'error', error: REFUSED_MESSAGE });
        else report({ status: 'synced', error: '' });
      }
    } catch (cause) {
      error(cause, true);
      // Every failure waits longer, whatever its code: focus, edits and 立即同步 must not
      // retry a refused write each time.
      if (active) {
        networkFailure = NETWORK_ERRORS.has(firestoreErrorCode(cause));
        // A reset the server named comes first: the backoff would put the try after it late.
        // Nor does a refusal that waits for one count toward it, or a clock running ahead, past
        // its minute of quick retries at the reset, would wait half an hour.
        const reset = resetOf(cause);
        const base = quotaError(cause) ? QUOTA_RETRY_MS : 0;
        retryAfter = reset || Math.max(Date.now() + Math.min(MAX_RETRY_MS, Math.max(base, RETRY_MS * 2 ** writeFailures++)), retryAtOf(cause));
        later(retryAfter - Date.now());
      }
    }
    finally {
      running = false;
      if (again && ownsStorage()) { again = false; void flush(); }
    }
  }
  const uploadInterval = () => Object.entries(readProgressJournal(storage, uid)).some(([id, record]) =>
    waiting(id, record) && (record.payload?.length ?? 0) > LARGE_PROGRESS_CHARACTERS) ? LARGE_PROGRESS_INTERVAL_MS : PROGRESS_SYNC_INTERVAL_MS;
  // A timer and Date.now() round differently, and a clock being corrected can fall behind: the
  // timer can run while the clock still reads a little before its time, when flush() would return
  // and leave no timer behind. Until its own time has passed, wait again. Not until retryAfter: a
  // refused read moves that later, and then this timer drops as before, so the bridge's next read
  // comes before any upload. One timer waits about 24.8 days at most.
  function later(delay: number) {
    clearTimeout(timeout);
    const due = Date.now() + delay;
    timeout = setTimeout(() => {
      timeout = undefined;
      if (Date.now() < due) later(due - Date.now());
      else void flush();
    }, Math.min(2 ** 31 - 1, delay));
  }
  function schedule() {
    if (!ownsStorage()) return;
    if (conflicts.size) showConflict();
    else if (Date.now() >= retryAfter) report({ status: 'pending', error: '' });
    if (!timeout) later(Math.max(uploadInterval(), retryAfter - Date.now()));
  }
  const changed = () => schedule();
  const storageChanged = (event: StorageEvent) => {
    if (event.key === PROGRESS_JOURNAL_KEY + uid) schedule();
  };
  const flushNow = () => {
    if (Date.now() < retryAfter) return;
    clearTimeout(timeout); timeout = undefined; void flush();
  };
  // Going online, or 立即同步, ends the pause after a write that had no network.
  const retryNow = () => {
    if (networkFailure) { networkFailure = false; writeFailures = 0; retryAfter = 0; }
    flushNow();
  };
  // 立即同步 also tries once more each record the server refused for good.
  const syncNow = () => { refused.clear(); retryNow(); };
  const online = () => { if (networkFailure) retryNow(); };
  const hidden = () => { if (document.visibilityState === 'hidden') flushNow(); };
  const retryOnFocus = () => { if (failed) flushNow(); };
  const resolve = (event: Event) => {
    const { id, choice } = (event as CustomEvent<{ id: string; choice: 'local' | 'remote' }>).detail ?? {};
    const remote = conflicts.get(id);
    if (!remote || !ownsStorage()) return;
    try {
      const journal = readProgressJournal(storage, uid);
      const local = journal[id];
      if (!local || (choice !== 'local' && choice !== 'remote')) return;
      remember(id, remote);
      if (choice === 'remote') {
        const changedEvent = applyProgressRecord(storage, id, remote, false);
        persist({ ...journal, [id]: remote });
        window.dispatchEvent(changedEvent);
      } else {
        persist({ ...journal, [id]: { ...local, updatedAt: Math.max(Date.now(), remote.updatedAt + 1, local.updatedAt + 1) } });
      }
      // Either way the cloud took a write of it: what was refused of it no longer stands, and
      // 保留本機進度 sends this device's copy again.
      refused.delete(id);
      conflicts.delete(id);
      if (conflicts.size) showConflict();
      else if (choice === 'local') { report({ status: 'pending', error: '' }); flushNow(); }
      else void flush();
    } catch (cause) { error(cause); }
  };
  report({ status: 'syncing', error: '' });
  const unsubscribe = transport.listen((records) => {
    if (!ownsStorage()) return;
    try {
      assertJournalCurrent();
      let dropped = false;
      for (const [id, value] of Object.entries(records)) {
        const record = parseProgressRecord(id, value);
        if (!record) throw new Error('Invalid progress');
        if (adopt(id, record)) dropped = true;
      }
      // Only after the whole read: a record further on may be in conflict. A refusal it ended
      // still shows on the card until a flush with nothing left to send says synced.
      if (!ready || dropped) {
        ready = true;
        void flush();
      }
    } catch (cause) { error(cause); }
  }, error);
  window.addEventListener(PROGRESS_CHANGED_EVENT, changed);
  window.addEventListener('storage', storageChanged);
  window.addEventListener('pagehide', flushNow);
  window.addEventListener('focus', retryOnFocus);
  document.addEventListener('visibilitychange', hidden);
  window.addEventListener(PROGRESS_SYNC_NOW_EVENT, syncNow);
  window.addEventListener('online', online);
  window.addEventListener(PROGRESS_RESOLVE_EVENT, resolve);
  return () => {
    active = false;
    clearTimeout(timeout);
    unsubscribe();
    window.removeEventListener(PROGRESS_CHANGED_EVENT, changed);
    window.removeEventListener('storage', storageChanged);
    window.removeEventListener('pagehide', flushNow);
    window.removeEventListener('focus', retryOnFocus);
    document.removeEventListener('visibilitychange', hidden);
    window.removeEventListener(PROGRESS_SYNC_NOW_EVENT, syncNow);
    window.removeEventListener('online', online);
    window.removeEventListener(PROGRESS_RESOLVE_EVENT, resolve);
  };
}
