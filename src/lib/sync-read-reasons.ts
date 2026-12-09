/**
 * Why the browser reads a whole collection of the account (作答紀錄, 筆記, 未完成作答進度). It
 * goes with every page of that read, for the server's request log only: the server logs a
 * token of this list and ignores anything else, never refusing, so tabs on either side of a
 * deploy keep working.
 */
export const FULL_READ_REASONS = [
  /**
   * No checkpoint for this account in this browser, one that cannot be read, or one no read
   * has finished into yet (it holds only deletions).
   */
  'no-checkpoint',
  /** The checkpoint lists an attempt this browser's data no longer holds. */
  'attempt-not-held',
  /** The checkpoint lists a note version this browser's data does not hold. */
  'note-not-held',
  /** The server counts other attempts than the checkpoint expects. */
  'count-differs',
  /** 未完成作答進度: a listen starts (a page load or a sign-in). */
  'listen',
  /** 未完成作答進度: a listen starts again after the last one failed. */
  'relisten',
] as const;

export type FullReadReason = (typeof FULL_READ_REASONS)[number];

/** A GET has no body, so the progress pages send their reason in this header. */
export const FULL_READ_REASON_HEADER = 'X-Sync-Reason';

/** `value` if it is one of FULL_READ_REASONS, otherwise null. */
export function fullReadReason(value: unknown): FullReadReason | null {
  return (FULL_READ_REASONS as readonly unknown[]).includes(value)
    ? (value as FullReadReason)
    : null;
}
