import {
  isHandedIn,
  paperProgressScope,
  parseStoredQuizProgress,
  quizProgressReducer,
  type QuizProgressByQuestion,
} from './mock-exam-progress';
import { isChangeStamp, nextChangeStamp, readChangeStamp } from './change-stamps';
import { calculateScore, createAttempt, getSubjectScoreConfig } from '@/lib/study';
import type { Question, QuizAttempt, SubjectId } from '@/lib/types';
import { subjects } from '@/question-bank/catalog';
import { practiceMockExamPage } from './practice-pages';

export const MOCK_EXAM_PATH = practiceMockExamPage.href;

/** One past paper as the setup lists it; built at build time, so no bank ships with it. */
export interface MockExamPaper {
  subject: SubjectId;
  year: number;
  /** Multiple-choice questions, the only ones answered and scored. */
  questionCount: number;
  writtenCount: number;
  /** Opens the paper's essay questions in 歷屆試題討論版. */
  firstWrittenId: string | null;
}

/** What a draft needs of its paper. */
export type MockExamPaperRef = Pick<MockExamPaper, 'subject' | 'year' | 'questionCount'>;

type PaperSource = Pick<
  Question,
  'id' | 'format' | 'subject' | 'year' | 'questionNumber'
>;

/** Every paper with multiple-choice questions, in catalog order and newest year first. */
export function buildMockExamPapers(questions: readonly PaperSource[]): MockExamPaper[] {
  const papers = new Map<string, MockExamPaper & { firstWrittenNumber: number }>();
  questions.forEach((question) => {
    const key = `${question.subject}:${question.year}`;
    const paper = papers.get(key) ?? {
      subject: question.subject,
      year: question.year,
      questionCount: 0,
      writtenCount: 0,
      firstWrittenId: null,
      firstWrittenNumber: Infinity,
    };
    if (question.format === 'written') {
      paper.writtenCount += 1;
      if (question.questionNumber < paper.firstWrittenNumber) {
        paper.firstWrittenNumber = question.questionNumber;
        paper.firstWrittenId = question.id;
      }
    } else {
      paper.questionCount += 1;
    }
    papers.set(key, paper);
  });
  const order = subjects.map((subject) => subject.id as SubjectId);
  return [...papers.values()]
    .filter((paper) => paper.questionCount > 0)
    .sort(
      (left, right) =>
        order.indexOf(left.subject) - order.indexOf(right.subject) ||
        right.year - left.year,
    )
    .map(({ subject, year, questionCount, writtenCount, firstWrittenId }) => ({
      subject,
      year,
      questionCount,
      writtenCount,
      firstWrittenId,
    }));
}

export function findMockExamPaper(
  papers: readonly MockExamPaper[],
  subject: SubjectId,
  year: number,
) {
  return papers.find((paper) => paper.subject === subject && paper.year === year);
}

interface MockExamLocation {
  subject: SubjectId;
  year?: number;
  /** 1-based position in the paper. */
  q?: number;
  result?: string;
}

export function mockExamHref({ subject, year, q, result }: MockExamLocation) {
  const query = new URLSearchParams({ subject });
  if (year !== undefined) query.set('year', String(year));
  if (q !== undefined) query.set('q', String(q));
  if (result !== undefined) query.set('result', result);
  return `${MOCK_EXAM_PATH}?${query.toString()}`;
}

/** The draft key the original 歷屆試題討論版 used, so a paper keeps one draft whichever page opens it. */
export function mockExamScope(subject: SubjectId, year: number) {
  return paperProgressScope(subject, year);
}

/** The paper's multiple-choice questions in their original order. */
export function getMockExamQuestions(
  questions: readonly Question[],
  subject: SubjectId,
  year: number,
) {
  return questions
    .filter(
      (question) =>
        question.subject === subject &&
        question.year === year &&
        question.format !== 'written' &&
        question.answerKey.kind !== 'written',
    )
    .sort((left, right) => left.questionNumber - right.questionNumber);
}

/** The id a paper question has; papers are numbered 1..n without gaps. */
export function mockExamQuestionId(subject: SubjectId, year: number, number: number) {
  return `${subject}-${year}-${String(number).padStart(2, '0')}`;
}

/** A draft to go on with: an entry 交卷 did not empty (see handInMockExamDraft). */
export function hasMockExamDraft(progress: QuizProgressByQuestion) {
  return Object.values(progress).some((item) => item !== undefined && !isHandedIn(item));
}

/**
 * A draft someone has worked on: an answer or a struck-out option. The original
 * 歷屆試題討論版 opened a draft just by showing a question, so merely reading a paper there
 * does not make it a paper in progress. An entry 交卷 emptied holds neither.
 */
export function isMockExamStarted(progress: QuizProgressByQuestion) {
  return Object.values(progress).some(
    (item) =>
      !isHandedIn(item) &&
      (item?.selected !== undefined || Boolean(item?.eliminatedOptions?.length)),
  );
}

export interface MockExamDraftSummary {
  answered: number;
  total: number;
  /** Last opened question; older drafts fall back to the first unanswered question. */
  resumeIndex: number;
  elapsedSeconds: number;
}

export function summarizeMockExamDraft(
  progress: QuizProgressByQuestion,
  questionIds: readonly string[],
): MockExamDraftSummary {
  const answered = questionIds.filter(
    (id) => progress[id]?.selected !== undefined,
  ).length;
  const firstOpen = questionIds.findIndex((id) => progress[id]?.selected === undefined);
  let resumeIndex = firstOpen < 0 ? Math.max(0, questionIds.length - 1) : firstOpen;
  let lastVisit = -1;
  questionIds.forEach((id, index) => {
    const visited = progress[id]?.visitedAt;
    if (typeof visited === 'number' && Number.isSafeInteger(visited) && visited > lastVisit) {
      lastVisit = visited;
      resumeIndex = index;
    }
  });
  return {
    answered,
    total: questionIds.length,
    resumeIndex,
    elapsedSeconds: questionIds.reduce(
      (total, id) => total + Math.max(0, progress[id]?.elapsedSeconds ?? 0),
      0,
    ),
  };
}

export interface MockExamDraft<
  Paper extends MockExamPaperRef = MockExamPaper,
> extends MockExamDraftSummary {
  paper: Paper;
  /** When the draft last changed, for listing recent drafts first. */
  lastActivity: string;
}

/** Saved drafts of known papers, most recently active first, read straight from storage. */
export function listMockExamDrafts<Paper extends MockExamPaperRef>(
  raw: string | null,
  papers: readonly Paper[],
): MockExamDraft<Paper>[] {
  const scopes = parseStoredQuizProgress(raw);
  return papers
    .flatMap((paper) => {
      const progress = scopes[mockExamScope(paper.subject, paper.year)];
      if (!progress || !hasMockExamDraft(progress)) return [];
      const ids = Array.from({ length: paper.questionCount }, (_, index) =>
        mockExamQuestionId(paper.subject, paper.year, index + 1),
      );
      // Entries of questions the paper no longer has do not make it a draft.
      const own = Object.fromEntries(
        ids.flatMap((id) => (progress[id] ? [[id, progress[id]]] : [])),
      );
      if (!isMockExamStarted(own)) return [];
      const lastActivity = ids.reduce((latest, id) => {
        const item = progress[id];
        const changedAt = item?.updatedAt ?? item?.startedAt ?? '';
        return changedAt > latest ? changedAt : latest;
      }, '');
      return [{ paper, lastActivity, ...summarizeMockExamDraft(progress, ids) }];
    })
    .sort((left, right) => right.lastActivity.localeCompare(left.lastActivity));
}

/** A new draft: the first question counts as opened, which is what makes the paper resumable. */
export function startMockExamDraft(
  firstQuestionId: string,
  startedAt = new Date().toISOString(),
) {
  return quizProgressReducer(
    {},
    { type: 'visit-question', questionId: firstQuestionId, startedAt },
  );
}

/**
 * The draft as 交卷 leaves it: every question of the paper (`questionIds`) and every entry held,
 * emptied and marked handed in (handedIn), stamped as one change after every stamp the draft
 * holds. Kept, not removed, so the 交卷 goes up as the change it is: in a merge with another
 * device's copy an answer made before it does not come back, and one made after it stays. An
 * emptied entry keeps only its stamp and the mark, with no time and no start.
 */
export function handInMockExamDraft(
  progress: QuizProgressByQuestion,
  questionIds: readonly string[],
  now = Date.now(),
): QuizProgressByQuestion {
  const ids = [...new Set([...questionIds, ...Object.keys(progress)])];
  const workAt = nextChangeStamp(
    Math.max(0, ...ids.map((id) => readChangeStamp(progress[id]?.workAt))),
    now,
  );
  return Object.fromEntries(
    ids.map((id) => [id, { elapsedSeconds: 0, startedAt: '', workAt, handedIn: true as const }]),
  );
}

/** When the paper was last handed in, as its draft tells (handInMockExamDraft); 0 when it does not. */
export function mockExamHandedInAt(progress: QuizProgressByQuestion) {
  return Math.max(
    0,
    ...Object.values(progress).map((item) => (isHandedIn(item) ? readChangeStamp(item?.workAt) : 0)),
  );
}

/**
 * A new draft of a paper over its old one (`previous`), for 開始作答, 重新開始 and 再做一次: the
 * first of `questionIds`, the paper's questions, counted as opened, as startMockExamDraft gives
 * it. When the old draft holds answers or strike-outs, clearing them is one change: every
 * question of the paper and of the old draft is cleared, stamped workAt after every stamp the old
 * draft holds, so in a merge with another device's copy an answer made before it does not come
 * back and one made after it stays. With nothing to clear nothing new is stamped, but the new
 * draft follows the paper's last 交卷: every question is stamped just after it, without the mark,
 * unless its own stamp is later (another device's answer made before that later change does not
 * come back either). So in a merge another device's answers made before the 交卷 stay gone, those
 * made after it stay, and the new draft is not taken for the attempt handed in. The 交卷 is read
 * from the entries it marked, or, for one by a release that left no draft, from `clearedAt`: the
 * version of the copy it left in this browser's sync journal (readMockExamClearedAt). Cleared
 * questions hold no answer, time or visit.
 */
export function restartMockExamDraft(
  previous: QuizProgressByQuestion,
  questionIds: readonly string[],
  clearedAt?: number,
  startedAt = new Date().toISOString(),
  now = Date.now(),
): QuizProgressByQuestion {
  const [first] = questionIds;
  if (!first) return {};
  const cleared = (workAt: number) => ({ elapsedSeconds: 0, startedAt, workAt });
  const ids = [...new Set([...questionIds, ...Object.keys(previous)])];
  const handedInAt = Math.max(readChangeStamp(clearedAt), mockExamHandedInAt(previous));
  if (isMockExamStarted(previous)) {
    const workAt = nextChangeStamp(
      Math.max(handedInAt, ...ids.map((id) => readChangeStamp(previous[id]?.workAt))),
      now,
    );
    return Object.fromEntries(ids.map((id) => [id, cleared(workAt)]));
  }
  // Just after the 交卷, or 0 without one: a question keeps the later of that and its own stamp.
  const after = handedInAt ? nextChangeStamp(handedInAt, 0) : 0;
  const stamped = ids.flatMap((id) => {
    const own = previous[id]?.workAt;
    return isChangeStamp(own) || after
      ? [[id, cleared(Math.max(readChangeStamp(own), after))] as const]
      : [];
  });
  return { ...startMockExamDraft(first, startedAt), ...Object.fromEntries(stamped) };
}

/**
 * Adds counted seconds to a question, opening it first when needed: an entry 交卷 emptied
 * counts as none, and opens afresh with its stamp (quizProgressReducer).
 */
export function addMockExamTime(
  progress: QuizProgressByQuestion,
  questionId: string,
  seconds: number,
  startedAt = new Date().toISOString(),
): QuizProgressByQuestion {
  if (seconds <= 0) return progress;
  const current = quizProgressReducer(progress, {
    type: 'visit-question',
    questionId,
    startedAt,
  })[questionId]!;
  return {
    ...progress,
    [questionId]: {
      ...current,
      elapsedSeconds: current.elapsedSeconds + seconds,
      updatedAt: new Date().toISOString(),
    },
  };
}

/**
 * Stamps the question whose answer or strike-outs just changed: updatedAt, so drafts list the
 * paper worked on last first, and workAt, the change stamp that lets the later change of the
 * question win when two devices' copies of the paper are merged. It follows the question's own
 * previous stamp, which the reducer kept. Time and visits never come here.
 */
export function touchMockExamQuestion(
  progress: QuizProgressByQuestion,
  questionId: string,
  updatedAt = new Date().toISOString(),
  now = Date.now(),
): QuizProgressByQuestion {
  const current = progress[questionId];
  return current
    ? {
        ...progress,
        [questionId]: { ...current, updatedAt, workAt: nextChangeStamp(current.workAt, now) },
      }
    : progress;
}

/** The same record the original 歷屆試題討論版 saved: answers, time and the official scoring rules. */
export function createMockExamAttempt(
  questions: readonly Question[],
  progress: QuizProgressByQuestion,
) {
  // An entry 交卷 emptied is of an attempt handed in before, not of this one.
  const open = (id: string) => {
    const item = progress[id];
    return item && !isHandedIn(item) ? item : undefined;
  };
  const answers = Object.fromEntries(
    questions.flatMap((question) => {
      const selected = open(question.id)?.selected;
      return selected === undefined ? [] : [[question.id, selected] as const];
    }),
  );
  const visited = questions.flatMap((question) => {
    const item = open(question.id);
    return item ? [item] : [];
  });
  const now = new Date().toISOString();
  return createAttempt({
    mode: 'paper',
    source: questions,
    answers,
    startedAt: visited.reduce(
      (earliest, item) => (item.startedAt < earliest ? item.startedAt : earliest),
      now,
    ),
    elapsedSeconds: visited.reduce((total, item) => total + item.elapsedSeconds, 0),
  });
}

/**
 * What a submitted paper left blank. 一律給分 questions score even when blank, as on
 * the real exam, so the record counts them as answered correctly.
 */
export function countMockExamBlanks(
  attempt: Pick<QuizAttempt, 'questionIds' | 'answers' | 'unansweredCount'>,
) {
  const blank = attempt.questionIds.filter(
    (id) => attempt.answers[id] === undefined,
  ).length;
  return { blank, free: Math.max(0, blank - attempt.unansweredCount) };
}

/** The 交卷 confirmation, or null when every question has an answer. */
export function mockExamSubmitWarning(
  questions: readonly Pick<Question, 'id' | 'answerKey'>[],
  progress: QuizProgressByQuestion,
) {
  const blank = questions.filter(
    (question) => progress[question.id]?.selected === undefined,
  );
  if (!blank.length) return null;
  const free = blank.filter(
    (question) => question.answerKey.kind === 'all-credit',
  ).length;
  const rule = !free
    ? '未作答的題目不給分'
    : free === blank.length
      ? `${blank.length > 1 ? '這些題目' : '這一題'}一律給分，仍會計分`
      : `其中 ${free} 題一律給分仍會計分，其餘不給分`;
  return `還有 ${blank.length} 題未作答，${rule}。`;
}

export function getMockExamScore(
  attempt: Pick<QuizAttempt, 'correctCount'>,
  subject: SubjectId,
) {
  return {
    score: calculateScore(attempt.correctCount, subject),
    maximumScore: getSubjectScoreConfig(subject).maximumScore,
  };
}

export function formatMockExamScore(score: number) {
  return score.toFixed(2);
}

/** Saved results of one paper, newest first. */
export function getMockExamAttempts(
  attempts: readonly QuizAttempt[],
  subject: SubjectId,
  year: number,
) {
  return attempts
    .filter(
      (attempt) =>
        attempt.mode === 'paper' && attempt.subject === subject && attempt.year === year,
    )
    .sort((left, right) => right.submittedAt.localeCompare(left.submittedAt));
}
