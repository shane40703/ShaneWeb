import { CloudApiError, cloudFetch } from '@/lib/cloud-api';
import {
  createVisiblePoller,
  defaultPollBackoff,
  type VisiblePoller,
} from '@/lib/cloud-poll';
import { SYNC_KINDS, type SyncKind } from '@/lib/cloud-sync-kinds';
import { getFirebaseServices } from '@/lib/firebase-client';
import { firestoreErrorCode } from '@/lib/firestore-error-code';

/**
 * One marker poll per page for all personal data: GET /sync/marker costs one read, and only
 * the kinds whose marker moved need reading again. Every subscriber shares it.
 */

export type { SyncKind };
export type SyncMarker = Record<SyncKind, number | null>;

export interface SyncMarkerHandlers {
  onChange(kinds: SyncKind[]): void;
  onError?(error: CloudApiError): void;
  /** After every poll that read the marker, changed or not: failures in a row end here. */
  onSuccess?(): void;
}

export interface SyncMarkerSubscription {
  /** Settles (never rejects) once the first marker read is done; load only after it. */
  baseline: Promise<void>;
  unsubscribe(): void;
}

export const SYNC_MARKER_POLL_MS = 5 * 60_000;
export const SYNC_MARKER_MIN_GAP_MS = 30_000;

interface Session {
  uid: string;
  subscribers: Set<SyncMarkerHandlers>;
  /** The marker last seen; null until a read succeeded, which then reports every kind. */
  last: SyncMarker | null;
  baseline: Promise<void>;
  poller: VisiblePoller | null;
  closed: boolean;
}

let session: Session | null = null;

function parseMarker(source: Record<string, unknown>): SyncMarker {
  return Object.fromEntries(
    SYNC_KINDS.map((kind) => {
      const ms = source[kind];
      return [kind, typeof ms === 'number' && Number.isFinite(ms) ? ms : null];
    }),
  ) as SyncMarker;
}

/** Null when the signed-in account is no longer the one subscribed: nothing to compare. */
async function readMarker(current: Session, signal?: AbortSignal) {
  if (getFirebaseServices()?.auth.currentUser?.uid !== current.uid) return null;
  const answer = await cloudFetch<{ marker?: unknown } | undefined>('/sync/marker', {
    auth: true,
    signal,
  });
  const marker = answer?.marker;
  // A 200 without a marker (a proxy's page, a shape this version does not know) is a failed
  // read that backs off, not a change of every kind that reloads everything.
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw new CloudApiError({
      code: 'unavailable',
      message: 'The sync marker answer could not be read',
      status: 200,
    });
  }
  return parseMarker(marker as Record<string, unknown>);
}

function toCloudApiError(error: unknown) {
  return error instanceof CloudApiError
    ? error
    : new CloudApiError({
        code: firestoreErrorCode(error) || 'internal',
        message: String(error),
      });
}

/**
 * A subscriber's own mistake must not count as a failed poll or stop the others; it is
 * reported like any uncaught error instead.
 */
function notify(current: Session, call: (handlers: SyncMarkerHandlers) => void) {
  for (const handlers of [...current.subscribers]) {
    try {
      call(handlers);
    } catch (error) {
      if (typeof reportError === 'function') reportError(error);
      else
        setTimeout(() => {
          throw error;
        });
    }
  }
}

function startPolling(current: Session) {
  current.poller = createVisiblePoller({
    intervalMs: SYNC_MARKER_POLL_MS,
    minGapMs: SYNC_MARKER_MIN_GAP_MS,
    immediate: false,
    // The baseline read just ran: a tab switch right after it must not read again.
    lastRunAt: Date.now(),
    async run(signal) {
      const marker = await readMarker(current, signal);
      if (!marker || current.closed) return;
      const previous = current.last;
      current.last = marker;
      const changed = SYNC_KINDS.filter(
        (kind) => previous === null || previous[kind] !== marker[kind],
      );
      notify(current, (handlers) => handlers.onSuccess?.());
      if (changed.length) notify(current, (handlers) => handlers.onChange(changed));
    },
    onError(error, failures) {
      if (!current.closed) {
        const cloudError = toCloudApiError(error);
        notify(current, (handlers) => handlers.onError?.(cloudError));
      }
      return defaultPollBackoff(error, failures);
    },
  });
  current.poller.start();
}

function open(uid: string): Session {
  const current: Session = {
    uid,
    subscribers: new Set(),
    last: null,
    baseline: Promise.resolve(),
    poller: null,
    closed: false,
  };
  // Without Firebase (tests, Storybook, local-only mode) or for a crawler: nothing to poll.
  if (!getFirebaseServices()) return current;
  current.baseline = readMarker(current)
    .then(
      (marker) => {
        current.last = marker;
      },
      // A failed baseline stays empty; the subscribers' own loads report the failure.
      () => {},
    )
    .then(() => {
      if (!current.closed) startPolling(current);
    });
  return current;
}

function close(current: Session) {
  current.closed = true;
  current.poller?.stop();
  current.subscribers.clear();
  if (session === current) session = null;
}

/**
 * Reports the kinds of `uid`'s data that changed on the server after the baseline read.
 * Polls every 5 minutes (±10 %) while the tab is visible, when it comes back (30 s apart at
 * least) and when the browser goes online. A new uid or the last unsubscribe stops it.
 */
export function subscribeSyncMarker(
  uid: string,
  handlers: SyncMarkerHandlers,
): SyncMarkerSubscription {
  if (session && session.uid !== uid) close(session);
  if (!session) session = open(uid);
  const current = session;
  // Its own object, so subscribing the same handlers twice still counts twice.
  const entry: SyncMarkerHandlers = {
    onChange: handlers.onChange,
    onError: handlers.onError,
    onSuccess: handlers.onSuccess,
  };
  current.subscribers.add(entry);
  let active = true;
  return {
    baseline: current.baseline,
    unsubscribe() {
      if (!active) return;
      active = false;
      current.subscribers.delete(entry);
      if (!current.subscribers.size && !current.closed) close(current);
    },
  };
}

/** Polls at once, e.g. after 立即同步. */
export function pollSyncMarkerSoon() {
  session?.poller?.now();
}
