/**
 * 難題標記 as the cloud keeps them: one sorted list of question ids per account. The browser
 * and the server apply changes the same way, so this module imports nothing.
 */

/** The stored list may hold at most this many ids (firestore.rules held it to the same). */
export const MAX_DIFFICULT_QUESTIONS = 5000;
/** Marks changed in one request. */
export const MAX_DIFFICULT_CHANGES = 500;

/** The stored ids, strings only, each once, sorted; null when the list is not a list at all. */
export function parseCloudDifficultSettings(
  data: Readonly<Record<string, unknown>> | undefined,
): string[] | null {
  const questionIds = data?.questionIds;
  if (!Array.isArray(questionIds)) return null;
  return [
    ...new Set(
      questionIds.filter(
        (questionId: unknown): questionId is string => typeof questionId === 'string',
      ),
    ),
  ].sort();
}

/** Applies individual changes to the latest list, never the whole local list over it. */
export function applyDifficultChanges(
  questionIds: readonly string[],
  changes: Readonly<Record<string, boolean>>,
) {
  const merged = new Set(questionIds);
  for (const [id, marked] of Object.entries(changes)) {
    if (marked) merged.add(id);
    else merged.delete(id);
  }
  return [...merged].sort();
}
