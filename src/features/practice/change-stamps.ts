/**
 * Change stamps: when the work in a draft last changed (an answer, a selection, a strike-out,
 * a daily set started or cleared, a paper handed in or started again), in epoch milliseconds.
 * Time on a question, moving to another question and opening one never stamp. When two devices'
 * copies of a draft are merged (mergeProgress in src/lib/progress-sync.ts), each question keeps
 * its later change by them. A change follows the stamps of the work it changes, and work that
 * takes the place of this browser's copy (a new daily set, a paper started again after 交卷)
 * follows that copy's stamps and version.
 */

/** A stamp as stored: a safe integer from 0. */
export function isChangeStamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** A stored stamp, or 0 when it is missing or is not one. */
export function readChangeStamp(value: unknown) {
  return isChangeStamp(value) ? value : 0;
}

/**
 * The stamp of a change made now: this clock's time, but always later than `previous`, the stamp
 * the changed work had. A change made after taking another device's copy is so stamped later
 * than that copy whatever the two clocks say.
 */
export function nextChangeStamp(previous: unknown, now = Date.now()) {
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(Math.floor(now), readChangeStamp(previous) + 1),
  );
}
