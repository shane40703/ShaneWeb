import type {
  AppState,
  ContentReport,
  DiscussionPost,
  DiscussionReply,
  ImageAttachment,
  QuizAttempt,
  SyncedNote,
} from '@/lib/types';

export type AppAction =
  | { type: 'hydrate'; state: AppState }
  | { type: 'toggle-difficult'; questionId: string }
  | { type: 'merge-cloud-difficult'; questionIds: string[]; authoritative?: boolean }
  | { type: 'confirm-difficult-changes'; changes: Record<string, boolean> }
  | {
      type: 'save-answer';
      questionId: string;
      selected: number;
      correct: boolean;
      answeredAt: string;
    }
  | { type: 'save-attempt'; attempt: QuizAttempt; results: Record<string, boolean> }
  | { type: 'merge-attempts'; attempts: QuizAttempt[] }
  | { type: 'delete-attempt'; attemptId: string }
  | { type: 'remove-synced-attempt'; attemptId: string }
  | { type: 'confirm-attempt-deletion'; attemptId: string }
  | {
      type: 'save-note';
      questionId: string;
      content: string;
      images?: ImageAttachment[];
      /** The new version's time when the text changes; now by default. */
      updatedAt?: string;
    }
  | { type: 'merge-notes'; notes: SyncedNote[] }
  | { type: 'add-discussion-post'; post: DiscussionPost }
  | {
      type: 'edit-discussion-post';
      postId: string;
      content: string;
      images?: ImageAttachment[];
    }
  | { type: 'like-discussion-post'; postId: string }
  | { type: 'report-discussion-post'; postId: string }
  | { type: 'add-discussion-reply'; postId: string; reply: DiscussionReply }
  | { type: 'delete-discussion-post'; postId: string }
  | { type: 'delete-discussion-reply'; postId: string; replyId: string }
  | {
      type: 'set-reading-font-size';
      target: 'question' | 'option';
      size: number;
    }
  | {
      type: 'set-reading-preferences';
      questionFontSize: number;
      optionFontSize: number;
    }
  | { type: 'add-content-report'; report: ContentReport }
  | { type: 'delete-content-report'; reportId: string };

/**
 * Compares plain JSON values. Key order is ignored because Firestore returns map fields in
 * its own order, and undefined fields count as missing, as they do in JSON.
 */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJson(item, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => sameJson(leftRecord[key], rightRecord[key]))
  );
}

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'hydrate':
      return action.state;
    case 'toggle-difficult': {
      const exists = state.difficultQuestionIds.includes(action.questionId);
      return {
        ...state,
        difficultQuestionIds: exists
          ? state.difficultQuestionIds.filter((id) => id !== action.questionId)
          : [...state.difficultQuestionIds, action.questionId],
        difficultPendingChanges: {
          ...state.difficultPendingChanges,
          [action.questionId]: !exists,
        },
      };
    }
    case 'merge-cloud-difficult': {
      const changes = { ...state.difficultPendingChanges };
      const cloudIds = new Set(action.questionIds);
      const ids = new Set(cloudIds);
      // An offline cache may be stale; do not remove marks until the server confirms.
      if (action.authoritative === false) {
        state.difficultQuestionIds.forEach((id) => ids.add(id));
      }
      if (!state.difficultSyncInitialized) {
        // Preserve legacy marks whose old client never recorded pending operations.
        for (const id of state.difficultQuestionIds) {
          if (!(id in changes) && !cloudIds.has(id)) changes[id] = true;
        }
      }
      for (const [id, marked] of Object.entries(changes)) {
        if (marked) ids.add(id);
        else ids.delete(id);
      }
      return {
        ...state,
        difficultQuestionIds: [...ids],
        difficultPendingChanges: changes,
        difficultSyncInitialized: true,
      };
    }
    case 'confirm-difficult-changes': {
      const remaining = { ...state.difficultPendingChanges };
      for (const [id, marked] of Object.entries(action.changes)) {
        if (remaining[id] === marked) delete remaining[id];
      }
      return { ...state, difficultPendingChanges: remaining };
    }
    case 'save-answer':
      return {
        ...state,
        answers: {
          ...state.answers,
          [action.questionId]: {
            selected: action.selected,
            correct: action.correct,
            answeredAt: action.answeredAt,
          },
        },
      };
    case 'save-attempt': {
      if (state.attempts.some((attempt) => attempt.id === action.attempt.id)) return state;
      const answers = { ...state.answers };
      for (const [questionId, selected] of Object.entries(action.attempt.answers)) {
        answers[questionId] = {
          selected,
          correct: action.results[questionId] ?? false,
          answeredAt: action.attempt.submittedAt,
        };
      }
      return {
        ...state,
        answers,
        attempts: [action.attempt, ...state.attempts],
        deletedAttemptIds: state.deletedAttemptIds.filter(
          (attemptId) => attemptId !== action.attempt.id,
        ),
      };
    }
    case 'merge-attempts': {
      const deletedAttemptIds = new Set(state.deletedAttemptIds);
      const known = new Map(state.attempts.map((attempt) => [attempt.id, attempt]));
      // Listener echoes repeat what this device has. The same state keeps the upload
      // effect, which watches the attempts, from running again for nothing.
      if (
        action.attempts.every(
          (attempt) =>
            deletedAttemptIds.has(attempt.id) || sameJson(known.get(attempt.id), attempt),
        )
      ) {
        return state;
      }
      const attempts = new Map(
        [...state.attempts, ...action.attempts]
          .filter((attempt) => !deletedAttemptIds.has(attempt.id))
          .map((attempt) => [attempt.id, attempt]),
      );
      return {
        ...state,
        attempts: [...attempts.values()].sort((left, right) =>
          right.submittedAt.localeCompare(left.submittedAt),
        ),
      };
    }
    case 'delete-attempt':
      return {
        ...state,
        attempts: state.attempts.filter((attempt) => attempt.id !== action.attemptId),
        // Each stays until the server confirms it, however many wait: one dropped here would
        // stay on the server and come back on every device.
        deletedAttemptIds: [
          action.attemptId,
          ...state.deletedAttemptIds.filter(
            (attemptId) => attemptId !== action.attemptId,
          ),
        ],
      };
    case 'confirm-attempt-deletion':
      return {
        ...state,
        deletedAttemptIds: state.deletedAttemptIds.filter(
          (attemptId) => attemptId !== action.attemptId,
        ),
      };
    case 'remove-synced-attempt':
      return {
        ...state,
        attempts: state.attempts.filter(
          (attempt) => attempt.id !== action.attemptId,
        ),
      };
    case 'save-note': {
      const notes = { ...state.notes };
      const noteUpdatedAt = { ...state.noteUpdatedAt };
      const noteImages = { ...state.noteImages };
      const content = action.content.trim();
      const images = action.images ?? noteImages[action.questionId] ?? [];
      // The cloud holds only the text, and the later version wins there. Saving the same
      // text, or new images alone, keeps the version, so it never replaces another device's
      // later edit; cleared text is a new version, which deletes the note everywhere.
      const textChanged = content !== (state.notes[action.questionId] ?? '');
      if (content) notes[action.questionId] = content;
      else delete notes[action.questionId];
      if (images.length) noteImages[action.questionId] = images;
      else delete noteImages[action.questionId];
      if (textChanged) {
        noteUpdatedAt[action.questionId] =
          action.updatedAt ?? new Date().toISOString();
      }
      return { ...state, notes, noteUpdatedAt, noteImages };
    }
    case 'merge-notes': {
      const notes = { ...state.notes };
      const noteUpdatedAt = { ...state.noteUpdatedAt };
      let applied = false;
      for (const note of action.notes) {
        if ((noteUpdatedAt[note.questionId] ?? '') >= note.updatedAt) continue;
        if (note.content.trim()) notes[note.questionId] = note.content.trim();
        else delete notes[note.questionId];
        noteUpdatedAt[note.questionId] = note.updatedAt;
        applied = true;
      }
      // Nothing newer: the same state keeps the note upload effect from running again.
      return applied ? { ...state, notes, noteUpdatedAt } : state;
    }
    case 'add-discussion-post':
      return { ...state, discussionPosts: [action.post, ...state.discussionPosts] };
    case 'edit-discussion-post':
      return {
        ...state,
        discussionPosts: state.discussionPosts.map((post) =>
          post.id === action.postId
            ? { ...post, content: action.content, images: action.images ?? post.images }
            : post,
        ),
      };
    case 'like-discussion-post': {
      const alreadyLiked = state.likedDiscussionPostIds.includes(action.postId);
      return {
        ...state,
        discussionPosts: state.discussionPosts.map((post) =>
          post.id === action.postId
            ? { ...post, likes: Math.max(0, post.likes + (alreadyLiked ? -1 : 1)) }
            : post,
        ),
        likedDiscussionPostIds: alreadyLiked
          ? state.likedDiscussionPostIds.filter((postId) => postId !== action.postId)
          : [...state.likedDiscussionPostIds, action.postId],
      };
    }
    case 'report-discussion-post':
      return {
        ...state,
        discussionPosts: state.discussionPosts.map((post) =>
          post.id === action.postId ? { ...post, reported: true } : post,
        ),
      };
    case 'add-discussion-reply':
      return {
        ...state,
        discussionPosts: state.discussionPosts.map((post) =>
          post.id === action.postId
            ? { ...post, replies: [...post.replies, action.reply] }
            : post,
        ),
      };
    case 'delete-discussion-post':
      return {
        ...state,
        discussionPosts: state.discussionPosts.filter(
          (post) => post.id !== action.postId,
        ),
        likedDiscussionPostIds: state.likedDiscussionPostIds.filter(
          (postId) => postId !== action.postId,
        ),
      };
    case 'delete-discussion-reply':
      return {
        ...state,
        discussionPosts: state.discussionPosts.map((post) =>
          post.id === action.postId
            ? {
                ...post,
                replies: post.replies.filter(
                  (reply) => reply.id !== action.replyId,
                ),
              }
            : post,
        ),
      };
    case 'set-reading-font-size':
      return {
        ...state,
        readingPreferences: {
          ...state.readingPreferences,
          [action.target === 'question'
            ? 'questionFontSize'
            : 'optionFontSize']: action.size,
        },
      };
    case 'set-reading-preferences':
      return {
        ...state,
        readingPreferences: {
          questionFontSize: action.questionFontSize,
          optionFontSize: action.optionFontSize,
        },
      };
    case 'add-content-report':
      return {
        ...state,
        contentReports: [action.report, ...state.contentReports],
      };
    case 'delete-content-report':
      return {
        ...state,
        contentReports: state.contentReports.filter(
          (report) => report.id !== action.reportId,
        ),
      };
  }
}
