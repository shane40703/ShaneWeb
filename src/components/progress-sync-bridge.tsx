import { useEffect, useRef, useState } from 'react';
import { isCloudPaused } from '@/lib/cloud-api';
import { PAUSE_RECHECK_MS } from '@/lib/cloud-poll';
import { pollSyncMarkerSoon } from '@/lib/cloud-sync-marker';
import { getFirebaseServices } from '@/lib/firebase-client';
import { firestoreErrorCode } from '@/lib/firestore-error-code';
import { listenRetryDelay } from '@/lib/listen-retry';
import { PROGRESS_SYNC_NOW_EVENT } from '@/lib/progress-events';
import { listenCloudProgress, writeCloudProgress } from '@/lib/progress-sync-api';
import { connectProgressSync, RESET_SKEW_RETRY_MS, RESET_SKEW_WINDOW_MS, trackLocalProgress, type ProgressSyncState } from '@/lib/progress-sync-client';

// Each reconnect re-reads every progress record: wait 1 min (5 min over quota), doubling up to 30 min.
const RECONNECT = { base: 60_000, quota: 5 * 60_000, max: 30 * 60_000 };
/** Passing read failures stay off the card until this many came in a row. */
const SHOWN_AFTER_FAILURES = 3;
/** A spent budget that names no reset time is tried again after the quota pause. */
const DEFAULT_PAUSE_MS = 5 * 60_000;
/** The budgets reset every Pacific midnight: a later time is not believed. */
const MAX_PAUSE_MS = 26 * 60 * 60_000;
/** A pause's end starts the retry it waited for; this long after, the card shows what that retry said. */
const PAUSE_GRACE_MS = 2_000;
/** Shown until 立即同步 or going online sets the sync up again: nothing retries it by itself. */
const STORAGE_FAILURE = '無法同步未完成作答：瀏覽器儲存空間已滿或無法使用。請清除不需要的舊紀錄，再按「立即同步作答進度」。';

interface Pauses {
  /** Until when reading progress was refused for a spent daily budget (epoch ms), 0 for not. */
  reads: number;
  writes: number;
}

function pauseEnd(cause: { retryAt?: number }) {
  const now = Date.now();
  const at = cause.retryAt;
  if (typeof at === 'number' && Number.isFinite(at)) {
    if (at > now) return Math.min(at, now + MAX_PAUSE_MS);
    // A clock ahead of the server's, refused at the reset it reached first: still due soon.
    if (at > now - RESET_SKEW_WINDOW_MS) return now + RESET_SKEW_RETRY_MS;
  }
  return now + DEFAULT_PAUSE_MS;
}

/**
 * The route never answers 404 on purpose: any 404 (a deployment without it, during a rollback)
 * is a passing failure that a timer may fix, not a missing setup.
 */
function backoffCause(cause: unknown) {
  return firestoreErrorCode(cause) === 'not-found' ? { code: 'unavailable' } : cause;
}

export function ProgressSyncBridge({ userId, onStatus }: {
  userId: string | null;
  onStatus: (state: ProgressSyncState) => void;
}) {
  const [retry, setRetry] = useState(0);
  // Kept across re-subscribes: each one re-reads every progress record.
  const listenerFailed = useRef(false);
  const listenFailures = useRef(0);
  /** A spent budget or a throttle: going online or 立即同步 does not read again before this. */
  const holdUntil = useRef(0);
  // Each kind of call ends only its own pause: the budget counts reads and writes apart.
  const pauses = useRef<Pauses>({ reads: 0, writes: 0 });
  /** What the sync last reported, shown whenever no pause covers it. */
  const lastState = useRef<ProgressSyncState>({ status: 'idle', error: '' });
  useEffect(() => {
    try {
      let writer = localStorage.getItem('shaneweb:progress-writer');
      if (!writer) {
        writer = crypto.randomUUID();
        localStorage.setItem('shaneweb:progress-writer', writer);
      }
      return trackLocalProgress(localStorage, writer);
    } catch { /* Local storage failures are reported by the practice pages. */ }
  }, []);
  useEffect(() => {
    // A healthy listener needs nothing on going online; a failed one reads again unless held.
    const online = () => {
      if (listenerFailed.current && Date.now() >= holdUntil.current)
        setRetry((value) => value + 1);
    };
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, []);
  useEffect(() => {
    listenFailures.current = 0;
    holdUntil.current = 0;
    pauses.current = { reads: 0, writes: 0 };
    // Another account's failed listen is not this one's.
    listenerFailed.current = false;
  }, [userId]);
  useEffect(() => {
    // Every listen reads all records first; the server logs whether one failed before it.
    const reason = listenerFailed.current ? 'relisten' : 'listen';
    listenerFailed.current = false;
    if (!getFirebaseServices() || !userId) {
      lastState.current = { status: 'idle', error: '' };
      onStatus(lastState.current);
      return;
    }
    const uid = userId;
    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pauseTimer: ReturnType<typeof setTimeout> | undefined;
    // Set by pagehide before the sync's own pagehide flush runs (listeners run in order).
    let leaving = false;
    const publish = () => {
      if (!active) return;
      clearTimeout(pauseTimer);
      const until = Math.max(pauses.current.reads, pauses.current.writes);
      // A conflict needs a choice whatever the budget.
      if (until > Date.now() && lastState.current.status !== 'conflict') {
        onStatus({ status: 'paused', error: '', pausedUntil: until });
        pauseTimer = setTimeout(publish, Math.min(2 ** 31 - 1, until - Date.now() + PAUSE_GRACE_MS));
      } else {
        onStatus(lastState.current);
      }
    };
    const report = (state: ProgressSyncState) => {
      if (!active) return;
      lastState.current = state;
      publish();
    };
    const resume = (kind: keyof Pauses) => {
      if (!pauses.current[kind]) return;
      pauses.current = { ...pauses.current, [kind]: 0 };
      publish();
    };
    const reconnect = () => {
      // Healthy: ask the marker now, so another device's progress arrives without waiting.
      if (!listenerFailed.current) pollSyncMarkerSoon();
      else if (Date.now() >= holdUntil.current) setRetry((value) => value + 1);
    };
    const hide = () => {
      leaving = true;
    };
    const show = () => {
      leaving = false;
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    window.addEventListener(PROGRESS_SYNC_NOW_EVENT, reconnect);
    const removeListeners = () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      window.removeEventListener(PROGRESS_SYNC_NOW_EVENT, reconnect);
    };
    try {
      const disconnect = connectProgressSync(
        localStorage,
        uid,
        {
          listen(receive, failed) {
            return listenCloudProgress(uid, {
              receive(records) {
                listenFailures.current = 0;
                holdUntil.current = 0;
                resume('reads');
                receive(records);
              },
              fail(cause) {
                listenerFailed.current = true;
                const paused = isCloudPaused(cause);
                if (paused)
                  pauses.current = { ...pauses.current, reads: pauseEnd(cause) };
                const backoff = backoffCause(cause);
                const failures = listenFailures.current;
                let pause = listenRetryDelay(backoff, failures, RECONNECT);
                // Exactly until the budget's time, asking again every half hour meanwhile: the
                // owner may lift a pause or raise the limit sooner. No backoff on top, or the
                // first read after the reset would come up to half an hour late.
                if (paused && pause !== null)
                  pause = Math.max(1_000, Math.min(pauses.current.reads - Date.now(), PAUSE_RECHECK_MS));
                const throttled = firestoreErrorCode(backoff) === 'resource-exhausted';
                // A passing failure stays quiet twice; a refusal, a spent budget or a third in a row shows.
                if (pause === null || throttled || failures + 1 >= SHOWN_AFTER_FAILURES)
                  failed(cause);
                holdUntil.current = pause !== null && throttled ? Date.now() + pause : 0;
                // Rules, account or setup problems wait for 立即同步, going online or another account.
                if (pause === null) return;
                listenFailures.current = failures + 1;
                reconnectTimer = setTimeout(() => setRetry((value) => value + 1), pause);
              },
            }, reason);
          },
          async write(id, record, base) {
            try {
              const accepted = await writeCloudProgress(uid, id, record, {
                leaving: leaving || document.visibilityState === 'hidden',
                base,
              });
              resume('writes');
              return accepted;
            } catch (cause) {
              if (isCloudPaused(cause))
                pauses.current = { ...pauses.current, writes: pauseEnd(cause) };
              throw cause;
            }
          },
        },
        report,
      );
      return () => {
        active = false;
        clearTimeout(reconnectTimer);
        clearTimeout(pauseTimer);
        removeListeners();
        disconnect();
      };
    } catch {
      // Storage may have room again by the next 立即同步 or online event.
      listenerFailed.current = true;
      lastState.current = { status: 'error', error: STORAGE_FAILURE };
      onStatus(lastState.current);
      return () => {
        active = false;
        clearTimeout(pauseTimer);
        removeListeners();
      };
    }
  }, [onStatus, retry, userId]);
  return null;
}
