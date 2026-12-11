import {
  applyProgressRecord, captureProgress, compareProgress, MAX_PROGRESS_BYTES, mergeProgress,
  parseProgressRecord, PROGRESS_JOURNAL_KEY, PROGRESS_OWNER_KEY, PROGRESS_WRITER_KEY, progressHoldsWork,
  progressStampKey, progressWorkKey, readLocalProgress, readProgressJournal, unstampedProgressKey,
  type ProgressRecord, type ProgressVersion,
} from './progress-sync';
import { isBudgetReason } from './cloud-api';
import { firestoreErrorCode } from './firestore-error-code';
import { PROGRESS_CHANGED_EVENT, PROGRESS_SYNC_NOW_EVENT, REMOTE_PROGRESS_URL } from './progress-events';

export interface ProgressSyncState { status: 'idle' | 'pending' | 'syncing' | 'synced' | 'error' | 'paused'; error: string; /** With status 'paused': when the day's cloud budget comes back (epoch ms). */ pausedUntil?: number }
export const PROGRESS_SYNC_INTERVAL_MS = 60_000;
/**
 * Each upload reads the stored record and replaces it whole, both billed by size: a record past
 * this (a whole category's daily set reaches 200 KB) goes at most every five minutes, and still
 * at once when the page is hidden or closed, or on 立即同步. A whole paper stays under it and goes
 * every minute: all 80 questions answered, struck out, timed, opened and change-stamped come to
 * about 17,000 characters.
 */
export const LARGE_PROGRESS_CHARACTERS = 20 * 1024;
export const LARGE_PROGRESS_INTERVAL_MS = 5 * 60_000;
export const PROGRESS_BASELINE_KEY = 'shaneweb:progress-baseline:';
/**
 * A version this browser took, with the work in it (progressWorkKey) and its change stamps
 * (progressStampKey), each when that could be told.
 */
type TakenVersion = ProgressVersion & { work?: string; stamps?: string };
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
  /**
   * Atomically writes only if newer and, when the server holds another device's different
   * version, only if built on it (`base`: the version this browser last took, null for none; see
   * keepsStoredProgress). Returns the server's version after it.
   */
  write(id: string, record: ProgressRecord, base: ProgressVersion | null): Promise<ProgressRecord>;
}

/** Saves this browser's drafts in the journal of the account they belong to: a new version of each that changed. */
function captureLocal(storage: Storage, writer: string, now = Date.now()) {
  const owner = storage.getItem(PROGRESS_OWNER_KEY) ?? '';
  const journal = readProgressJournal(storage, owner);
  const local = readLocalProgress(storage);
  storage.setItem(PROGRESS_JOURNAL_KEY + owner, JSON.stringify(captureProgress(journal, local, writer, now)));
}

/**
 * Tracks local edits even while signed out. Journals remain bound to their original account.
 * `writer` is this browser's name, the one PROGRESS_WRITER_KEY holds.
 */
export function trackLocalProgress(storage: Storage, writer: string) {
  const capture = (initial = false) => captureLocal(storage, writer, initial ? 0 : Date.now());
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
  /**
   * The server version of each record this browser last took or had accepted, read at each use:
   * every tab edits and uploads the one journal, so an edit is built on what any tab took, and a
   * tab in the background reads nothing from the server.
   */
  function readBaseline(): Record<string, TakenVersion> {
    try {
      const saved = JSON.parse(storage.getItem(baselineKey) ?? '{}');
      return Object.fromEntries(Object.entries(saved).flatMap(([id, value]) => {
        if (!value || typeof value !== 'object') return [];
        const item = value as Partial<TakenVersion>;
        // Saved by a tab of an older release, a version has no change stamps (adopt() counts it as
        // taken without any), or no work either (adopt() merges against it).
        const key = (text: unknown): text is string => typeof text === 'string' && text.length > 0 && text.length <= 16;
        const work = key(item.work) ? { work: item.work } : {};
        const stamps = key(item.stamps) ? { stamps: item.stamps } : {};
        return Number.isSafeInteger(item.updatedAt) && (item.updatedAt ?? -1) >= 0 &&
          typeof item.writer === 'string' && item.writer.length > 0 && item.writer.length <= 80
          ? [[id, { updatedAt: item.updatedAt!, writer: item.writer, ...work, ...stamps }]] : [];
      }));
    } catch { return {}; /* With no baseline, a different cloud copy is merged with this one. */ }
  }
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
  /**
   * Makes sure the journal holds this browser's drafts as they are, before anything goes up or is
   * taken; throws when it cannot. A journal behind them is captured again first, as
   * trackLocalProgress does: a tab of an older release rewrites it with what its own parser keeps
   * of them (a daily set without its change stamps), and a capture that failed, as when storage
   * was full, may work now.
   */
  function assertJournalCurrent() {
    const behind = () => {
      const journal = readProgressJournal(storage, storage.getItem(PROGRESS_OWNER_KEY) ?? '');
      const local = readLocalProgress(storage);
      return [...new Set([...Object.keys(journal), ...Object.keys(local)])].some(id => journal[id]?.payload !== (local[id] ?? null));
    };
    if (!behind()) return;
    const writer = storage.getItem(PROGRESS_WRITER_KEY);
    try {
      if (writer) captureLocal(storage, writer);
    } catch { /* Still behind: thrown below. */ }
    if (behind()) throw new Error('Local progress journal could not be saved');
  }

  // Guest work may join the first account. Another account's work never does.
  assertJournalCurrent();
  const owner = storage.getItem(PROGRESS_OWNER_KEY) ?? '';
  if (owner !== uid) {
    const previous = readProgressJournal(storage, owner);
    let next = readProgressJournal(storage, uid);
    // Only drafts holding work join (progressHoldsWork): a set with an answer, selection or
    // strike-out, a paper with one in an entry 交卷 did not empty. Not what the guest cleared (a
    // set finished or abandoned, a paper handed in): none of the guest's drafts ever reached this
    // account's cloud, so such a clear is of none of the account's, and merged with the account's
    // copy it would only clear that, there and on its other devices. Nor a set only drawn, which
    // counts as worked on when drawn, and so could put away a set the account worked on before.
    if (!owner) {
      const joining = Object.entries(previous).filter(([id, record]) => progressHoldsWork(id, record.payload));
      next = { ...Object.fromEntries(joining), ...next };
    }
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

  /**
   * Puts `record` in place of this browser's copy of a record: applied to the draft, saved as its
   * version, and only then announced (React listeners must not echo it back up). If saving the
   * version fails, as when storage is full, the draft goes back as it was and nothing is
   * announced or taken: the next try decides again from the same two copies.
   */
  function replaceLocal(journal: ReturnType<typeof readProgressJournal>, id: string, record: ProgressRecord) {
    const event = applyProgressRecord(storage, id, record, false);
    try {
      persist({ ...journal, [id]: record });
    } catch (cause) {
      try {
        if (event.key && event.newValue !== event.oldValue) {
          if (event.oldValue === null) storage.removeItem(event.key);
          else storage.setItem(event.key, event.oldValue);
        }
      } catch { /* The draft stays as applied; the next capture saves it as this browser's. */ }
      throw cause;
    }
    window.dispatchEvent(event);
  }
  /**
   * Keeps `remote` as the version of a record this browser took or had accepted (TakenVersion):
   * its next edits are built on it.
   */
  function remember(id: string, remote: ProgressRecord) {
    const work = progressWorkKey(id, remote.payload);
    const stamps = progressStampKey(id, remote.payload);
    // Into what is stored: what other tabs took of other records stays.
    storage.setItem(baselineKey, JSON.stringify({ ...readBaseline(), [id]: {
      updatedAt: remote.updatedAt, writer: remote.writer, ...(work && { work }), ...(stamps && { stamps }),
    } }));
    acknowledged.set(id, remote);
  }
  /**
   * Takes the server's copy of a record, or merges it with this device's, never asking which to
   * keep; true when that leaves this device's copy or the merge to go up, built on the cloud's,
   * or ends what the server refused of it. A copy older than the version this browser took is
   * late, not news: a read begun before another tab took the newer one, or a write's answer that
   * comes in after another tab or a read took it. `sent`: the version a write was built on,
   * undefined for a read. Older than a version that did not move while the write was out, the
   * answer is what the server holds (as after a restore), and it counts. A clear is a copy like
   * any other, the draft it cleared (mergeProgress): no note of what this browser took or sent
   * weighs it.
   */
  function adopt(id: string, remote: ProgressRecord, sent?: ProgressVersion | null) {
    if (!ownsStorage()) return false;
    const journal = readProgressJournal(storage, uid);
    const local = journal[id];
    const base = readBaseline()[id];
    if (base && compareProgress(remote, base) < 0 && (!sent || compareProgress(sent, base) !== 0)) return false;
    const sameVersion = (record: ProgressRecord) => base && record.updatedAt === base.updatedAt && record.writer === base.writer;
    // Both copies moved on from the version this browser took, each its own way.
    const apart = Boolean(local && local.writer !== remote.writer && local.payload !== remote.payload && !sameVersion(local) && !sameVersion(remote));
    // Seconds on a question, the question open, a visit: what a page records by itself is no work,
    // and moves no change stamp. A device whose copy still holds the work and the stamps of the
    // version it took did nothing else since (left open, or a paper only opened): it takes the
    // cloud's copy whole below, so the old answers it holds never come back over a newer copy.
    // A version saved by a tab of the release before, which kept no stamps beside it, counts as
    // one taken without any. No draft (null) is never untouched: it holds no stamps to
    // tell. A clear moves the stamps of every question it empties, so a cleared copy counts only
    // as the clear it is. Otherwise the two copies are merged, each question keeping its later
    // change (mergeProgress): so too when only the stamps moved, as when an answer was changed and
    // changed back, which is then the later change; and when the work cannot be told (a version
    // saved without it by an older release, or no version taken).
    const untouched = (copy: ProgressRecord) => copy.payload !== null && base?.work !== undefined &&
      progressWorkKey(id, copy.payload) === base.work &&
      progressStampKey(id, copy.payload) === (base.stamps ?? unstampedProgressKey(id));
    if (apart && !untouched(local!)) {
      const merged = mergeProgress(id, local!, remote);
      // A copy with the work and the change stamps of the merge: at most what a page recorded by
      // itself tells the two apart.
      const holdsMerge = (payload: string | null) => progressWorkKey(id, payload) === progressWorkKey(id, merged) &&
        progressStampKey(id, payload) === progressStampKey(id, merged);
      // All of the merge in the cloud's copy, as when that copy was built on this device's upload
      // whose answer was lost: it replaces this one below, and what this page recorded by itself
      // gives way.
      if (!holdsMerge(remote.payload)) {
        const updatedAt = Math.max(Date.now(), remote.updatedAt + 1, local!.updatedAt + 1);
        if (holdsMerge(local!.payload)) {
          // All of it in this copy: it goes up again, built on the cloud's and newer than it, and
          // what the cloud's page recorded by itself gives way. No draft (null, as a clear by a
          // release that kept none leaves) stays dated as near its clearing as that allows: a merge
          // weighs it by that time, and what the other device did after the clear stays in its
          // merge, however late this one went up.
          // Saved first: if storage is full, nothing is acknowledged, and the next try decides again.
          const resent = local!.payload === null ? Math.max(remote.updatedAt, local!.updatedAt) + 1 : updatedAt;
          persist({ ...journal, [id]: { ...local!, updatedAt: resent } });
        } else {
          // Each holds work the other lacks, or a later change of the same work (an answer
          // changed and changed back): the merge is this browser's new version, applied and saved
          // as a cloud copy is (below), to go up built on the cloud's. Its later stamps go with it,
          // so an older change that a third copy holds does not come back over it.
          replaceLocal(journal, id, { version: 1, payload: merged, updatedAt, writer: local!.writer });
        }
        remember(id, remote);
        // The cloud holds another device's write of it: what the server refused of it no longer
        // stands, and this browser's version goes up.
        refused.delete(id);
        return true;
      }
    }
    // The cloud's copy holds all of the merge, or this device did no work since: it replaces this
    // one, newer or not, without asking; this one only adds what its page recorded by itself.
    const replaces = apart || !local || compareProgress(remote, local) > 0;
    // If storage is full, replaceLocal throws before this browser counts the copy as taken.
    if (replaces) replaceLocal(journal, id, remote);
    remember(id, remote);
    // The server holds this device's copy or a newer one (another device or tab sent it): what
    // was refused of it no longer stands.
    return (replaces || compareProgress(remote, local!) >= 0) && refused.delete(id);
  }

  async function flush() {
    if (!ownsStorage() || !ready || Date.now() < retryAfter) return;
    if (running) { again = true; return; }
    running = true;
    try {
      assertJournalCurrent();
      const pending = Object.entries(readProgressJournal(storage, uid)).filter(([id, record]) => waiting(id, record));
      if (pending.length) report({ status: 'syncing', error: '' });
      for (const [id] of pending) {
        if (!ownsStorage()) return;
        // Read again with its base: a read, or another tab, may have taken the cloud's copy or
        // merged it in while this flush waited, and the copy that replaced must not go up as if
        // built on the cloud's.
        const record = readProgressJournal(storage, uid)[id];
        if (!record || !waiting(id, record)) continue;
        if (record.payload && new TextEncoder().encode(record.payload).length > MAX_PROGRESS_BYTES) throw new Error('Progress too large');
        let accepted: ProgressRecord;
        // With the version it was built on: another device's newer one it never saw is kept on
        // the server and comes back here for adopt() to decide, whichever clock is ahead.
        const base = readBaseline()[id];
        const sent = base ? { updatedAt: base.updatedAt, writer: base.writer } : null;
        try {
          accepted = await transport.write(id, record, sent);
        } catch (cause) {
          // One record this server never takes must not hold back the ones after it.
          const refusal = refusedForGood(cause);
          if (!refusal) throw cause;
          refused.set(id, { record, every: refusal === 'id' });
          continue;
        }
        refused.delete(id);
        // The server kept another copy: this one again, or the merge of the two, goes up at once,
        // built on it.
        if (adopt(id, accepted, sent)) again = true;
      }
      if (ownsStorage()) {
        failed = false;
        writeFailures = 0;
        retryAfter = 0;
        if (Object.entries(readProgressJournal(storage, uid)).some(([id, record]) => waiting(id, record))) schedule();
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
    if (Date.now() >= retryAfter) report({ status: 'pending', error: '' });
    if (!timeout) later(Math.max(uploadInterval(), retryAfter - Date.now()));
  }
  const changed = () => schedule();
  // Another tab's edits, and the copies it takes or merges, change the journal too.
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
  report({ status: 'syncing', error: '' });
  const unsubscribe = transport.listen((records) => {
    if (!ownsStorage()) return;
    try {
      assertJournalCurrent();
      let send = false;
      for (const [id, value] of Object.entries(records)) {
        const record = parseProgressRecord(id, value);
        if (!record) throw new Error('Invalid progress');
        if (adopt(id, record)) send = true;
      }
      // Only after the whole read: the flush sends each record as the read left it, and says
      // what is left, a refusal the read ended included.
      if (!ready || send) {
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
  };
}
