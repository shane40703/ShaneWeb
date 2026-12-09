import { describe, expect, it } from 'vitest';
import { progressWork, progressWorkKey } from './progress-sync';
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

  it('leaves out what the page records by itself: time, visits and questions only opened', () => {
    const timed = paper({
      'law-114-02': {
        eliminatedOptions: [0, 3],
        elapsedSeconds: 75,
        startedAt: '2026-11-07',
        updatedAt: '2026-12-09T05:00:00.000Z',
        visitedAt: 1_765_256_400_000,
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
