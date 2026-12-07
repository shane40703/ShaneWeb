import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type SetOptions,
} from 'firebase-admin/firestore';
import { isSyncKind, SYNC_KINDS, type SyncKind } from '@/lib/cloud-sync-kinds';
import type { CloudRouteTable } from './router.server';

/**
 * Personal sync under users/{uid}, uid from the verified token only. One small marker document
 * per account records when each kind of data last changed on the server, so a visible tab's
 * poll costs one read while nothing changed.
 */

export type SyncMarker = Record<SyncKind, number | null>;

export function syncMarkerRef(db: Firestore, uid: string) {
  return db.collection('users').doc(uid).collection('meta').doc('syncMarker');
}

/** A transaction, a batch, or ctx.fs for a plain write: anything that can set a document. */
export interface MarkerWriter<Result> {
  readonly db: Firestore;
  set(ref: DocumentReference, data: DocumentData, options: SetOptions): Result;
}

/**
 * Marks `kinds` as changed now, as one more write in the same transaction, batch or request
 * as the change itself. Returns what the writer's set returns (a promise for a plain write).
 */
export function bumpSyncMarker<Result>(
  writer: MarkerWriter<Result>,
  uid: string,
  kinds: readonly SyncKind[],
): Result {
  if (!kinds.length || !kinds.every(isSyncKind)) {
    throw new Error('bumpSyncMarker needs one or more sync kinds');
  }
  const data = Object.fromEntries(
    [...new Set(kinds)].map((kind) => [kind, FieldValue.serverTimestamp()]),
  );
  return writer.set(syncMarkerRef(writer.db, uid), data, { merge: true });
}

/** Each kind's last change in ms, null when never written (or not a Timestamp). */
export function readSyncMarker(data: DocumentData | undefined): SyncMarker {
  return Object.fromEntries(
    SYNC_KINDS.map((kind) => {
      const at = data?.[kind];
      // Firestore commit times have microsecond precision. Two updates to the same kind
      // can share a whole millisecond, and browsers compare these numbers for equality.
      return [kind, at instanceof Timestamp ? at.seconds * 1000 + at.nanoseconds / 1e6 : null];
    }),
  ) as SyncMarker;
}

export const syncRoutes: CloudRouteTable = [
  {
    path: '/sync/marker',
    route: {
      methods: ['GET'],
      auth: 'required',
      rate: 'authenticated',
      async handle(ctx) {
        const snapshot = await ctx.fs.getDoc(syncMarkerRef(ctx.db, ctx.uid));
        return { marker: readSyncMarker(snapshot.data()) };
      },
    },
  },
];
