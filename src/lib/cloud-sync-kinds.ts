/**
 * The kinds of personal data whose latest server write users/{uid}/meta/syncMarker records.
 * Shared by the browser's marker poll and the server, so it imports nothing.
 */
export const SYNC_KINDS = [
  'attempts',
  'notes',
  'difficult',
  'deletions',
  'interface',
  'progress',
] as const;

export type SyncKind = (typeof SYNC_KINDS)[number];

export function isSyncKind(value: unknown): value is SyncKind {
  return typeof value === 'string' && (SYNC_KINDS as readonly string[]).includes(value);
}
