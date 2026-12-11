import {
  hasPracticeAnswers,
  type PracticeResult,
  type PracticeSession,
} from './practice-session';

// Module state lives as long as the tab's app does: leaving for the hub and coming back
// still shows a submitted result, while a reload drops it as before.
let kept: PracticeResult | null = null;

export function keepPracticeResult(result: PracticeResult | null) {
  kept = result;
}

/** The kept result of this set, unless the set has been answered again since. */
export function readKeptPracticeResult(session: PracticeSession | null) {
  return session && kept?.session.id === session.id && !hasPracticeAnswers(session)
    ? kept
    : null;
}

// A set reopened without its result, as it was then (its last clear): one a load of the result's
// address showed blank, its result gone with the reload, or one whose result went when it was
// answered again, here, in another tab or on another device. The page goes on showing that set as
// it would with its result, even once that answer is undone, until the set is cleared again or
// another takes its place. Kept like the result: a trip to the hub keeps it, and a reload drops it.
let reopened: Pick<PracticeSession, 'id' | 'resetAt'> | null = null;

export function keepReopenedPracticeSet(session: PracticeSession | null) {
  reopened = session && { id: session.id, resetAt: session.resetAt };
}

/** Whether this is the set reopened without its result, not cleared again since. */
export function isReopenedPracticeSet(session: PracticeSession) {
  return reopened?.id === session.id && reopened.resetAt === session.resetAt;
}
