import { describe, expect, it } from 'vitest';
import {
  parseStoredQuizProgress,
  QUIZ_PROGRESS_STORAGE_KEY,
  quizProgressReducer,
  writeQuizProgress,
} from './mock-exam-progress';
import { readStoredValue } from '@/lib/storage';
import type { Question, SubjectId } from '@/lib/types';
import {
  addMockExamTime,
  buildMockExamPapers,
  countMockExamBlanks,
  createMockExamAttempt,
  getMockExamAttempts,
  getMockExamQuestions,
  getMockExamScore,
  handInMockExamDraft,
  hasMockExamDraft,
  listMockExamDrafts,
  mockExamHandedInAt,
  mockExamHref,
  mockExamQuestionId,
  mockExamScope,
  mockExamSubmitWarning,
  isMockExamStarted,
  restartMockExamDraft,
  startMockExamDraft,
  summarizeMockExamDraft,
  touchMockExamQuestion,
} from './mock-exam';

function question(
  subject: SubjectId,
  year: number,
  number: number,
  { written = false, allCredit = false } = {},
): Question {
  return {
    id: written
      ? `${subject}-${year}-written-${String(number).padStart(2, '0')}`
      : mockExamQuestionId(subject, year, number),
    ...(written ? { format: 'written' as const } : {}),
    subject,
    year,
    questionNumber: number,
    topic: '建築法',
    primaryCategory: '建築法',
    tags: [],
    text: `第 ${number} 題`,
    content: [{ kind: 'text', text: `第 ${number} 題` }],
    options: written ? [] : ['甲', '乙', '丙', '丁'],
    answerKey: written
      ? { kind: 'written' }
      : allCredit
        ? { kind: 'all-credit' }
        : { kind: 'accepted', options: [0] },
    source: { kind: 'sample' },
  };
}

describe('mock exam papers', () => {
  it('lists every paper with multiple-choice questions, newest first within each subject', () => {
    const papers = buildMockExamPapers([
      question('env', 113, 1),
      question('env', 113, 2, { written: true }),
      question('env', 113, 1, { written: true }),
      question('law', 113, 1),
      question('law', 114, 2),
      question('law', 114, 1),
      // Essays alone are not a paper the mock exam can score.
      question('structure', 114, 1, { written: true }),
    ]);

    expect(papers).toEqual([
      {
        subject: 'law',
        year: 114,
        questionCount: 2,
        writtenCount: 0,
        firstWrittenId: null,
      },
      {
        subject: 'law',
        year: 113,
        questionCount: 1,
        writtenCount: 0,
        firstWrittenId: null,
      },
      {
        subject: 'env',
        year: 113,
        questionCount: 1,
        writtenCount: 2,
        firstWrittenId: 'env-113-written-01',
      },
    ]);
  });

  it('answers only the multiple-choice questions, in their original order', () => {
    const questions = [
      question('law', 114, 3),
      question('law', 114, 1, { written: true }),
      question('law', 114, 1),
      question('law', 113, 2),
      question('law', 114, 2),
    ];

    expect(getMockExamQuestions(questions, 'law', 114).map((item) => item.id)).toEqual([
      'law-114-01',
      'law-114-02',
      'law-114-03',
    ]);
  });

  it('builds links that keep the paper and the place in it', () => {
    expect(mockExamHref({ subject: 'law' })).toBe('/practice/mock-exam?subject=law');
    expect(mockExamHref({ subject: 'env', year: 113, q: 12 })).toBe(
      '/practice/mock-exam?subject=env&year=113&q=12',
    );
    expect(mockExamHref({ subject: 'env', year: 113, result: 'attempt-1' })).toBe(
      '/practice/mock-exam?subject=env&year=113&result=attempt-1',
    );
  });

  it('keeps the draft key the original 歷屆試題討論版 used for the paper', () => {
    expect(mockExamScope('law', 114)).toBe('paper:law:114');
  });
});

describe('mock exam drafts', () => {
  const ids = [1, 2, 3, 4].map((number) => mockExamQuestionId('law', 114, number));

  it('resumes at the first unanswered question, or the last when all are answered', () => {
    const started = startMockExamDraft(ids[0], '2026-10-01T00:00:00.000Z');
    expect(summarizeMockExamDraft(started, ids)).toEqual({
      answered: 0,
      total: 4,
      resumeIndex: 0,
      elapsedSeconds: 0,
    });

    const answered = {
      [ids[0]]: { selected: 1, elapsedSeconds: 30, startedAt: 'a' },
      [ids[1]]: { elapsedSeconds: 5, startedAt: 'b' },
      [ids[2]]: { selected: 0, elapsedSeconds: 10, startedAt: 'c' },
    };
    expect(summarizeMockExamDraft(answered, ids)).toMatchObject({
      answered: 2,
      resumeIndex: 1,
      elapsedSeconds: 45,
    });

    const finished = Object.fromEntries(
      ids.map((id) => [id, { selected: 0, elapsedSeconds: 1, startedAt: 'a' }]),
    );
    expect(summarizeMockExamDraft(finished, ids).resumeIndex).toBe(3);
  });

  it('adds counted seconds to a question, opening it when needed', () => {
    const started = startMockExamDraft(ids[0], 'start');
    const timed = addMockExamTime(started, ids[0], 4, 'later');
    expect(timed[ids[0]]).toMatchObject({ elapsedSeconds: 4, startedAt: 'start' });
    expect(addMockExamTime(timed, ids[1], 2, 'later')[ids[1]]).toMatchObject({
      elapsedSeconds: 2,
      startedAt: 'later',
    });
    expect(addMockExamTime(timed, ids[1], 0)).toBe(timed);
  });

  it('lists saved drafts of known papers, most recently active first', () => {
    window.localStorage.clear();
    writeQuizProgress(mockExamScope('law', 114), {
      'law-114-01': {
        selected: 0,
        elapsedSeconds: 3,
        startedAt: '2026-10-01T00:00:00.000Z',
      },
      'law-114-02': { elapsedSeconds: 1, startedAt: '2026-10-03T00:00:00.000Z' },
    });
    writeQuizProgress(mockExamScope('env', 113), {
      'env-113-01': {
        selected: 1,
        elapsedSeconds: 3,
        startedAt: '2026-10-02T00:00:00.000Z',
      },
    });
    // A paper the bank no longer has, and a random set, are not paper drafts.
    writeQuizProgress(mockExamScope('law', 99), {
      'law-099-01': { elapsedSeconds: 3, startedAt: '2026-10-09T00:00:00.000Z' },
    });
    writeQuizProgress('random:set:law-114-01', {
      'law-114-01': { elapsedSeconds: 3, startedAt: '2026-10-09T00:00:00.000Z' },
    });
    // Only shown, never answered: the original page opened drafts like this.
    writeQuizProgress(mockExamScope('env', 114), {
      'env-114-01': { elapsedSeconds: 30, startedAt: '2026-10-09T00:00:00.000Z' },
    });
    const papers = [
      { subject: 'law' as const, year: 114, questionCount: 80 },
      { subject: 'env' as const, year: 113, questionCount: 40 },
      { subject: 'env' as const, year: 114, questionCount: 40 },
    ];

    const drafts = listMockExamDrafts(readStoredValue(QUIZ_PROGRESS_STORAGE_KEY), papers);

    expect(
      drafts.map(({ paper, answered, total, resumeIndex }) => [
        `${paper.subject}-${paper.year}`,
        answered,
        total,
        resumeIndex,
      ]),
    ).toEqual([
      ['law-114', 1, 80, 1],
      ['env-113', 1, 40, 1],
    ]);
    expect(listMockExamDrafts(null, papers)).toEqual([]);
  });
});

describe('mock exam draft order', () => {
  it('lists the paper changed last first, not the one opened last', () => {
    window.localStorage.clear();
    // law 114 was opened first but answered again just now.
    writeQuizProgress(mockExamScope('law', 114), {
      'law-114-01': {
        selected: 0,
        elapsedSeconds: 3,
        startedAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-05T00:00:00.000Z',
      },
    });
    writeQuizProgress(mockExamScope('law', 113), {
      'law-113-01': {
        selected: 0,
        elapsedSeconds: 3,
        startedAt: '2026-10-04T00:00:00.000Z',
      },
    });
    const papers = [
      { subject: 'law' as const, year: 114, questionCount: 80 },
      { subject: 'law' as const, year: 113, questionCount: 80 },
    ];

    expect(
      listMockExamDrafts(readStoredValue(QUIZ_PROGRESS_STORAGE_KEY), papers).map(
        ({ paper }) => paper.year,
      ),
    ).toEqual([114, 113]);
  });

  it('stamps changed questions and counted time', () => {
    const started = startMockExamDraft('law-114-01', 'start');
    expect(
      touchMockExamQuestion(started, 'law-114-01', 'now', 5_000)['law-114-01'],
    ).toEqual({
      elapsedSeconds: 0,
      startedAt: 'start',
      updatedAt: 'now',
      workAt: 5_000,
    });
    expect(touchMockExamQuestion(started, 'law-114-02', 'now')).toBe(started);
    expect(addMockExamTime(started, 'law-114-01', 2)['law-114-01']?.updatedAt).toEqual(
      expect.any(String),
    );
  });

  it('stamps each change of a question’s work after its previous stamp, even with the clock behind', () => {
    const answered = touchMockExamQuestion(
      quizProgressReducer(startMockExamDraft('law-114-01', 'start'), {
        type: 'select-answer',
        questionId: 'law-114-01',
        selected: 1,
        startedAt: 'start',
      }),
      'law-114-01',
      'now',
      9_000,
    );
    expect(answered['law-114-01']?.workAt).toBe(9_000);
    // Another device's later stamp came in with a merge; this clock is ten minutes behind.
    const behind = touchMockExamQuestion(answered, 'law-114-01', 'now', 9_000 - 600_000);
    expect(behind['law-114-01']?.workAt).toBe(9_001);
    expect(
      touchMockExamQuestion(behind, 'law-114-01', 'now', 20_000)['law-114-01']?.workAt,
    ).toBe(20_000);
    // A stamp that is no change stamp counts as none.
    const odd = { 'law-114-01': { elapsedSeconds: 0, startedAt: 'start', workAt: -1 } };
    expect(touchMockExamQuestion(odd, 'law-114-01', 'now', 7)['law-114-01']?.workAt).toBe(
      7,
    );
  });

  it('never stamps work for starting a paper, opening a question or counted time', () => {
    const started = startMockExamDraft('law-114-01', 'start');
    expect(started['law-114-01']).not.toHaveProperty('workAt');
    const visited = quizProgressReducer(started, {
      type: 'visit-question',
      questionId: 'law-114-02',
      startedAt: 'start',
    });
    expect(visited['law-114-02']).not.toHaveProperty('workAt');
    expect(addMockExamTime(visited, 'law-114-03', 4)['law-114-03']).not.toHaveProperty(
      'workAt',
    );
    const answered = touchMockExamQuestion(visited, 'law-114-01', 'now', 5_000);
    expect(addMockExamTime(answered, 'law-114-01', 4)['law-114-01']?.workAt).toBe(5_000);
  });

  it('clears, starting again over answers, every question of the paper as one change after the old ones', () => {
    const ids = ['law-114-01', 'law-114-02', 'law-114-03'];
    const previous = {
      'law-114-02': {
        selected: 2,
        elapsedSeconds: 30,
        startedAt: 'old',
        visitedAt: 4,
        workAt: 50_000,
      },
      // A question the paper no longer has is cleared too.
      'law-114-09': {
        eliminatedOptions: [1],
        elapsedSeconds: 5,
        startedAt: 'old',
        workAt: 7_000,
      },
    };
    // This clock is behind the old stamp: the clear still comes after it.
    const cleared = { elapsedSeconds: 0, startedAt: 'now', workAt: 50_001 };
    const restarted = restartMockExamDraft(previous, ids, undefined, 'now', 10_000);
    expect(restarted).toEqual({
      'law-114-01': cleared,
      'law-114-02': cleared,
      'law-114-03': cleared,
      'law-114-09': cleared,
    });
    expect(isMockExamStarted(restarted)).toBe(false);
    expect(summarizeMockExamDraft(restarted, ids)).toMatchObject({
      answered: 0,
      resumeIndex: 0,
      elapsedSeconds: 0,
    });
    expect(
      restartMockExamDraft(previous, ids, undefined, 'now', 90_000)['law-114-03']?.workAt,
    ).toBe(90_000);
  });

  it('stamps nothing, starting again over a draft without answers, and keeps the stamps of earlier changes', () => {
    const ids = ['law-114-01', 'law-114-02'];
    expect(restartMockExamDraft({}, ids, undefined, 'now', 10_000)).toEqual(
      startMockExamDraft('law-114-01', 'now'),
    );
    // Only opened and timed: the new draft 開始作答 always gave.
    const opened = {
      'law-114-02': { elapsedSeconds: 40, startedAt: 'old', visitedAt: 3 },
    };
    expect(restartMockExamDraft(opened, ids, undefined, 'now', 10_000)).toEqual({
      'law-114-01': { elapsedSeconds: 0, startedAt: 'now' },
    });
    // An answer taken back, or cleared by an earlier 重新開始, keeps its stamp.
    const takenBack = {
      'law-114-01': { elapsedSeconds: 3, startedAt: 'old', workAt: 6_000 },
      'law-114-02': { elapsedSeconds: 8, startedAt: 'old', visitedAt: 2, workAt: 8_000 },
    };
    expect(restartMockExamDraft(takenBack, ids, undefined, 'now', 10_000)).toEqual({
      'law-114-01': { elapsedSeconds: 0, startedAt: 'now', workAt: 6_000 },
      'law-114-02': { elapsedSeconds: 0, startedAt: 'now', workAt: 8_000 },
    });
    expect(restartMockExamDraft(takenBack, [], undefined, 'now', 10_000)).toEqual({});
  });

  it('carries 交卷 into a draft started again over the cleared copy: every question cleared just after it', () => {
    const ids = ['law-114-01', 'law-114-02', 'law-114-03'];
    // This browser's copy was cleared at 50_000, by a clock ahead of this one.
    const cleared = { elapsedSeconds: 0, startedAt: 'now', workAt: 50_001 };
    const restarted = restartMockExamDraft({}, ids, 50_000, 'now', 10_000);
    expect(restarted).toEqual({
      'law-114-01': cleared,
      'law-114-02': cleared,
      'law-114-03': cleared,
    });
    expect(isMockExamStarted(restarted)).toBe(false);
    expect(summarizeMockExamDraft(restarted, ids)).toMatchObject({
      answered: 0,
      resumeIndex: 0,
      elapsedSeconds: 0,
    });
    // Just after the 交卷, not now: another device's answers made since it still win a merge.
    expect(
      restartMockExamDraft({}, ids, 50_000, 'now', 90_000)['law-114-02']?.workAt,
    ).toBe(50_001);
    // A question whose work changed after it keeps its own later stamp.
    const later = {
      'law-114-02': { elapsedSeconds: 3, startedAt: 'old', workAt: 60_000 },
    };
    expect(restartMockExamDraft(later, ids, 50_000, 'now', 10_000)['law-114-02']).toEqual(
      {
        ...cleared,
        workAt: 60_000,
      },
    );
    // Answers on the new draft follow the clear, though this clock is behind it.
    const answered = touchMockExamQuestion(
      quizProgressReducer(restarted, {
        type: 'select-answer',
        questionId: 'law-114-01',
        selected: 2,
        startedAt: 'now',
      }),
      'law-114-01',
      'later',
      10_000,
    );
    expect(answered['law-114-01']).toMatchObject({ selected: 2, workAt: 50_002 });
    // Over answers, clearing them comes after the 交卷 too.
    const answeredBefore = {
      'law-114-01': { selected: 1, elapsedSeconds: 3, startedAt: 'old', workAt: 7_000 },
    };
    expect(
      restartMockExamDraft(answeredBefore, ids, 50_000, 'now', 10_000)['law-114-03']
        ?.workAt,
    ).toBe(50_001);
  });
});

describe('mock exam 交卷', () => {
  const ids = ['law-114-01', 'law-114-02', 'law-114-03'];
  const handedIn = (workAt: number) => ({
    elapsedSeconds: 0,
    startedAt: '',
    workAt,
    handedIn: true as const,
  });

  it('empties every question as one change after every stamp held, and marks it handed in', () => {
    const previous = {
      'law-114-01': {
        selected: 2,
        elapsedSeconds: 30,
        startedAt: 'old',
        updatedAt: 'then',
        visitedAt: 4,
        workAt: 50_000,
      },
      // A question the paper no longer has is emptied too.
      'law-114-09': { eliminatedOptions: [1], elapsedSeconds: 5, startedAt: 'old' },
    };
    // This clock is behind the stamp held: the 交卷 still comes after it.
    const draft = handInMockExamDraft(previous, ids, 10_000);
    expect(draft).toEqual({
      'law-114-01': handedIn(50_001),
      'law-114-02': handedIn(50_001),
      'law-114-03': handedIn(50_001),
      'law-114-09': handedIn(50_001),
    });
    expect(handInMockExamDraft(previous, ids, 90_000)['law-114-02']?.workAt).toBe(90_000);
    // Handed in, it is no draft to go on with, nor a paper in progress.
    expect(hasMockExamDraft(draft)).toBe(false);
    expect(isMockExamStarted(draft)).toBe(false);
    expect(mockExamHandedInAt(draft)).toBe(50_001);
    expect(mockExamHandedInAt(previous)).toBe(0);
    window.localStorage.clear();
    writeQuizProgress(mockExamScope('law', 114), draft);
    expect(
      listMockExamDrafts(readStoredValue(QUIZ_PROGRESS_STORAGE_KEY), [
        { subject: 'law', year: 114, questionCount: 3 },
      ]),
    ).toEqual([]);
  });

  it('counts an entry 交卷 emptied as none: it opens afresh, after the 交卷', () => {
    const draft = handInMockExamDraft({}, ids, 50_000);
    const opened = quizProgressReducer(draft, {
      type: 'visit-question',
      questionId: 'law-114-02',
      startedAt: 'now',
    });
    expect(opened['law-114-02']).toEqual({
      elapsedSeconds: 0,
      startedAt: 'now',
      workAt: 50_000,
    });
    expect(hasMockExamDraft(opened)).toBe(true);
    // Answering one comes after the 交卷, though this clock is behind it.
    const answered = touchMockExamQuestion(
      quizProgressReducer(draft, {
        type: 'select-answer',
        questionId: 'law-114-01',
        selected: 3,
        startedAt: 'now',
      }),
      'law-114-01',
      'later',
      10_000,
    );
    expect(answered['law-114-01']).toMatchObject({ selected: 3, workAt: 50_001 });
    expect(answered['law-114-01']).not.toHaveProperty('handedIn');
    expect(isMockExamStarted(answered)).toBe(true);
    // Counted time opens it too, with no time from before.
    expect(addMockExamTime(draft, 'law-114-03', 4, 'now')['law-114-03']).toMatchObject({
      elapsedSeconds: 4,
      startedAt: 'now',
      workAt: 50_000,
    });
    // The attempt handed in next holds only what came after: no answer, time or start before.
    const attempt = createMockExamAttempt(
      ids.map((_, index) => question('law', 114, index + 1)),
      {
        ...draft,
        'law-114-01': {
          selected: 0,
          elapsedSeconds: 7,
          startedAt: '2026-10-05T00:00:00.000Z',
          workAt: 50_001,
        },
      },
    );
    expect(attempt).toMatchObject({
      answers: { 'law-114-01': 0 },
      startedAt: '2026-10-05T00:00:00.000Z',
      elapsedSeconds: 7,
      correctCount: 1,
      unansweredCount: 2,
    });
  });

  it('starts again just after the 交卷 its marked entries tell, whatever this clock says', () => {
    const draft = handInMockExamDraft({}, ids, 50_000);
    const cleared = { elapsedSeconds: 0, startedAt: 'now', workAt: 50_001 };
    const restarted = restartMockExamDraft(draft, ids, undefined, 'now', 10_000);
    expect(restarted).toEqual({
      'law-114-01': cleared,
      'law-114-02': cleared,
      'law-114-03': cleared,
    });
    expect(hasMockExamDraft(restarted)).toBe(true);
    expect(mockExamHandedInAt(restarted)).toBe(0);
    // A later 交卷 by a release that kept no handed-in draft is the one that counts.
    expect(
      restartMockExamDraft(draft, ids, 70_000, 'now', 10_000)['law-114-02']?.workAt,
    ).toBe(70_001);
    // Answers made after the 交卷 here are cleared as one change after them.
    const answered = {
      ...draft,
      'law-114-02': { selected: 1, elapsedSeconds: 3, startedAt: 'old', workAt: 50_004 },
    };
    expect(restartMockExamDraft(answered, ids, undefined, 'now', 10_000)).toEqual({
      'law-114-01': { ...cleared, workAt: 50_005 },
      'law-114-02': { ...cleared, workAt: 50_005 },
      'law-114-03': { ...cleared, workAt: 50_005 },
    });
  });
});

describe('mock exam results', () => {
  const questions = [
    question('law', 114, 1),
    question('law', 114, 2),
    question('law', 114, 3),
    question('law', 114, 4, { allCredit: true }),
  ];

  it('records the paper like the original 歷屆試題討論版, 一律給分 included', () => {
    const attempt = createMockExamAttempt(questions, {
      'law-114-01': {
        selected: 0,
        elapsedSeconds: 20,
        startedAt: '2026-10-02T00:00:00.000Z',
      },
      'law-114-02': {
        selected: 2,
        elapsedSeconds: 15,
        startedAt: '2026-10-01T00:00:00.000Z',
      },
      'law-114-03': { elapsedSeconds: 5, startedAt: '2026-10-03T00:00:00.000Z' },
    });

    expect(attempt).toMatchObject({
      mode: 'paper',
      subject: 'law',
      year: 114,
      questionIds: ['law-114-01', 'law-114-02', 'law-114-03', 'law-114-04'],
      answers: { 'law-114-01': 0, 'law-114-02': 2 },
      startedAt: '2026-10-01T00:00:00.000Z',
      elapsedSeconds: 40,
      correctCount: 2,
      wrongCount: 1,
      unansweredCount: 1,
    });
    expect(getMockExamScore(attempt, 'law')).toEqual({ score: 2.5, maximumScore: 100 });
    expect(getMockExamScore({ correctCount: 40 }, 'env')).toEqual({
      score: 60,
      maximumScore: 60,
    });
  });

  it('finds the saved results of one paper, newest first', () => {
    const base = createMockExamAttempt(questions, {});
    const attempts = [
      { ...base, id: 'old', submittedAt: '2026-10-01T00:00:00.000Z' },
      { ...base, id: 'other-year', year: 113, submittedAt: '2026-10-05T00:00:00.000Z' },
      { ...base, id: 'new', submittedAt: '2026-10-03T00:00:00.000Z' },
    ];

    expect(getMockExamAttempts(attempts, 'law', 114).map((item) => item.id)).toEqual([
      'new',
      'old',
    ]);
  });

  it('says which blank questions still score before 交卷', () => {
    const progress = { 'law-114-01': { selected: 0, elapsedSeconds: 1, startedAt: 'a' } };
    expect(mockExamSubmitWarning(questions.slice(0, 3), progress)).toBe(
      '還有 2 題未作答，未作答的題目不給分。',
    );
    expect(mockExamSubmitWarning(questions, progress)).toBe(
      '還有 3 題未作答，其中 1 題一律給分仍會計分，其餘不給分。',
    );
    expect(mockExamSubmitWarning([questions[3]], {})).toBe(
      '還有 1 題未作答，這一題一律給分，仍會計分。',
    );
    expect(mockExamSubmitWarning(questions.slice(0, 1), progress)).toBeNull();
  });

  it('still opens a draft saved with the retired 待檢查 marks, which no longer count', () => {
    const scope = mockExamScope('law', 114);
    const startedAt = '2026-10-20T00:00:00.000Z';
    const raw = JSON.stringify({
      version: 2,
      scopes: {
        [scope]: {
          'law-114-01': { selected: 1, review: true, elapsedSeconds: 5, startedAt },
          'law-114-02': { review: true, elapsedSeconds: 0, startedAt },
        },
      },
    });
    const draft = parseStoredQuizProgress(raw)[scope];
    expect(Object.keys(draft)).toEqual(['law-114-01', 'law-114-02']);
    expect(draft['law-114-01']?.selected).toBe(1);
    // A leftover mark alone is not a paper in progress.
    expect(isMockExamStarted({ 'law-114-02': draft['law-114-02'] })).toBe(false);
  });

  it('counts the blanks of a record, telling 一律給分 apart', () => {
    const attempt = createMockExamAttempt(questions, {
      'law-114-01': { selected: 0, elapsedSeconds: 1, startedAt: 'a' },
    });
    expect(countMockExamBlanks(attempt)).toEqual({ blank: 3, free: 1 });
  });
});
