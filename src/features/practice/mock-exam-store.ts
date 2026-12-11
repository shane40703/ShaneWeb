import {
  composeQuizProgress,
  parseStoredQuizProgress,
  QUIZ_PROGRESS_STORAGE_KEY,
  type QuizProgressByQuestion,
} from './mock-exam-progress';
import { readOwnProgress } from '@/lib/progress-sync';
import {
  readStoredValue,
  writeStoredValue,
  type StorageWriteResult,
} from '@/lib/storage';

/**
 * Paper drafts live in storage only, so the exam page and other tabs all read the
 * same copy. A write the browser refuses is kept here instead, so the paper still
 * works in this tab until a reload.
 */
const listeners = new Set<() => void>();
let unsaved: string | null = null;

function notify() {
  listeners.forEach((listener) => listener());
}

function adoptOtherTab(event: StorageEvent) {
  if (event.key !== null && event.key !== QUIZ_PROGRESS_STORAGE_KEY) return;
  unsaved = null;
  notify();
}

export function subscribeToMockExamDrafts(listener: () => void) {
  if (!listeners.size) window.addEventListener('storage', adoptOtherTab);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', adoptOtherTab);
  };
}

/** The raw stored drafts; a string, so React sees an unchanged value as unchanged. */
export function readMockExamDrafts(): string | null {
  return unsaved ?? readStoredValue(QUIZ_PROGRESS_STORAGE_KEY);
}

export function readMockExamDraft(scope: string): QuizProgressByQuestion {
  return parseStoredQuizProgress(readMockExamDrafts())[scope] ?? {};
}

/**
 * When a release that kept no handed-in draft cleared this paper's by 交卷, here or on another
 * device whose copy this browser took: the version of that copy, which holds no draft, in this
 * browser's sync journal. Undefined while the journal holds a draft of the paper, or nothing of
 * it. A 交卷 now leaves its draft, emptied and marked, which tells when (mockExamHandedInAt).
 */
export function readMockExamClearedAt(scope: string): number | undefined {
  const own = readOwnProgress(scope.replaceAll(':', '-'));
  return own?.payload === null ? own.updatedAt : undefined;
}

/** Replaces one paper's draft; an empty one removes it. */
export function saveMockExamDraft(
  scope: string,
  progress: QuizProgressByQuestion,
): StorageWriteResult {
  const next = composeQuizProgress(readMockExamDrafts(), scope, progress);
  const result = writeStoredValue(QUIZ_PROGRESS_STORAGE_KEY, next);
  unsaved = result === 'saved' ? null : next;
  notify();
  return result;
}
