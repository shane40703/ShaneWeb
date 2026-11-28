/**
 * What one /api/cloud/sync request for 作答紀錄, 筆記 and the deletion log may carry. The
 * browser splits its work to fit and the server refuses more, so both import these numbers;
 * the module imports nothing.
 */
export const SYNC_RECORD_LIMITS = {
  /** Attempts read again by id in one request. */
  idsPerPull: 30,
  attemptsPerPush: 25,
  notesPerPush: 20,
  /** Attempts deleted and logged in one transaction, well within its 500 writes. */
  deletionsPerRequest: 100,
  /** One attempt as JSON, in UTF-8 bytes. */
  attemptBytes: 64 * 1024,
} as const;

/**
 * The function takes bodies of up to 2 MB; the browser keeps each upload under this, which
 * any single record fits (a Firestore document is at most 1 MiB).
 */
export const SYNC_PUSH_BODY_BYTES = 1_500_000;
