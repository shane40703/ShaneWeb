import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultState, parseStoredState } from '@/lib/study';
import type { AppState, ImageAttachment, QuizAttempt } from '@/lib/types';
import { appReducer } from '@/state/app-reducer';

const NOTE = 'law-114-01';
const SAVED_AT = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-09T00:00:00.000Z';

function attempt(id: string): QuizAttempt {
  return {
    id,
    mode: 'practice',
    subject: 'law',
    year: null,
    questionIds: [NOTE],
    answers: { [NOTE]: 1 },
    startedAt: '2026-12-01T00:00:00.000Z',
    submittedAt: '2026-12-01T00:01:00.000Z',
    elapsedSeconds: 60,
    correctCount: 1,
    wrongCount: 0,
    unansweredCount: 0,
  };
}

function image(id: string): ImageAttachment {
  return {
    id,
    name: `${id}.png`,
    type: 'image/png',
    dataUrl: 'data:image/png;base64,dGVzdA==',
  };
}

/** A note saved before now, with these images. */
function savedNote(content: string, images: ImageAttachment[] = []): AppState {
  return {
    ...createDefaultState(),
    notes: { [NOTE]: content },
    noteUpdatedAt: { [NOTE]: SAVED_AT },
    noteImages: images.length ? { [NOTE]: images } : {},
  };
}

const save = (state: AppState, content: string, images?: ImageAttachment[]) =>
  appReducer(state, { type: 'save-note', questionId: NOTE, content, images });

describe('appReducer keeps what the cloud still needs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps every deletion, past 100, until the server confirms it', () => {
    const ids = Array.from({ length: 150 }, (_, index) => `attempt-${index}`);
    let state: AppState = { ...createDefaultState(), attempts: ids.map(attempt) };
    for (const attemptId of ids) {
      state = appReducer(state, { type: 'delete-attempt', attemptId });
    }
    expect(state.attempts).toEqual([]);
    // Newest first: the upload sends the oldest first.
    expect(state.deletedAttemptIds).toEqual([...ids].reverse());
    // The next page load gets them all back.
    expect(parseStoredState(JSON.stringify(state)).deletedAttemptIds).toEqual(
      state.deletedAttemptIds,
    );
    state = appReducer(state, {
      type: 'confirm-attempt-deletion',
      attemptId: 'attempt-0',
    });
    expect(state.deletedAttemptIds).toEqual(
      [...ids].reverse().filter((attemptId) => attemptId !== 'attempt-0'),
    );
  });

  it('keeps the note version when the same text is saved again', () => {
    const state = save(savedNote('採光比例'), '  採光比例\n');
    expect(state.notes[NOTE]).toBe('採光比例');
    expect(state.noteUpdatedAt[NOTE]).toBe(SAVED_AT);
  });

  it('keeps the note version when only the images change, which stay on this device', () => {
    let state = save(savedNote('採光比例', [image('a')]), '採光比例', [
      image('a'),
      image('b'),
    ]);
    expect(state.noteImages[NOTE]).toEqual([image('a'), image('b')]);
    expect(state.noteUpdatedAt[NOTE]).toBe(SAVED_AT);
    state = save(state, '採光比例', []);
    expect(state.noteImages[NOTE]).toBeUndefined();
    expect(state.noteUpdatedAt[NOTE]).toBe(SAVED_AT);
  });

  it('gives changed text a new version', () => {
    const state = save(savedNote('採光比例'), '採光比例要再確認');
    expect(state.notes[NOTE]).toBe('採光比例要再確認');
    expect(state.noteUpdatedAt[NOTE]).toBe(NOW);
    const given = appReducer(savedNote('採光比例'), {
      type: 'save-note',
      questionId: NOTE,
      content: '新筆記',
      updatedAt: '2026-12-08T00:00:00.000Z',
    });
    expect(given.noteUpdatedAt[NOTE]).toBe('2026-12-08T00:00:00.000Z');
  });

  it('gives cleared text a new version, the deletion the cloud needs', () => {
    const state = save(savedNote('採光比例', [image('a')]), ' ', []);
    expect(state.notes[NOTE]).toBeUndefined();
    expect(state.noteImages[NOTE]).toBeUndefined();
    expect(state.noteUpdatedAt[NOTE]).toBe(NOW);
    // Cleared again later: the deletion keeps its version.
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    expect(save(state, '').noteUpdatedAt[NOTE]).toBe(NOW);
  });

  it('adds no version for an empty save of a note that never existed', () => {
    let state = save(createDefaultState(), '  ');
    expect(state.notes).toEqual({});
    expect(state.noteUpdatedAt).toEqual({});
    // Images alone stay on this device: still nothing for the cloud.
    state = save(state, '', [image('a')]);
    expect(state.noteImages[NOTE]).toEqual([image('a')]);
    expect(state.noteUpdatedAt).toEqual({});
  });
});
