import { describe, expect, it } from 'vitest';
import {
  progressStampKey,
  progressStamps,
  progressWork,
  progressWorkKey,
} from './progress-sync';
import type { PracticeSession } from '@/features/practice/practice-session';

const ID = 'paper-law-114';
const paper = (entries: Record<string, object>) => JSON.stringify(entries);
function practice(overrides: Partial<PracticeSession> = {}): string {
  return JSON.stringify({
    version: 1,
    id: 'daily-1',
    subject: 'law',
    rangeStart: 113,
    rangeEnd: 114,
    category: 'all',
    questionIds: ['law-114-01', 'law-114-02'],
    optionOrders: { 'law-114-01': [2, 0, 3, 1] },
    answers: { 'law-114-01': { selected: 2, correct: true } },
    drafts: { 'law-114-02': 1 },
    eliminated: { 'law-114-02': [3] },
    elapsedSeconds: { 'law-114-01': 42 },
    currentIndex: 1,
    ...overrides,
  });
}

describe('the work in a paper draft', () => {
  const answered = paper({
    'law-114-01': { selected: 1, elapsedSeconds: 20, startedAt: '2026-11-07' },
    'law-114-02': {
      eliminatedOptions: [0, 3],
      elapsedSeconds: 5,
      startedAt: '2026-11-07',
    },
  });

  it('leaves out what the page records by itself: time, visits, change stamps and questions only opened', () => {
    const timed = paper({
      'law-114-02': {
        eliminatedOptions: [0, 3],
        elapsedSeconds: 75,
        startedAt: '2026-11-07',
        updatedAt: '2026-12-09T05:00:00.000Z',
        visitedAt: 1_765_256_400_000,
        workAt: 1_765_256_300_000,
      },
      'law-114-01': {
        selected: 1,
        elapsedSeconds: 90,
        startedAt: '2026-11-07',
        updatedAt: '2026-12-09T05:01:00.000Z',
      },
      'law-114-03': { elapsedSeconds: 12, startedAt: '2026-12-09T05:02:00.000Z' },
    });
    expect(progressWork(ID, timed)).toBe(progressWork(ID, answered));
    expect(progressWorkKey(ID, timed)).toBe(progressWorkKey(ID, answered));
  });

  it('changes with an answer, a strike-out, or a field it does not know', () => {
    const variants = [
      paper({
        'law-114-01': { selected: 2, elapsedSeconds: 20, startedAt: '2026-11-07' },
        'law-114-02': {
          eliminatedOptions: [0, 3],
          elapsedSeconds: 5,
          startedAt: '2026-11-07',
        },
      }),
      paper({
        'law-114-01': { elapsedSeconds: 20, startedAt: '2026-11-07' },
        'law-114-02': {
          eliminatedOptions: [0, 3],
          elapsedSeconds: 5,
          startedAt: '2026-11-07',
        },
      }),
      paper({
        'law-114-01': { selected: 1, elapsedSeconds: 20, startedAt: '2026-11-07' },
        'law-114-02': {
          eliminatedOptions: [0],
          elapsedSeconds: 5,
          startedAt: '2026-11-07',
        },
      }),
      paper({
        'law-114-01': {
          selected: 1,
          elapsedSeconds: 20,
          startedAt: '2026-11-07',
          flagged: true,
        },
        'law-114-02': {
          eliminatedOptions: [0, 3],
          elapsedSeconds: 5,
          startedAt: '2026-11-07',
        },
      }),
    ];
    const keys = new Set(
      [answered, ...variants].map((payload) => progressWorkKey(ID, payload)),
    );
    expect(keys.size).toBe(variants.length + 1);
  });

  it('tells a cleared draft from one with nothing answered yet', () => {
    const started = paper({
      'law-114-01': { elapsedSeconds: 0, startedAt: '2026-12-09' },
    });
    expect(progressWork(ID, null)).toBe('cleared');
    expect(progressWork(ID, started)).toBe('{}');
    expect(progressWorkKey(ID, null)).not.toBe(progressWorkKey(ID, started));
  });

  it('cannot tell the work of a payload it cannot read', () => {
    expect(progressWork(ID, '{')).toBeUndefined();
    expect(progressWorkKey(ID, '[]')).toBeUndefined();
  });
});

describe('the work in a daily set', () => {
  it('leaves out the seconds on each question and the question open', () => {
    const moved = practice({
      currentIndex: 0,
      elapsedSeconds: { 'law-114-01': 90, 'law-114-02': 7 },
    });
    expect(progressWorkKey('practice', moved)).toBe(
      progressWorkKey('practice', practice()),
    );
  });

  it('leaves out the change stamps, which say when the work changed', () => {
    const stamped = practice({
      startAt: 1_765_255_900_000,
      changedAt: { 'law-114-01': 1_765_256_300_000, 'law-114-02': 1_765_256_400_000 },
      resetAt: 1_765_256_000_000,
    });
    expect(progressWorkKey('practice', stamped)).toBe(
      progressWorkKey('practice', practice()),
    );
  });

  it('does not depend on the order of keys', () => {
    const reordered = JSON.stringify({
      ...JSON.parse(practice()),
      answers: {},
      drafts: { 'law-114-02': 1, 'law-114-01': 0 },
    });
    const ordered = JSON.stringify({
      ...JSON.parse(practice()),
      answers: {},
      drafts: { 'law-114-01': 0, 'law-114-02': 1 },
    });
    expect(progressWorkKey('practice', reordered)).toBe(
      progressWorkKey('practice', ordered),
    );
  });

  it('changes with an answer, a selection, a strike-out, or another set', () => {
    const variants = [
      practice({
        answers: {
          'law-114-01': { selected: 2, correct: true },
          'law-114-02': { selected: 0, correct: false },
        },
        drafts: {},
      }),
      practice({ drafts: { 'law-114-02': 3 } }),
      practice({ eliminated: {} }),
      practice({ id: 'daily-2' }),
    ];
    const keys = new Set(
      [practice(), ...variants].map((payload) => progressWorkKey('practice', payload)),
    );
    expect(keys.size).toBe(variants.length + 1);
  });
});

describe('the work in a paper handed in', () => {
  it('counts the mark 交卷 leaves as work, not the stamp it carries', () => {
    const emptied = (handedIn: boolean, workAt: number) =>
      paper({
        'law-114-01': {
          elapsedSeconds: 0,
          startedAt: '',
          workAt,
          ...(handedIn ? { handedIn: true } : {}),
        },
      });
    expect(progressWork(ID, emptied(true, 5))).toBe('{"law-114-01":{"handedIn":true}}');
    expect(progressWorkKey(ID, emptied(true, 5))).toBe(
      progressWorkKey(ID, emptied(true, 9)),
    );
    // Emptied and marked is not the same work as a question only opened, nor as none.
    expect(progressWorkKey(ID, emptied(true, 5))).not.toBe(
      progressWorkKey(ID, emptied(false, 5)),
    );
    expect(progressWorkKey(ID, emptied(true, 5))).not.toBe(progressWorkKey(ID, null));
    expect(progressStampKey(ID, emptied(true, 5))).not.toBe(
      progressStampKey(ID, emptied(true, 9)),
    );
  });
});

describe('the change stamps in a paper draft', () => {
  const stamped = paper({
    'law-114-01': {
      selected: 1,
      elapsedSeconds: 20,
      startedAt: '2026-11-07',
      workAt: 1_765_256_300_000,
    },
    'law-114-02': {
      elapsedSeconds: 5,
      startedAt: '2026-11-07',
      workAt: 1_765_256_400_000,
    },
  });

  it('leaves out time, visits, when a question was opened or last changed, and questions only opened', () => {
    const timed = paper({
      'law-114-02': {
        elapsedSeconds: 75,
        startedAt: '2026-12-09',
        updatedAt: '2026-12-09T05:00:00.000Z',
        visitedAt: 1_765_256_500_000,
        workAt: 1_765_256_400_000,
      },
      'law-114-01': {
        selected: 1,
        elapsedSeconds: 90,
        startedAt: '2026-11-07',
        updatedAt: '2026-12-09T05:01:00.000Z',
        workAt: 1_765_256_300_000,
      },
      'law-114-03': { elapsedSeconds: 12, startedAt: '2026-12-09T05:02:00.000Z' },
    });
    expect(progressStamps(ID, timed)).toBe(progressStamps(ID, stamped));
    expect(progressStampKey(ID, timed)).toBe(progressStampKey(ID, stamped));
  });

  it('changes with any question’s stamp, though its work ends as it was, as when an answer is changed and changed back', () => {
    const changedBack = paper({
      'law-114-01': {
        selected: 1,
        elapsedSeconds: 20,
        startedAt: '2026-11-07',
        workAt: 1_765_256_600_000,
      },
      'law-114-02': {
        elapsedSeconds: 5,
        startedAt: '2026-11-07',
        workAt: 1_765_256_400_000,
      },
    });
    expect(progressWorkKey(ID, changedBack)).toBe(progressWorkKey(ID, stamped));
    expect(progressStampKey(ID, changedBack)).not.toBe(progressStampKey(ID, stamped));
  });

  it('counts a missing stamp, or one that is not a stamp, as 0, as a merge does', () => {
    const unstamped = (workAt?: unknown) =>
      paper({
        'law-114-01': {
          selected: 1,
          elapsedSeconds: 20,
          startedAt: '2026-11-07',
          ...(workAt === undefined ? {} : { workAt }),
        },
      });
    const keys = new Set(
      [undefined, 0, -5, 1.5, '1765256300000'].map((workAt) =>
        progressStampKey(ID, unstamped(workAt)),
      ),
    );
    expect(keys.size).toBe(1);
    expect(progressStampKey(ID, unstamped(1_765_256_300_000))).not.toBe([...keys][0]);
  });

  it('tells a cleared draft from one with no stamps, and cannot tell those of a payload it cannot read', () => {
    const opened = paper({
      'law-114-01': { elapsedSeconds: 0, startedAt: '2026-12-09' },
    });
    expect(progressStamps(ID, null)).toBe('cleared');
    expect(progressStamps(ID, opened)).toBe('{}');
    expect(progressStampKey(ID, null)).not.toBe(progressStampKey(ID, opened));
    expect(progressStamps(ID, '{')).toBeUndefined();
    expect(progressStampKey(ID, '[]')).toBeUndefined();
  });
});

describe('the change stamps in a daily set', () => {
  const stamps = {
    startAt: 1_765_255_900_000,
    changedAt: { 'law-114-01': 1_765_256_300_000, 'law-114-02': 1_765_256_400_000 },
    resetAt: 1_765_256_000_000,
  };

  it('leave out the seconds on each question and the question open', () => {
    const moved = practice({
      ...stamps,
      currentIndex: 0,
      elapsedSeconds: { 'law-114-01': 90, 'law-114-02': 7 },
    });
    expect(progressStampKey('practice', moved)).toBe(
      progressStampKey('practice', practice(stamps)),
    );
  });

  it('change with the set’s startAt, its resetAt, or a question’s changedAt, though its work stays', () => {
    const variants = [
      practice({ ...stamps, startAt: stamps.startAt + 1 }),
      practice({ ...stamps, resetAt: stamps.resetAt + 1 }),
      practice({
        ...stamps,
        changedAt: { ...stamps.changedAt, 'law-114-02': 1_765_256_400_001 },
      }),
      practice({ startAt: stamps.startAt, changedAt: stamps.changedAt }),
    ];
    const works = new Set(
      [practice(stamps), ...variants].map((payload) =>
        progressWorkKey('practice', payload),
      ),
    );
    expect(works.size).toBe(1);
    const keys = new Set(
      [practice(stamps), ...variants].map((payload) =>
        progressStampKey('practice', payload),
      ),
    );
    expect(keys.size).toBe(variants.length + 1);
  });

  it('are the same for a question stamp at or before the clear as for none: the clear is its change', () => {
    const cleared = practice({ startAt: stamps.startAt, resetAt: stamps.resetAt });
    const stale = practice({
      startAt: stamps.startAt,
      resetAt: stamps.resetAt,
      changedAt: { 'law-114-01': stamps.resetAt - 1, 'law-114-02': stamps.resetAt },
    });
    expect(progressStamps('practice', stale)).toBe(progressStamps('practice', cleared));
    expect(progressStamps('practice', cleared)).toBe(
      `{"changedAt":{},"resetAt":${stamps.resetAt},"startAt":${stamps.startAt}}`,
    );
  });
});
