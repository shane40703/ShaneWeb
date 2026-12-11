import { describe, expect, it } from 'vitest';
import {
  MAX_PROGRESS_BYTES,
  mergeProgress,
  normalizeProgress,
  PROGRESS_JOURNAL_KEY,
  PROGRESS_OWNER_KEY,
  progressStampKey,
  progressWorkKey,
  readOwnProgress,
  stampNewPracticeSet,
  unstampedProgressKey,
  type ProgressRecord,
} from './progress-sync';
import {
  handInMockExamDraft,
  hasMockExamDraft,
  restartMockExamDraft,
} from '@/features/practice/mock-exam';
import type {
  QuizProgressByQuestion,
  QuizQuestionProgress,
} from '@/features/practice/mock-exam-progress';
import {
  PRACTICE_SESSION_STORAGE_KEY,
  redoPracticeSet,
  resetPracticeAnswers,
  type PracticeSession,
} from '@/features/practice/practice-session';

const PAPER = 'paper-law-114';
const [Q1, Q2, Q3] = ['law-114-01', 'law-114-02', 'law-114-03'];

const desk = (payload: string | null, updatedAt = 1_000): ProgressRecord => ({
  version: 1,
  payload,
  updatedAt,
  writer: 'desk',
});
const phone = (payload: string | null, updatedAt = 1_000): ProgressRecord => ({
  version: 1,
  payload,
  updatedAt,
  writer: 'phone',
});

/** A paper draft as the journal keeps it (normalized). */
const paper = (entries: QuizProgressByQuestion) =>
  normalizeProgress(PAPER, JSON.stringify(entries))!;
const entry = (fields: Partial<QuizQuestionProgress> = {}): QuizQuestionProgress => ({
  elapsedSeconds: 0,
  startedAt: '2026-12-10T01:00:00.000Z',
  ...fields,
});
const mergedPaper = (local: ProgressRecord, remote: ProgressRecord) =>
  JSON.parse(
    mergeProgress(PAPER, local, remote) ?? 'null',
  ) as QuizProgressByQuestion | null;

/** A daily set as the journal keeps it (normalized). */
const set = (overrides: Partial<PracticeSession> = {}) =>
  normalizeProgress(
    'practice',
    JSON.stringify({
      version: 1,
      id: 'daily-1',
      subject: 'law',
      rangeStart: 113,
      rangeEnd: 114,
      category: 'all',
      questionIds: [Q1, Q2, Q3],
      optionOrders: {},
      answers: {},
      drafts: {},
      eliminated: {},
      elapsedSeconds: {},
      currentIndex: 0,
      ...overrides,
    }),
  )!;
const mergedSet = (local: ProgressRecord, remote: ProgressRecord) =>
  JSON.parse(
    mergeProgress('practice', local, remote) ?? 'null',
  ) as PracticeSession | null;
const right = { selected: 0, correct: true };
const wrong = { selected: 2, correct: false };

describe('merging two copies of a paper draft', () => {
  it('keeps every question either copy has', () => {
    const local = desk(paper({ [Q1]: entry({ selected: 1, workAt: 100 }) }));
    const remote = phone(
      paper({
        [Q2]: entry({ eliminatedOptions: [3], workAt: 200 }),
        [Q3]: entry({ visitedAt: 5, elapsedSeconds: 40 }),
      }),
    );
    expect(mergedPaper(local, remote)).toEqual({
      [Q1]: entry({ selected: 1, workAt: 100 }),
      [Q2]: entry({ eliminatedOptions: [3], workAt: 200 }),
      [Q3]: entry({ visitedAt: 5, elapsedSeconds: 40 }),
    });
  });

  it('keeps the cloud’s entry of a question both hold with the same work, stamped with the later change of the two', () => {
    // Changed here and changed back at 300: the later change of the question, though its work
    // ends as the cloud's.
    const changedBack = entry({
      selected: 1,
      elapsedSeconds: 90,
      workAt: 300,
      updatedAt: '2026-12-10T05:00:00.000Z',
    });
    const theirs = entry({ selected: 1, elapsedSeconds: 10, workAt: 100 });
    expect(
      mergedPaper(desk(paper({ [Q1]: changedBack })), phone(paper({ [Q1]: theirs }))),
    ).toEqual({
      [Q1]: { ...theirs, workAt: 300 },
    });
    // The cloud's change the later: its entry as it is.
    expect(
      mergedPaper(desk(paper({ [Q1]: theirs })), phone(paper({ [Q1]: changedBack }))),
    ).toEqual({
      [Q1]: changedBack,
    });
    // No valid stamp on either side: the cloud's entry, given none.
    const unstamped = entry({ selected: 1, elapsedSeconds: 40 });
    expect(
      mergedPaper(
        desk(paper({ [Q1]: entry({ selected: 1, workAt: -4 }) })),
        phone(paper({ [Q1]: unstamped })),
      ),
    ).toEqual({
      [Q1]: unstamped,
    });
  });

  it('keeps the later change of a question both changed, by its change stamp alone', () => {
    const mine = entry({
      selected: 1,
      workAt: 500,
      updatedAt: '2026-12-10T04:00:00.000Z',
    });
    const theirs = entry({
      selected: 2,
      eliminatedOptions: [0],
      workAt: 400,
      updatedAt: '2026-12-10T06:00:00.000Z',
    });
    expect(
      mergedPaper(desk(paper({ [Q1]: mine })), phone(paper({ [Q1]: theirs }))),
    ).toEqual({
      [Q1]: mine,
    });
    const earlier = { ...mine, workAt: 300 };
    expect(
      mergedPaper(desk(paper({ [Q1]: earlier })), phone(paper({ [Q1]: theirs }))),
    ).toEqual({
      [Q1]: theirs,
    });
    // Equal stamps: the later updatedAt, then the cloud's.
    const same = { ...mine, workAt: 400, updatedAt: '2026-12-10T09:00:00.000Z' };
    expect(
      mergedPaper(desk(paper({ [Q1]: same })), phone(paper({ [Q1]: theirs }))),
    ).toEqual({
      [Q1]: same,
    });
    const tie = { ...same, updatedAt: theirs.updatedAt };
    expect(
      mergedPaper(desk(paper({ [Q1]: tie })), phone(paper({ [Q1]: theirs }))),
    ).toEqual({
      [Q1]: theirs,
    });
  });

  it('goes by updatedAt for entries changed before there were stamps, then by the cloud', () => {
    const early = entry({ selected: 1, updatedAt: '2026-12-10T04:00:00.000Z' });
    const late = entry({ selected: 2, updatedAt: '2026-12-10T05:00:00.000Z' });
    expect(
      mergedPaper(desk(paper({ [Q1]: late })), phone(paper({ [Q1]: early }))),
    ).toEqual({
      [Q1]: late,
    });
    expect(
      mergedPaper(desk(paper({ [Q1]: early })), phone(paper({ [Q1]: late }))),
    ).toEqual({
      [Q1]: late,
    });
    expect(
      mergedPaper(
        desk(paper({ [Q1]: entry({ selected: 3 }) })),
        phone(paper({ [Q1]: entry({ selected: 0 }) })),
      ),
    ).toEqual({ [Q1]: entry({ selected: 0 }) });
    // A stamp that is no change stamp counts as none: a stamped change is later.
    expect(
      mergedPaper(
        desk(
          paper({
            [Q1]: entry({
              selected: 1,
              workAt: -4,
              updatedAt: '2026-12-10T09:00:00.000Z',
            }),
          }),
        ),
        phone(paper({ [Q1]: entry({ selected: 2, workAt: 1 }) })),
      ),
    ).toEqual({ [Q1]: entry({ selected: 2, workAt: 1 }) });
  });

  /** An entry 交卷 emptied and marked, as handInMockExamDraft leaves it. */
  const handedIn = (workAt: number): QuizQuestionProgress => ({
    elapsedSeconds: 0,
    startedAt: '',
    workAt,
    handedIn: true,
  });

  it('keeps a 交卷 on either side as every question emptied then: answers from before it do not come back, those after it stay', () => {
    // Handed in at 1_000 here, every question of the paper.
    const draft = paper(
      handInMockExamDraft(
        { [Q1]: entry({ selected: 1, workAt: 900 }) },
        [Q1, Q2, Q3],
        1_000,
      ),
    );
    // The phone never saw it: an answer from before it, and one made after it.
    const theirs = paper({
      [Q1]: entry({ selected: 2, workAt: 950 }),
      [Q2]: entry({ selected: 3, workAt: 1_200 }),
    });
    const merged = {
      [Q1]: handedIn(1_000),
      [Q2]: entry({ selected: 3, workAt: 1_200 }),
      [Q3]: handedIn(1_000),
    };
    expect(mergedPaper(desk(draft), phone(theirs))).toEqual(merged);
    expect(mergedPaper(desk(theirs), phone(draft))).toEqual(merged);
    expect(hasMockExamDraft(merged)).toBe(true);
    // Nothing changed after it: the paper stays handed in, no draft to go on with.
    const before = paper({ [Q1]: entry({ selected: 2, workAt: 950 }) });
    expect(mergeProgress(PAPER, desk(before), phone(draft))).toBe(draft);
    expect(mergeProgress(PAPER, desk(draft), phone(before))).toBe(draft);
    expect(hasMockExamDraft(JSON.parse(draft))).toBe(false);
    // Handed in on both sides: the later 交卷.
    const again = paper(handInMockExamDraft({}, [Q1, Q2, Q3], 2_000));
    expect(mergeProgress(PAPER, desk(draft), phone(again))).toBe(again);
    expect(mergeProgress(PAPER, desk(again), phone(draft))).toBe(again);
  });

  it('does not forget a 交卷 once a draft with later answers goes up over it: a third copy’s answers from before it stay cleared', () => {
    // The computer handed the paper in at 1_000; the phone answered the second question after it,
    // and its merge went up.
    const draft = paper(handInMockExamDraft({}, [Q1, Q2, Q3], 1_000));
    const cloud = mergeProgress(
      PAPER,
      phone(paper({ [Q2]: entry({ selected: 3, workAt: 1_200 }) }), 1_300),
      desk(draft, 1_100),
    )!;
    // The tablet never saw the 交卷: its answers from before it.
    const tablet: ProgressRecord = {
      ...phone(
        paper({
          [Q1]: entry({ selected: 1, workAt: 900 }),
          [Q3]: entry({ eliminatedOptions: [2], workAt: 950 }),
        }),
        960,
      ),
      writer: 'tablet',
    };
    const merged = {
      [Q1]: handedIn(1_000),
      [Q2]: entry({ selected: 3, workAt: 1_200 }),
      [Q3]: handedIn(1_000),
    };
    expect(mergedPaper(tablet, phone(cloud, 1_300))).toEqual(merged);
    expect(mergedPaper(phone(cloud, 1_300), tablet)).toEqual(merged);
  });

  it('keeps, against a 交卷 by a release that kept no draft (none on one side), only the questions the other side changed after it', () => {
    const kept = paper({
      [Q1]: entry({ selected: 1, workAt: 900 }),
      [Q2]: entry({ selected: 2, workAt: 1_100 }),
      [Q3]: entry({ visitedAt: 1_200, elapsedSeconds: 30 }),
    });
    const after = { [Q2]: entry({ selected: 2, workAt: 1_100 }) };
    expect(mergedPaper(desk(null, 1_000), phone(kept, 1_300))).toEqual(after);
    expect(mergedPaper(desk(kept, 1_300), phone(null, 1_000))).toEqual(after);
    // Nothing changed after it: the draft stays cleared.
    expect(mergeProgress(PAPER, desk(null, 2_000), phone(kept, 1_300))).toBeNull();
    expect(mergeProgress(PAPER, desk(kept, 2_100), phone(null, 2_000))).toBeNull();
  });

  it('keeps 重新開始 on one side over the other side’s answers made before it, but not after', () => {
    const restarted = paper(
      restartMockExamDraft(
        { [Q1]: entry({ selected: 1, workAt: 900 }) },
        [Q1, Q2, Q3],
        undefined,
        '2026-12-10T02:00:00.000Z',
        1_000,
      ),
    );
    // The other side kept the old answer, struck out an option and answered again since.
    const theirs = paper({
      [Q1]: entry({ selected: 1, elapsedSeconds: 70, workAt: 900 }),
      [Q2]: entry({ eliminatedOptions: [2], workAt: 950 }),
      [Q3]: entry({ selected: 0, workAt: 1_200 }),
    });
    const cleared = entry({ startedAt: '2026-12-10T02:00:00.000Z', workAt: 1_000 });
    const merged = {
      [Q1]: cleared,
      [Q2]: cleared,
      [Q3]: entry({ selected: 0, workAt: 1_200 }),
    };
    expect(mergedPaper(desk(restarted), phone(theirs))).toEqual(merged);
    expect(mergedPaper(desk(theirs), phone(restarted))).toEqual(merged);
  });

  it.each([
    [
      'kept as its handed-in draft',
      handInMockExamDraft({}, [Q1, Q2, Q3], 1_000),
      undefined,
    ],
    ['by a release that kept no draft', {}, 1_000],
  ] as const)(
    'keeps a new attempt after a 交卷 on one side, %s, over the other side’s answers made before the 交卷, but not after',
    (_, previous, clearedAt) => {
      // 交卷 at 1_000 on one side; its new attempt carries that clear and answers the third question.
      const fresh = restartMockExamDraft(
        previous,
        [Q1, Q2, Q3],
        clearedAt,
        '2026-12-10T02:00:00.000Z',
        1_500,
      );
      const attempt = paper({
        ...fresh,
        [Q3]: { ...fresh[Q3]!, selected: 0, workAt: 1_600 },
      });
      // The other side's copy: an answer from before the 交卷, as when its upload's answer was
      // lost, and one made after it.
      const theirs = paper({
        [Q1]: entry({ selected: 1, workAt: 800 }),
        [Q2]: entry({ selected: 2, workAt: 1_200 }),
      });
      const cleared = entry({ startedAt: '2026-12-10T02:00:00.000Z', workAt: 1_001 });
      const merged = {
        [Q1]: cleared,
        [Q2]: entry({ selected: 2, workAt: 1_200 }),
        [Q3]: { ...cleared, selected: 0, workAt: 1_600 },
      };
      expect(mergedPaper(desk(attempt, 1_700), phone(theirs, 1_250))).toEqual(merged);
      expect(mergedPaper(desk(theirs, 1_250), phone(attempt, 1_700))).toEqual(merged);
    },
  );

  it('gives back a normalized draft that normalizes to itself', () => {
    const merged = mergeProgress(
      PAPER,
      desk(paper({ [Q2]: entry({ selected: 1, workAt: 100 }) })),
      phone(paper({ [Q1]: entry({ selected: 2, workAt: 200 }) })),
    );
    expect(merged).not.toBeNull();
    expect(normalizeProgress(PAPER, merged)).toBe(merged);
  });

  it('keeps the cloud’s copy when the merge would be more than the server takes', () => {
    const big = (from: number) =>
      paper(
        Object.fromEntries(
          Array.from({ length: 1_500 }, (_, index) => [
            `law-114-${from + index}`,
            entry({ selected: 1, workAt: 100, startedAt: 'x'.repeat(200) }),
          ]),
        ),
      );
    const local = desk(big(0));
    const remote = phone(big(10_000));
    expect(new TextEncoder().encode(local.payload!).length).toBeLessThan(
      MAX_PROGRESS_BYTES,
    );
    expect(new TextEncoder().encode(remote.payload!).length).toBeLessThan(
      MAX_PROGRESS_BYTES,
    );
    expect(mergeProgress(PAPER, local, remote)).toBe(remote.payload);
  });

  it('gives the cloud’s copy when both are the same', () => {
    const draft = paper({ [Q1]: entry({ selected: 1, workAt: 100 }) });
    expect(mergeProgress(PAPER, desk(draft, 5), phone(draft, 9))).toBe(draft);
    expect(mergeProgress(PAPER, desk(null, 5), phone(null, 9))).toBeNull();
  });
});

describe('merging two copies of a daily set', () => {
  it('keeps the answers each device confirmed in the same set', () => {
    const local = desk(
      set({ answers: { [Q1]: right }, changedAt: { [Q1]: 200 }, startAt: 100 }),
    );
    const remote = phone(
      set({ answers: { [Q2]: wrong }, changedAt: { [Q2]: 300 }, startAt: 100 }),
    );
    expect(mergedSet(local, remote)).toMatchObject({
      answers: { [Q1]: right, [Q2]: wrong },
      changedAt: { [Q1]: 200, [Q2]: 300 },
      startAt: 100,
    });
  });

  it('keeps an answer both confirmed alike, and of two different ones the later', () => {
    const alike = mergedSet(
      desk(
        set({
          answers: { [Q1]: right },
          changedAt: { [Q1]: 500 },
          elapsedSeconds: { [Q1]: 9 },
        }),
      ),
      phone(
        set({
          answers: { [Q1]: right },
          changedAt: { [Q1]: 400 },
          elapsedSeconds: { [Q1]: 30 },
        }),
      ),
    );
    // The same work on both: the later stamp and the more seconds.
    expect(alike).toMatchObject({
      answers: { [Q1]: right },
      changedAt: { [Q1]: 500 },
      elapsedSeconds: { [Q1]: 30 },
    });
    const later = set({
      answers: { [Q1]: wrong },
      changedAt: { [Q1]: 600 },
      elapsedSeconds: { [Q1]: 5 },
    });
    const earlier = set({
      answers: { [Q1]: right },
      changedAt: { [Q1]: 400 },
      elapsedSeconds: { [Q1]: 30 },
    });
    // A changed question keeps the winner's seconds and stamp.
    expect(mergedSet(desk(later), phone(earlier))).toMatchObject({
      answers: { [Q1]: wrong },
      changedAt: { [Q1]: 600 },
      elapsedSeconds: { [Q1]: 5 },
    });
    expect(mergedSet(desk(earlier), phone(later))?.answers).toEqual({ [Q1]: wrong });
  });

  it('keeps a confirmed answer over the other copy’s later selection, unless that copy cleared the set after it', () => {
    const confirmed = set({
      answers: { [Q1]: right },
      changedAt: { [Q1]: 200 },
      startAt: 100,
    });
    const selected = set({ drafts: { [Q1]: 2 }, changedAt: { [Q1]: 500 }, startAt: 100 });
    for (const merged of [
      mergedSet(desk(confirmed), phone(selected)),
      mergedSet(desk(selected), phone(confirmed)),
    ]) {
      expect(merged).toMatchObject({ answers: { [Q1]: right }, drafts: {} });
    }
    // Redone (重做) at 300 on the other copy, a selection made at 500 since.
    const redone = set({
      drafts: { [Q1]: 2 },
      changedAt: { [Q1]: 500 },
      resetAt: 300,
      startAt: 300,
    });
    // Finished (完成練習) or abandoned (放棄) at 300, nothing done since.
    const finished = set({ resetAt: 300, startAt: 100 });
    for (const [cleared, drafts, changedAt] of [
      [redone, { [Q1]: 2 }, { [Q1]: 500 }],
      [finished, {}, undefined],
    ] as const) {
      for (const merged of [
        mergedSet(desk(confirmed), phone(cleared)),
        mergedSet(desk(cleared), phone(confirmed)),
      ]) {
        expect(merged).toMatchObject({ answers: {}, drafts, resetAt: 300 });
        expect(merged?.changedAt).toEqual(changedAt);
      }
    }
    // Confirmed after the other copy was redone: the answer stays.
    const confirmedAfter = set({
      answers: { [Q1]: right },
      changedAt: { [Q1]: 400 },
      startAt: 100,
    });
    const merged = mergedSet(desk(confirmedAfter), phone(redone));
    expect(merged).toMatchObject({
      answers: { [Q1]: right },
      drafts: {},
      resetAt: 300,
      startAt: 300,
    });
    expect(merged?.changedAt).toEqual({ [Q1]: 400 });
  });

  it('keeps the later selection and strike-outs of a question neither confirmed, as one', () => {
    const struck = set({
      drafts: { [Q1]: 1 },
      eliminated: { [Q1]: [3] },
      changedAt: { [Q1]: 300 },
    });
    const picked = set({ drafts: { [Q1]: 2 }, changedAt: { [Q1]: 200 } });
    expect(mergedSet(desk(struck), phone(picked))).toMatchObject({
      drafts: { [Q1]: 1 },
      eliminated: { [Q1]: [3] },
      changedAt: { [Q1]: 300 },
    });
    expect(mergedSet(desk(picked), phone(struck))).toMatchObject({
      drafts: { [Q1]: 1 },
      eliminated: { [Q1]: [3] },
    });
    // Equal stamps: the cloud's, strike-outs and all.
    const tie = set({
      drafts: { [Q1]: 1 },
      eliminated: { [Q1]: [3] },
      changedAt: { [Q1]: 200 },
    });
    const merged = mergedSet(desk(tie), phone(picked));
    expect(merged).toMatchObject({ drafts: { [Q1]: 2 }, eliminated: {} });
  });

  it('opens the question open on the copy saved last, the cloud’s on a tie, and keeps the larger set stamps', () => {
    const local = set({ currentIndex: 2, startAt: 100, resetAt: 50 });
    const remote = set({
      currentIndex: 1,
      startAt: 90,
      drafts: { [Q3]: 0 },
      changedAt: { [Q3]: 90 },
    });
    expect(mergedSet(desk(local, 2_000), phone(remote, 1_000))).toMatchObject({
      currentIndex: 2,
      startAt: 100,
      resetAt: 50,
      drafts: { [Q3]: 0 },
    });
    expect(mergedSet(desk(local, 1_000), phone(remote, 1_000))?.currentIndex).toBe(1);
  });

  it('merges sets saved before there were stamps question by question, the cloud’s on a tie, a confirmed answer kept', () => {
    const local = desk(set({ answers: { [Q1]: right }, drafts: { [Q2]: 1 } }));
    const remote = phone(
      set({ drafts: { [Q1]: 2, [Q2]: 3 }, eliminated: { [Q3]: [0] } }),
    );
    const merged = mergedSet(local, remote);
    expect(merged).toMatchObject({
      answers: { [Q1]: right },
      drafts: { [Q2]: 3 },
      eliminated: { [Q3]: [0] },
    });
    expect(merged).not.toHaveProperty('startAt');
    expect(merged).not.toHaveProperty('changedAt');
    expect(merged).not.toHaveProperty('resetAt');
  });

  it('keeps a set finished, abandoned or redone on one side as every question emptied then: the other copy’s work from before it goes, from after it stays', () => {
    // The phone never saw the clear: an answer and a strike-out from before it, a selection after.
    const theirs = set({
      answers: { [Q1]: right },
      drafts: { [Q2]: 1 },
      eliminated: { [Q3]: [0] },
      changedAt: { [Q1]: 900, [Q2]: 1_100, [Q3]: 950 },
      elapsedSeconds: { [Q1]: 40, [Q2]: 20, [Q3]: 9 },
      currentIndex: 2,
      startAt: 100,
    });
    for (const cleared of [
      // 完成練習 or 放棄 at 1_000.
      set({ startAt: 100, resetAt: 1_000 }),
      // 重做 at 1_000: cleared and started again.
      set({ startAt: 1_000, resetAt: 1_000 }),
    ]) {
      const kept = {
        ...JSON.parse(cleared),
        drafts: { [Q2]: 1 },
        elapsedSeconds: { [Q2]: 20 },
        changedAt: { [Q2]: 1_100 },
        currentIndex: 2,
      };
      expect(mergedSet(desk(cleared, 2_000), phone(theirs, 3_000))).toEqual(kept);
      expect(mergedSet(desk(theirs, 3_000), phone(cleared, 2_000))).toEqual(kept);
    }
  });

  it('takes the seconds and the question open of the copy cleared later, unless the other copy changed work since', () => {
    // Finished here at 1_000. The phone never saw that: it counted seconds, moved on, and selected
    // an answer of the second question before the finish, or after it.
    const finished = set({ startAt: 100, resetAt: 1_000 });
    for (const selectedAt of [900, 1_100]) {
      const theirs = set({
        startAt: 100,
        drafts: { [Q2]: 1 },
        changedAt: { [Q2]: selectedAt },
        elapsedSeconds: { [Q1]: 95, [Q2]: 30 },
        currentIndex: 2,
      });
      for (const merged of [
        mergedSet(desk(finished, 2_000), phone(theirs, 3_000)),
        mergedSet(desk(theirs, 3_000), phone(finished, 2_000)),
      ]) {
        if (selectedAt < 1_000) {
          // Nothing of the phone's outlives the finish: no seconds, the first question open.
          expect(merged).toEqual(JSON.parse(finished));
        } else {
          // The selection after it stays with its seconds; the question open is the phone's,
          // saved last.
          expect(merged).toMatchObject({
            drafts: { [Q2]: 1 },
            changedAt: { [Q2]: 1_100 },
            currentIndex: 2,
            resetAt: 1_000,
          });
          expect(merged?.elapsedSeconds).toEqual({ [Q2]: 30 });
        }
      }
    }
  });

  it('does not let a finished set’s answers come back through a third copy that never saw the finish', () => {
    // The computer finished the set at 1_000; the phone selected an answer of the second question
    // at 1_100, and its merge went up.
    const finished = set({ startAt: 100, resetAt: 1_000 });
    const answeredAfter = set({
      startAt: 100,
      drafts: { [Q2]: 1 },
      changedAt: { [Q2]: 1_100 },
    });
    const cloud = mergeProgress(
      'practice',
      phone(answeredAfter, 1_200),
      desk(finished, 1_100),
    )!;
    // The tablet never saw the finish: its answer to the first question, from before it.
    const tablet: ProgressRecord = {
      ...phone(
        set({
          startAt: 100,
          answers: { [Q1]: right },
          changedAt: { [Q1]: 900 },
          elapsedSeconds: { [Q1]: 50 },
        }),
        950,
      ),
      writer: 'tablet',
    };
    for (const merged of [
      mergedSet(tablet, phone(cloud, 1_200)),
      mergedSet(phone(cloud, 1_200), tablet),
    ]) {
      expect(merged).toMatchObject({ answers: {}, drafts: { [Q2]: 1 }, resetAt: 1_000 });
      expect(merged?.elapsedSeconds).toEqual({});
    }
  });

  it('keeps, of two different sets, the one worked on last, whole: from its start, or the last change of a question that still holds work; the cloud’s on a tie', () => {
    const older = set({
      answers: { [Q1]: right },
      changedAt: { [Q1]: 400 },
      startAt: 100,
    });
    const other = (fields: Partial<PracticeSession>) =>
      set({ id: 'daily-2', questionIds: [Q2, Q3], ...fields });
    // Drawn at 500 with no work yet, or worked on at 500 since its start.
    for (const newer of [
      other({ startAt: 500 }),
      other({ drafts: { [Q2]: 1 }, changedAt: { [Q2]: 500 }, startAt: 50 }),
      // Redone (重做) at 500: started again.
      other({ startAt: 500, resetAt: 500 }),
    ]) {
      expect(mergeProgress('practice', desk(newer), phone(older))).toBe(newer);
      expect(mergeProgress('practice', desk(older), phone(newer))).toBe(newer);
    }
    // Neither a clear nor seconds, the question open or work taken back count: finished or
    // abandoned at 900 it counts from its start, timed at length and moved on from its last work.
    for (const before of [
      other({ startAt: 300, resetAt: 900 }),
      other({
        drafts: { [Q3]: 2 },
        changedAt: { [Q2]: 800, [Q3]: 300 },
        elapsedSeconds: { [Q2]: 999, [Q3]: 999 },
        currentIndex: 1,
        startAt: 50,
      }),
    ]) {
      expect(mergeProgress('practice', desk(before), phone(older))).toBe(older);
      expect(mergeProgress('practice', desk(older), phone(before))).toBe(older);
    }
    // A tie: the cloud's.
    const tie = other({ startAt: 400 });
    expect(mergeProgress('practice', desk(tie), phone(older))).toBe(older);
    expect(mergeProgress('practice', desk(older), phone(tie))).toBe(tie);
    // The same id with other questions is another set too.
    const reordered = set({ questionIds: [Q3, Q2, Q1], startAt: 600 });
    expect(mergeProgress('practice', desk(reordered), phone(older))).toBe(reordered);
  });

  it('weighs a clear by a release that kept no cleared set, none on one side, by time: a set worked on after it stays whole, one worked on before it goes', () => {
    const before = set({ drafts: { [Q1]: 1 }, changedAt: { [Q1]: 900 }, startAt: 100 });
    const after = set({ drafts: { [Q1]: 1 }, changedAt: { [Q1]: 1_100 }, startAt: 100 });
    // Drawn after it, with no work yet: it counts from its start.
    const drawn = set({ id: 'daily-2', startAt: 1_100 });
    // Finished or abandoned after it, in this release: a clear is no work.
    const finished = set({ startAt: 100, resetAt: 1_100 });
    // Saved before there were stamps: never later than a clear.
    const unstamped = set({ drafts: { [Q1]: 1 } });
    for (const [held, kept] of [
      [before, null],
      [after, after],
      [drawn, drawn],
      [finished, null],
      [unstamped, null],
    ] as const) {
      expect(mergeProgress('practice', desk(null, 1_000), phone(held, 1_200))).toBe(kept);
      expect(mergeProgress('practice', desk(held, 1_200), phone(null, 1_000))).toBe(kept);
    }
  });

  it('gives back a normalized set that normalizes to itself, its work told apart from its stamps', () => {
    const merged = mergeProgress(
      'practice',
      desk(set({ answers: { [Q1]: right }, changedAt: { [Q1]: 200 }, startAt: 100 })),
      phone(set({ drafts: { [Q2]: 1 }, changedAt: { [Q2]: 300 }, startAt: 100 })),
    );
    expect(normalizeProgress('practice', merged)).toBe(merged);
    expect(progressWorkKey('practice', merged)).toBe(
      progressWorkKey('practice', set({ answers: { [Q1]: right }, drafts: { [Q2]: 1 } })),
    );
  });
});

describe('the change stamps of a daily set, kept compact', () => {
  it('keeps one stamp per meaning: no question stamp at or before the clear, no stamp that is none', () => {
    const stored = JSON.parse(
      set({
        drafts: { [Q3]: 1 },
        changedAt: { [Q1]: 900, [Q2]: 1_000, [Q3]: 1_100 },
        resetAt: 1_000,
        startAt: 100,
      }),
    ) as PracticeSession;
    expect(stored.changedAt).toEqual({ [Q3]: 1_100 });
    expect([stored.startAt, stored.resetAt]).toEqual([100, 1_000]);
    // A stamp that is no stamp, and the retired workAt, are left out.
    const odd = JSON.parse(
      normalizeProgress(
        'practice',
        JSON.stringify({
          ...JSON.parse(set()),
          startAt: -1,
          resetAt: 1.5,
          changedAt: { [Q1]: '5' },
          workAt: 700,
        }),
      )!,
    );
    expect(odd).not.toHaveProperty('startAt');
    expect(odd).not.toHaveProperty('resetAt');
    expect(odd).not.toHaveProperty('changedAt');
    expect(odd).not.toHaveProperty('workAt');
  });

  it('clears a set with one stamp, not one per question, and merges it into no stamp at or before it', () => {
    const answered = JSON.parse(
      set({
        answers: { [Q1]: right },
        drafts: { [Q2]: 2 },
        changedAt: { [Q1]: 900, [Q2]: 950 },
        startAt: 100,
      }),
    ) as PracticeSession;
    const finished = resetPracticeAnswers(answered, 1_000);
    expect(finished).not.toHaveProperty('changedAt');
    expect(finished).toMatchObject({ startAt: 100, resetAt: 1_000 });
    const redone = redoPracticeSet(answered, 1_000);
    expect(redone).not.toHaveProperty('changedAt');
    expect(redone).toMatchObject({ startAt: 1_000, resetAt: 1_000 });
    const merged = mergedSet(desk(set(finished), 2_000), phone(set(answered), 1_500));
    expect(merged).toEqual(finished);
  });
});

/** A browser's storage holding these values. */
const storageWith = (values: Record<string, string>): Storage => {
  const map = new Map(Object.entries(values));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    key: (index) => [...map.keys()][index] ?? null,
  };
};

describe('the change stamps of a draft', () => {
  it('tells every draft that holds no change stamps by one key, whatever its work', () => {
    expect(progressStampKey(PAPER, paper({ [Q1]: entry({ selected: 1 }) }))).toBe(
      unstampedProgressKey(PAPER),
    );
    expect(progressStampKey(PAPER, paper({ [Q2]: entry({ visitedAt: 5 }) }))).toBe(
      unstampedProgressKey(PAPER),
    );
    expect(
      progressStampKey(PAPER, paper({ [Q1]: entry({ selected: 1, workAt: 5 }) })),
    ).not.toBe(unstampedProgressKey(PAPER));
    expect(progressStampKey('practice', set({ answers: { [Q1]: right } }))).toBe(
      unstampedProgressKey('practice'),
    );
    expect(progressStampKey('practice', set({ startAt: 5 }))).not.toBe(
      unstampedProgressKey('practice'),
    );
    expect(unstampedProgressKey('practice')).not.toBe(unstampedProgressKey(PAPER));
  });
});

describe('work that takes the place of this browser’s copy', () => {
  /** This browser's journal, of the account its drafts belong to. */
  const journal = (records: Record<string, ProgressRecord>) => ({
    [PROGRESS_OWNER_KEY]: 'user',
    [PROGRESS_JOURNAL_KEY + 'user']: JSON.stringify(records),
  });

  it('reads this browser’s copy of a record from the journal of the account its drafts belong to', () => {
    const handedIn = phone(null, 7_000);
    expect(readOwnProgress(PAPER, storageWith(journal({ [PAPER]: handedIn })))).toEqual(
      handedIn,
    );
    expect(
      readOwnProgress('practice', storageWith(journal({ [PAPER]: handedIn }))),
    ).toBeUndefined();
    // Another account's journal holds no copy of this browser's drafts.
    expect(
      readOwnProgress(
        PAPER,
        storageWith({
          [PROGRESS_JOURNAL_KEY + 'user']: JSON.stringify({ [PAPER]: handedIn }),
        }),
      ),
    ).toBeUndefined();
    // Storage that cannot be read holds none.
    const denied = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
    } as unknown as Storage;
    expect(readOwnProgress(PAPER, denied)).toBeUndefined();
  });

  it('starts a new daily set after the set it replaces and after this browser’s copy, cleared or not, whatever the clocks say', () => {
    const drawn = JSON.parse(set({ id: 'daily-2', startAt: 1_000 })) as PracticeSession;
    // Nothing here to follow: the set keeps its own start.
    expect(stampNewPracticeSet(drawn, storageWith({}))).toBe(drawn);
    // The set it replaces was changed by a clock ahead of this one.
    const replaced = set({
      answers: { [Q1]: right },
      changedAt: { [Q1]: 5_000 },
      startAt: 4_000,
    });
    expect(
      stampNewPracticeSet(
        drawn,
        storageWith({ [PRACTICE_SESSION_STORAGE_KEY]: replaced }),
      ).startAt,
    ).toBe(5_001);
    // Finished there, kept cleared: its clear counts too.
    expect(
      stampNewPracticeSet(
        drawn,
        storageWith({
          [PRACTICE_SESSION_STORAGE_KEY]: set({ startAt: 4_000, resetAt: 6_500 }),
        }),
      ).startAt,
    ).toBe(6_501);
    // This browser's copy, here a set finished by a release that kept none, on such a device.
    expect(
      stampNewPracticeSet(drawn, storageWith(journal({ practice: phone(null, 7_000) }))),
    ).toEqual({ ...drawn, startAt: 7_001 });
    // Or a set: its version, which every stamp in it is at most.
    expect(
      stampNewPracticeSet(
        drawn,
        storageWith({
          ...journal({ practice: phone(replaced, 6_000) }),
          [PRACTICE_SESSION_STORAGE_KEY]: replaced,
        }),
      ).startAt,
    ).toBe(6_001);
    // A set started after both keeps its own start.
    const later = { ...drawn, startAt: 9_000 };
    expect(
      stampNewPracticeSet(later, storageWith(journal({ practice: phone(null, 7_000) }))),
    ).toBe(later);
  });
});
