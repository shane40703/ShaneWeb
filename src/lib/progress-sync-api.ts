import { CloudApiError, cloudFetch } from '@/lib/cloud-api';
import {
  subscribeSyncMarker,
  type SyncMarkerSubscription,
} from '@/lib/cloud-sync-marker';
import { getFirebaseServices } from '@/lib/firebase-client';
import { parseProgressRecord, type ProgressRecord } from '@/lib/progress-sync';

/**
 * 未完成作答進度 through /api/cloud/sync/progress, for the progress bridge's ProgressTransport:
 * every record is read when a page connects and again whenever the account's sync marker says
 * progress changed, and each upload is one compare-and-set on the server.
 */

/** keepalive bodies share 64 KiB per page; a larger one would fail to send at all. */
export const KEEPALIVE_MAX_BYTES = 60_000;
/** Far more pages than an account's few dozen records need: past it, the answer is not ours. */
const MAX_PAGES = 100;
const CURSOR = /^[A-Za-z0-9_-]{1,2100}$/;

function unreadable() {
  return new CloudApiError({
    code: 'unavailable',
    message: 'The progress answer could not be read',
    status: 200,
  });
}

/**
 * True while `uid` is the account signed in here. A call made for one account with another
 * account's token would read or write the other account's progress: the server takes the uid
 * from the token alone.
 */
export function signedInAs(uid: string) {
  return getFirebaseServices()?.auth.currentUser?.uid === uid;
}

function readPage(answer: unknown) {
  const { records, nextCursor = null } = (
    answer && typeof answer === 'object' ? answer : {}
  ) as Record<string, unknown>;
  if (
    !Array.isArray(records) ||
    (nextCursor !== null && (typeof nextCursor !== 'string' || !CURSOR.test(nextCursor)))
  ) {
    throw unreadable();
  }
  const entries = records.map((item) => {
    const { id, data } = (item && typeof item === 'object' ? item : {}) as Record<
      string,
      unknown
    >;
    if (typeof id !== 'string' || !id || !data || typeof data !== 'object') {
      throw unreadable();
    }
    return [id, data] as const;
  });
  return { entries, nextCursor: nextCursor as string | null };
}

/**
 * Every progress record of `uid` as stored, by id; null when another account is signed in by
 * now. All pages or a failure: part of the records never stands for the server's whole state.
 */
export async function readCloudProgress(
  uid: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const records: Record<string, unknown> = {};
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (!signedInAs(uid)) return null;
    const path: string =
      cursor === null ? '/sync/progress' : `/sync/progress/after/${cursor}`;
    const { entries, nextCursor } = readPage(
      await cloudFetch<unknown>(path, { auth: true, signal }),
    );
    for (const [id, data] of entries) records[id] = data;
    if (nextCursor === null) return records;
    cursor = nextCursor;
  }
  throw unreadable();
}

export interface ProgressListener {
  /** Every record of the account, by id, as the server holds them. */
  receive(records: Record<string, unknown>): void;
  /** A read failed. The listener has stopped, as a failed Firestore listener did. */
  fail(cause: unknown): void;
}

/**
 * The transport's listen(): every record once the marker's first read is in (so a change after
 * it is reported by a later poll), then again whenever the marker says progress changed. A
 * failed read stops it, and the caller decides when to listen again; the returned function
 * stops it too, aborting a read in flight. Never throws: a failure to start arrives through
 * fail().
 */
export function listenCloudProgress(uid: string, listener: ProgressListener) {
  let open = true;
  const controller = new AbortController();
  let reading = false;
  let again = false;
  let subscription: SyncMarkerSubscription | null = null;

  const stop = () => {
    if (!open) return;
    open = false;
    controller.abort();
    subscription?.unsubscribe();
  };

  const read = async () => {
    if (!open) return;
    // A change reported during a read may be newer than what that read saw.
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        const records = await readCloudProgress(uid, controller.signal);
        if (!open) return;
        if (records) listener.receive(records);
      } while (again && open);
    } catch (cause) {
      if (!open) return;
      stop();
      listener.fail(cause);
    } finally {
      reading = false;
    }
  };

  try {
    subscription = subscribeSyncMarker(uid, {
      onChange(kinds) {
        if (kinds.includes('progress')) void read();
      },
    });
    void subscription.baseline.then(read);
  } catch (cause) {
    queueMicrotask(() => {
      if (!open) return;
      stop();
      listener.fail(cause);
    });
  }
  return stop;
}

function fitsKeepalive(body: unknown) {
  return new TextEncoder().encode(JSON.stringify(body)).length < KEEPALIVE_MAX_BYTES;
}

/**
 * The transport's write(): a compare-and-set on the server, which answers with the version it
 * keeps (this record, or a newer one). `leaving`: the page is being hidden or closed, so a small
 * upload may outlive it; a large one stays in the journal for the next visit.
 */
export async function writeCloudProgress(
  uid: string,
  id: string,
  record: ProgressRecord,
  { leaving = false }: { leaving?: boolean } = {},
): Promise<ProgressRecord> {
  if (!signedInAs(uid)) {
    throw new CloudApiError({
      code: 'unauthenticated',
      message: 'Another account is signed in now',
    });
  }
  const body = {
    id,
    record: {
      version: record.version,
      payload: record.payload,
      updatedAt: record.updatedAt,
      writer: record.writer,
    },
  };
  const answer = await cloudFetch<unknown>('/sync/progress', {
    method: 'POST',
    auth: true,
    body,
    keepalive: leaving && fitsKeepalive(body),
  });
  const accepted = parseProgressRecord(
    id,
    answer && typeof answer === 'object' ? (answer as { record?: unknown }).record : null,
  );
  // As with the old transaction: a server version this one cannot read stops the upload.
  if (!accepted) throw new Error('Invalid cloud progress');
  return accepted;
}
