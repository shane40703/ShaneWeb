import { CloudApiError, cloudFetch } from '@/lib/cloud-api';
import {
  subscribeSyncMarker,
  type SyncMarkerSubscription,
} from '@/lib/cloud-sync-marker';
import { getFirebaseServices } from '@/lib/firebase-client';
import {
  parseProgressRecord,
  type ProgressRecord,
  type ProgressVersion,
} from '@/lib/progress-sync';
import type { FullReadReason } from '@/lib/sync-read-reasons';

/**
 * 未完成作答進度 through /api/cloud/sync/progress, for the progress bridge's ProgressTransport:
 * a full read on connection, followed by records changed since the last read. Each upload
 * is one compare-and-set on the server.
 */

/** keepalive bodies share 64 KiB per page; a larger one would fail to send at all. */
export const KEEPALIVE_MAX_BYTES = 60_000;
/** Far more pages than an account's few dozen records need: past it, the answer is not ours. */
const MAX_PAGES = 100;
const CURSOR = /^[A-Za-z0-9_-]{1,4096}$/;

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
  const {
    records,
    nextCursor = null,
    readTime,
  } = (answer && typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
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
  return {
    entries,
    nextCursor: nextCursor as string | null,
    readTime:
      typeof readTime === 'number' && Number.isSafeInteger(readTime) && readTime >= 0
        ? readTime
        : null,
  };
}

/**
 * Start the next incremental read at the first page's read time. A write that landed behind
 * a cursor while we read later pages will then be included in the next batch. Every page of
 * a full read (no `after`) tells the server `reason`.
 */
async function readProgressBatch(
  uid: string,
  after: number | null,
  signal?: AbortSignal,
  reason?: FullReadReason,
) {
  const records: Record<string, unknown> = {};
  let cursor: string | null = null;
  let readTime: number | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (!signedInAs(uid)) return null;
    const answer: unknown =
      after === null
        ? await cloudFetch(cursor ? `/sync/progress/after/${cursor}` : '/sync/progress', {
            auth: true,
            signal,
            readReason: reason,
          })
        : await cloudFetch('/sync/progress/changes', {
            method: 'POST',
            body: { after, cursor },
            auth: true,
            signal,
          });
    if (!signedInAs(uid)) return null;
    const result = readPage(answer);
    if (page === 0) readTime = result.readTime;
    for (const [id, data] of result.entries) records[id] = data;
    const { nextCursor } = result;
    if (nextCursor === null) return { records, readTime };
    if (nextCursor === cursor) throw unreadable();
    cursor = nextCursor;
  }
  throw unreadable();
}

/** Every progress record of the signed-in account, or null if it changed during the read. */
export async function readCloudProgress(uid: string, signal?: AbortSignal) {
  const batch = await readProgressBatch(uid, null, signal);
  return batch?.records ?? null;
}

export interface ProgressListener {
  /** All records at first, then each changed record, including cleared drafts. */
  receive(records: Record<string, unknown>): void;
  /** A read failed. The listener has stopped, as a failed Firestore listener did. */
  fail(cause: unknown): void;
}

/**
 * The transport's listen(): every record once the marker's first read is in (so a change after
 * it is reported by a later poll), then changes whenever the marker says progress changed. A
 * failed read stops it, and the caller decides when to listen again; the returned function
 * stops it too, aborting a read in flight. Never throws: a failure to start arrives through
 * fail(). `reason` says why its first read takes every record: a new listen, or one after a
 * failed one.
 */
export function listenCloudProgress(
  uid: string,
  listener: ProgressListener,
  reason: Extract<FullReadReason, 'listen' | 'relisten'> = 'listen',
) {
  let open = true;
  const controller = new AbortController();
  let reading = false;
  let again = false;
  let readTime: number | null = null;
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
        const batch = await readProgressBatch(uid, readTime, controller.signal, reason);
        if (!open) return;
        if (batch) {
          listener.receive(batch.records);
          readTime = batch.readTime;
        }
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
 * keeps (this record, a newer one, or another device's one this record was not built on).
 * `base`: the server version the record was built on, null for none; left out, the versions
 * alone decide. `leaving`: the page is being hidden or closed, so a small upload may outlive
 * it; a large one stays in the journal for the next visit.
 */
export async function writeCloudProgress(
  uid: string,
  id: string,
  record: ProgressRecord,
  { leaving = false, base }: { leaving?: boolean; base?: ProgressVersion | null } = {},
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
    // Beside id and record, which are all a server from before it reads.
    ...(base === undefined
      ? {}
      : { base: base && { updatedAt: base.updatedAt, writer: base.writer } }),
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
