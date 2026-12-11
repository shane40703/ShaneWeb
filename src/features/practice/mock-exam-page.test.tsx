import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/ui';
import { applyProgressRecord, PROGRESS_JOURNAL_KEY } from '@/lib/progress-sync';
import {
  QUIZ_PROGRESS_STORAGE_KEY,
  parseStoredQuizProgress,
  writeQuizProgress,
  type QuizProgressByQuestion,
} from './mock-exam-progress';
import type { Question, QuizAttempt, SubjectId } from '@/lib/types';
import {
  handInMockExamDraft,
  hasMockExamDraft,
  mockExamScope,
  type MockExamPaper,
} from './mock-exam';
import { MockExamPage } from './mock-exam-page';
import styles from './practice-page.module.css';

// Next's shallow routing over jsdom's real history, so Back and Forward work.
const router = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const api = {
    snapshot: { asPath: '/practice/mock-exam', query: {} as Record<string, string> },
    show(url: string) {
      const parsed = new URL(url, 'http://localhost');
      api.snapshot = {
        asPath: `${parsed.pathname}${parsed.search}`,
        query: Object.fromEntries(parsed.searchParams),
      };
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    push: vi.fn(),
    replace: vi.fn(),
  };
  window.addEventListener('popstate', () =>
    api.show(`${window.location.pathname}${window.location.search}`),
  );
  return api;
});

vi.mock('next/router', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useRouter: () => ({
      ...useSyncExternalStore(router.subscribe, () => router.snapshot),
      pathname: '/practice/mock-exam',
      isReady: true,
      push: router.push,
      replace: router.replace,
    }),
  };
});

const appState = vi.hoisted(() => ({
  state: {
    attempts: [] as QuizAttempt[],
    difficultQuestionIds: [] as string[],
    notes: {} as Record<string, string>,
    noteImages: {} as Record<string, []>,
    readingPreferences: { questionFontSize: 18, optionFontSize: 18 },
  },
  hydrated: true,
  dispatch: vi.fn(),
  reportPersistence: vi.fn(),
}));
vi.mock('@/state/app-state', () => ({ useAppState: () => appState }));

vi.mock('@/lib/shared-discussions', () => ({
  useSharedDiscussions: () => ({ posts: [], loading: false, error: '', paused: false, pausedUntil: null }),
  useDiscussionPublisher: () => ({ publish: vi.fn(), enabled: false, paused: false, pausedUntil: null }),
}));

const analytics = vi.hoisted(() => ({ trackPractice: vi.fn() }));
vi.mock('@/lib/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/analytics')>()),
  trackPractice: analytics.trackPractice,
}));

function makeQuestion(
  subject: SubjectId,
  year: number,
  number: number,
  allCredit = false,
): Question {
  return {
    id: `${subject}-${year}-${String(number).padStart(2, '0')}`,
    subject,
    year,
    questionNumber: number,
    topic: '建築法',
    primaryCategory: '建築法',
    tags: [],
    relatedLaws: ['建築法'],
    text: `${year} 年第 ${number} 題`,
    content: [{ kind: 'text', text: `${year} 年第 ${number} 題題幹` }],
    options: [`${number}-甲`, `${number}-乙`, `${number}-丙`, `${number}-丁`],
    answerKey: allCredit ? { kind: 'all-credit' } : { kind: 'accepted', options: [0] },
    source: { kind: 'sample' },
  };
}

// law 114: four regular questions and one 一律給分; law 113 and env 114 are smaller.
const bank = [
  ...[1, 2, 3, 4].map((number) => makeQuestion('law', 114, number)),
  makeQuestion('law', 114, 5, true),
  ...[1, 2, 3].map((number) => makeQuestion('law', 113, number)),
  ...[1, 2].map((number) => makeQuestion('env', 114, number)),
];
const papers: MockExamPaper[] = [
  { subject: 'law', year: 114, questionCount: 5, writtenCount: 0, firstWrittenId: null },
  { subject: 'law', year: 113, questionCount: 3, writtenCount: 0, firstWrittenId: null },
  {
    subject: 'env',
    year: 114,
    questionCount: 2,
    writtenCount: 3,
    firstWrittenId: 'env-114-written-01',
  },
];

const bankState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'loading' | 'error',
}));
vi.mock('@/lib/question-bank-client', () => ({
  useSubjectQuestions: (subjects: SubjectId[], years: number[] = []) => ({
    questions:
      bankState.status === 'ready'
        ? bank.filter(
            (question) =>
              subjects.includes(question.subject) && years.includes(question.year),
          )
        : [],
    status: bankState.status,
    retry: vi.fn(),
  }),
}));

function write(method: 'pushState' | 'replaceState', url: string) {
  window.history[method]({}, '', url);
  router.show(url);
}

beforeEach(() => {
  window.localStorage.clear();
  bankState.status = 'ready';
  appState.state.attempts = [];
  appState.state.difficultQuestionIds = [];
  appState.hydrated = true;
  appState.reportPersistence.mockReset();
  appState.dispatch.mockReset().mockImplementation((action) => {
    if (action.type === 'save-attempt') {
      appState.state.attempts = [action.attempt, ...appState.state.attempts];
    }
  });
  router.push.mockReset().mockImplementation(async (url: string) => {
    write('pushState', url);
    return true;
  });
  router.replace.mockReset().mockImplementation(async (url: string) => {
    write('replaceState', url);
    return true;
  });
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  analytics.trackPractice.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function renderAt(url: string) {
  write('pushState', url);
  return render(
    <ToastProvider>
      <MockExamPage papers={papers} />
    </ToastProvider>,
  );
}

function storedDraft(subject: SubjectId = 'law', year = 114): QuizProgressByQuestion {
  return (
    parseStoredQuizProgress(window.localStorage.getItem(QUIZ_PROGRESS_STORAGE_KEY))[
      mockExamScope(subject, year)
    ] ?? {}
  );
}

function seedDraft(
  progress: QuizProgressByQuestion,
  subject: SubjectId = 'law',
  year = 114,
) {
  writeQuizProgress(mockExamScope(subject, year), progress);
}

/** The questions of the 法規 114 paper the tests use. */
const paperIds = ['law-114-01', 'law-114-02', 'law-114-03', 'law-114-04', 'law-114-05'];

function answered(selected: number, elapsedSeconds = 10) {
  return { selected, elapsedSeconds, startedAt: '2026-10-20T00:00:00.000Z' };
}

function option(text: string) {
  return screen.getByText(text).closest('label')!;
}

function optionRadio(text: string) {
  return option(text).querySelector('[role="radio"]')!;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('MockExamPage setup', () => {
  it('opens on the newest paper of the chosen subject and keeps a choice in the URL', async () => {
    renderAt('/practice/mock-exam?subject=law');

    const setup = await screen.findByRole('region', { name: '歷屆試題模擬考設定' });
    expect(setup.parentElement).not.toHaveClass(styles.fullWidth);
    expect(within(setup).getByRole('radio', { name: /營建法規與實務/ })).toBeChecked();
    expect(within(setup).getByRole('radio', { name: /114 年/ })).toBeChecked();
    expect(setup).toHaveTextContent('選擇題 5 題，每題 1.25 分，滿分 100 分');
    expect(within(setup).getByRole('button', { name: '開始作答' })).toBeEnabled();

    fireEvent.click(within(setup).getByRole('radio', { name: /113 年/ }));
    expect(router.replace).toHaveBeenLastCalledWith(
      '/practice/mock-exam?subject=law&year=113',
      undefined,
      { shallow: true, scroll: false },
    );

    fireEvent.click(within(setup).getByRole('radio', { name: /建築環境控制/ }));
    await flush();
    // env has no 113 paper here, so the newest one is chosen.
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=env');
    expect(screen.getByRole('radio', { name: /114 年/ })).toBeChecked();
  });

  it('points papers with essays to 歷屆試題討論版, which keeps them out of the score', async () => {
    renderAt('/practice/mock-exam?subject=env&year=114');

    const setup = await screen.findByRole('region', { name: '歷屆試題模擬考設定' });
    expect(setup).toHaveTextContent('另有申論題 3 題，不列入模擬考計分');
    expect(within(setup).getByRole('link', { name: /到討論版閱讀/ })).toHaveAttribute(
      'href',
      '/exams/env/114/written-1',
    );
    expect(setup).toHaveTextContent('每題 1.5 分，滿分 60 分');
  });

  it('shows each year’s draft or last score, and resumes at the first unanswered question', async () => {
    seedDraft({ 'law-114-01': answered(0), 'law-114-02': answered(1) });
    appState.state.attempts = [
      {
        id: 'attempt-113',
        mode: 'paper',
        subject: 'law',
        year: 113,
        questionIds: ['law-113-01', 'law-113-02', 'law-113-03'],
        answers: { 'law-113-01': 0 },
        startedAt: '2026-10-01T00:00:00.000Z',
        submittedAt: '2026-10-01T01:00:00.000Z',
        elapsedSeconds: 60,
        correctCount: 1,
        wrongCount: 0,
        unansweredCount: 2,
      },
    ];
    renderAt('/practice/mock-exam?subject=law&year=113');

    const setup = await screen.findByRole('region', { name: '歷屆試題模擬考設定' });
    expect(
      within(setup)
        .getByRole('radio', { name: /114 年/ })
        .closest('label'),
    ).toHaveTextContent('作答中 2／5');
    expect(
      within(setup)
        .getByRole('radio', { name: /113 年/ })
        .closest('label'),
    ).toHaveTextContent('上次 1.25 分');
    expect(within(setup).getByRole('link', { name: /查看結果/ })).toHaveAttribute(
      'href',
      '/practice/mock-exam?subject=law&year=113&result=attempt-113',
    );

    fireEvent.click(within(setup).getByRole('radio', { name: /114 年/ }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '繼續作答（第 3 題）' }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=3');
    expect(await screen.findByText('114 年第 3 題題幹')).toBeInTheDocument();
  });

  it('starts afresh on a paper that was only opened, never answered', async () => {
    seedDraft({
      'law-114-01': { elapsedSeconds: 90, startedAt: '2026-10-01T00:00:00.000Z' },
    });
    renderAt('/practice/mock-exam?subject=law&year=114');

    const setup = await screen.findByRole('region', { name: '歷屆試題模擬考設定' });
    expect(
      within(setup)
        .getByRole('radio', { name: /114 年/ })
        .closest('label'),
    ).not.toHaveTextContent('作答中');
    fireEvent.click(within(setup).getByRole('button', { name: '開始作答' }));
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    expect(storedDraft()['law-114-01']?.elapsedSeconds).toBe(0);
  });

  it('starts a paper handed in on another device just after its 交卷, whatever the clocks say', async () => {
    // This browser took the 交卷 of a device whose clock runs ten minutes ahead, made by a
    // release that kept no handed-in draft: the sync journal holds none (null) since then.
    const clearedAt = Date.now() + 10 * 60_000;
    window.localStorage.setItem(
      PROGRESS_JOURNAL_KEY,
      JSON.stringify({
        'paper-law-114': { version: 1, payload: null, updatedAt: clearedAt, writer: 'phone' },
      }),
    );
    renderAt('/practice/mock-exam?subject=law&year=114');

    const setup = await screen.findByRole('region', { name: '歷屆試題模擬考設定' });
    fireEvent.click(within(setup).getByRole('button', { name: '開始作答' }));
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    // Every question cleared just after the 交卷: an answer made before it, in a copy that
    // never got there, does not come back, and one made after it on that device stays.
    const started = storedDraft();
    expect(Object.keys(started).sort()).toEqual(
      ['law-114-01', 'law-114-02', 'law-114-03', 'law-114-04', 'law-114-05'],
    );
    for (const entry of Object.values(started)) {
      expect(entry).toMatchObject({ elapsedSeconds: 0, workAt: clearedAt + 1 });
      expect(entry?.selected).toBeUndefined();
    }
  });

  it('starts a paper handed in on another device just after the 交卷 its marked entries tell', async () => {
    // The 交卷 of a device whose clock runs ten minutes ahead, as this browser took it: the
    // paper's draft, every question emptied and marked handed in.
    const handedInAt = Date.now() + 10 * 60_000;
    seedDraft(handInMockExamDraft({ 'law-114-01': answered(0) }, paperIds, handedInAt));
    renderAt('/practice/mock-exam?subject=law&year=114');

    const setup = await screen.findByRole('region', { name: '歷屆試題模擬考設定' });
    expect(within(setup).queryByRole('button', { name: /繼續作答/ })).not.toBeInTheDocument();
    fireEvent.click(within(setup).getByRole('button', { name: '開始作答' }));
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    // Every question just after the 交卷, no longer marked: an answer made before it, in a
    // copy that never got there, does not come back, and one made after it there stays.
    const started = storedDraft();
    expect(Object.keys(started).sort()).toEqual(paperIds);
    for (const entry of Object.values(started)) {
      expect(entry).toMatchObject({ elapsedSeconds: 0, workAt: handedInAt + 1 });
      expect(entry?.handedIn).toBeUndefined();
      expect(entry?.selected).toBeUndefined();
    }
    expect(await screen.findByText('114 年第 1 題題幹')).toBeInTheDocument();
  });

  it('restarts a paper only after confirming, clearing every question as one change', async () => {
    seedDraft({ 'law-114-01': answered(0), 'law-114-02': answered(1) });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    renderAt('/practice/mock-exam?subject=law&year=114');

    fireEvent.click(await screen.findByRole('button', { name: /重新開始/ }));
    expect(confirm).toHaveBeenCalledWith('確定要清除這份試卷的作答進度並重新開始嗎？');
    expect(storedDraft()['law-114-02']?.selected).toBe(1);

    confirm.mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: /重新開始/ }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    // Every question of the paper, stamped once, so another device's older answers stay cleared.
    const restarted = storedDraft();
    expect(Object.keys(restarted).sort()).toEqual(
      ['law-114-01', 'law-114-02', 'law-114-03', 'law-114-04', 'law-114-05'],
    );
    const stamp = restarted['law-114-01']?.workAt;
    expect(stamp).toEqual(expect.any(Number));
    for (const entry of Object.values(restarted)) {
      expect(entry).toMatchObject({ elapsedSeconds: 0, workAt: stamp });
      expect(entry?.selected).toBeUndefined();
      expect(entry?.eliminatedOptions).toBeUndefined();
    }
    expect(screen.getByRole('link', { name: '前往第 2 題（未作答）' })).toBeInTheDocument();
  });
});

describe('MockExamPage answering', () => {
  it('clears a selected answer on a quick second click and restores it as unanswered', async () => {
    seedDraft({ 'law-114-01': { ...answered(1, 14), eliminatedOptions: [2] } });
    const view = renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    fireEvent.click(option('1-乙'), { detail: 2 });
    expect(optionRadio('1-乙')).toHaveAttribute('aria-checked', 'false');
    expect(storedDraft()['law-114-01']).toMatchObject({ elapsedSeconds: 14, eliminatedOptions: [2] });
    expect(storedDraft()['law-114-01']?.selected).toBeUndefined();
    expect(screen.getByRole('link', { name: '前往第 1 題（未作答）' })).toHaveAttribute('aria-current', 'step');
    view.unmount();
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    expect(optionRadio('1-乙')).toHaveAttribute('aria-checked', 'false');
    expect(option('1-丙')).toHaveAttribute('data-eliminated', 'true');
  });

  it('starts at question 1 and keeps answers, strike-outs and the place through a reload', async () => {
    const { unmount } = renderAt('/practice/mock-exam?subject=law&year=114');
    fireEvent.click(await screen.findByRole('button', { name: '開始作答' }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');

    fireEvent.click(option('1-乙'));
    expect(optionRadio('1-乙')).toHaveAttribute('aria-checked', 'true');
    // No verdict before 交卷: this is the exam, not a practice round.
    expect(screen.queryByText(/答對了|答錯了/)).not.toBeInTheDocument();
    expect(storedDraft()['law-114-01']?.selected).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: /下一題/ }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
    fireEvent.click(screen.getByRole('button', { name: '刪去選項 C' }));
    expect(storedDraft()['law-114-02']?.eliminatedOptions).toEqual([2]);

    unmount();
    renderAt('/practice/mock-exam?subject=law&year=114&q=2');
    expect(await screen.findByText('114 年第 2 題題幹')).toBeInTheDocument();
    expect(option('2-丙')).toHaveAttribute('data-eliminated', 'true');
    const navigator = screen.getByRole('region', { name: '題號導覽' });
    // Answered or not is said, not only coloured, and shown without a verdict colour.
    const answeredTile = within(navigator).getByRole('link', {
      name: '前往第 1 題（已作答 B）',
    });
    expect(answeredTile).toHaveAttribute('data-filled', 'true');
    expect(answeredTile).not.toHaveAttribute('data-answered');
    expect(answeredTile).toHaveTextContent('1B');
    expect(
      within(navigator).getByRole('link', { name: '前往第 2 題（未作答）' }),
    ).toHaveAttribute('aria-current', 'step');
  });

  it('sends a question link without a draft to that paper’s setup', async () => {
    renderAt('/practice/mock-exam?subject=law&year=113&q=2');
    await flush();

    expect(router.replace).toHaveBeenCalledWith(
      '/practice/mock-exam?subject=law&year=113',
      undefined,
      { shallow: true, scroll: false },
    );
    expect(await screen.findByRole('button', { name: '開始作答' })).toBeInTheDocument();
    expect(storedDraft('law', 113)).toEqual({});
  });

  it('never turns the focused 下一題 into 交卷, so a second key press cannot submit', async () => {
    seedDraft(
      Object.fromEntries(
        [1, 2, 3, 4, 5].map((number) => [`law-114-0${number}`, answered(0)]),
      ),
    );
    renderAt('/practice/mock-exam?subject=law&year=114&q=4');
    const question = await screen.findByRole('region', { name: '題目與選項' });
    const next = within(question.closest('article')!).getByRole('button', {
      name: /下一題/,
    });
    next.focus();
    fireEvent.click(next, { detail: 0 });
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=5');
    const submit = within(question.closest('article')!).getByRole('button', {
      name: /^交卷$/,
    });
    expect(submit).not.toBe(next);
    expect(document.activeElement).not.toBe(submit);
    // Focus stays in the paper, on the question, instead of dropping to the page.
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: '第 5 題，共 5 題' }),
    );
  });

  it('keeps focus in the paper when 上一題 turns off on the first question', async () => {
    seedDraft({ 'law-114-01': answered(0), 'law-114-02': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=2');
    const question = await screen.findByRole('region', { name: '題目與選項' });
    const previous = within(question.closest('article')!).getByRole('button', {
      name: /上一題/,
    });
    previous.focus();
    fireEvent.click(previous, { detail: 0 });
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    expect(previous).toBeDisabled();
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: '第 1 題，共 5 題' }),
    );
  });

  it('moves the answer with ↑↓ and the question with ←→ while focus is in the paper', async () => {
    seedDraft({ 'law-114-01': { ...answered(1), eliminatedOptions: [2] } });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    const heading = screen.getByRole('heading', { name: '第 1 題，共 5 題' });
    expect(document.activeElement).toBe(heading);
    const selected = () => storedDraft()['law-114-01']?.selected;

    // Deleted C is reachable via its restore button, without choosing it as an answer.
    expect(fireEvent.keyDown(heading, { key: 'ArrowDown' })).toBe(false);
    expect(selected()).toBe(1);
    expect(screen.getByRole('button', { name: '恢復選項 C' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(selected()).toBe(3);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(selected()).toBe(3);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(selected()).toBe(3);
    expect(screen.getByRole('button', { name: '恢復選項 C' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(selected()).toBe(1);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(selected()).toBe(0);
    expect(optionRadio('1-甲')).toHaveAttribute('aria-checked', 'true');
    expect(optionRadio('1-甲')).toHaveFocus();
    // Arrows held with a modifier are the browser's: Alt+← is Back, ⌘↓ the page's end.
    expect(fireEvent.keyDown(heading, { key: 'ArrowDown', metaKey: true })).toBe(true);
    fireEvent.keyDown(heading, { key: 'ArrowDown', ctrlKey: true });
    fireEvent.keyDown(heading, { key: 'ArrowDown', shiftKey: true });
    expect(selected()).toBe(0);

    fireEvent.keyDown(heading, { key: 'ArrowLeft' });
    fireEvent.keyDown(heading, { key: 'ArrowRight', altKey: true });
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
  });

  it('Space strikes out the current answer, restores it on the next press, and leaves buttons alone', async () => {
    seedDraft({ 'law-114-01': answered(1) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    const heading = screen.getByRole('heading', { name: '第 1 題，共 5 題' });
    expect(fireEvent.keyDown(heading, { key: ' ' })).toBe(false);
    expect(storedDraft()['law-114-01']?.selected).toBeUndefined();
    expect(storedDraft()['law-114-01']?.eliminatedOptions).toEqual([1]);
    fireEvent.keyDown(heading, { key: ' ', repeat: true });
    expect(storedDraft()['law-114-01']?.eliminatedOptions).toEqual([1]);
    fireEvent.keyDown(heading, { key: ' ' });
    expect(storedDraft()['law-114-01']?.eliminatedOptions).toBeUndefined();
    expect(storedDraft()['law-114-01']?.selected).toBeUndefined();
    expect(fireEvent.keyDown(screen.getByRole('button', { name: '刪去選項 B' }), { key: ' ' })).toBe(true);
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    await flush();
    fireEvent.keyDown(document.activeElement!, { key: ' ' });
    expect(storedDraft()['law-114-02']?.eliminatedOptions).toBeUndefined();
  });

  it('enters a blank question from the top with ↓ and from the bottom with ↑', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=2');
    await screen.findByRole('region', { name: '題目與選項' });
    const heading = screen.getByRole('heading', { name: '第 2 題，共 5 題' });

    fireEvent.keyDown(heading, { key: 'ArrowUp' });
    expect(storedDraft()['law-114-02']?.selected).toBe(3);

    // The 3rd question, blank, with A struck out: ↓ starts at the first one left.
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '刪去選項 A' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(storedDraft()['law-114-03']?.selected).toBe(1);
  });

  it('takes one step for a key held down, and never scrolls the page under it', async () => {
    seedDraft({ 'law-114-01': answered(0), 'law-114-02': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    const heading = screen.getByRole('heading', { name: '第 1 題，共 5 題' });

    fireEvent.keyDown(heading, { key: 'ArrowDown' });
    expect(fireEvent.keyDown(heading, { key: 'ArrowDown', repeat: true })).toBe(false);
    expect(storedDraft()['law-114-01']?.selected).toBe(1);

    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    expect(fireEvent.keyDown(heading, { key: 'ArrowRight', repeat: true })).toBe(false);
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
  });

  it('on a focused option, takes focus along with ↑↓ and changes the question on ←→', async () => {
    seedDraft({ 'law-114-01': answered(1), 'law-114-02': answered(2) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    // jsdom does not scroll; the paper asks for it only where the browser can.
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    onTestFinished(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    });

    const second = optionRadio('1-乙') as HTMLElement;
    second.focus();
    fireEvent.keyDown(second, { key: 'ArrowDown' });
    expect(storedDraft()['law-114-01']?.selected).toBe(2);
    expect(document.activeElement).toBe(optionRadio('1-丙'));
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });

    // Not the option list's own → that would answer D: the next question, answers kept.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
    expect(storedDraft()['law-114-01']?.selected).toBe(2);
    expect(storedDraft()['law-114-02']?.selected).toBe(2);
    // The ring does not stay on an option of the new question.
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: '第 2 題，共 5 題' }),
    );
  });

  it('does not take a key pressed on the way to the next question as an answer to this one', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    const heading = screen.getByRole('heading', { name: '第 1 題，共 5 題' });

    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    fireEvent.keyDown(heading, { key: 'ArrowDown' });
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
    expect(storedDraft()['law-114-01']?.selected).toBe(0);
    expect(storedDraft()['law-114-02']?.selected).toBeUndefined();

    // Once the question is there, the same key answers it.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(storedDraft()['law-114-02']?.selected).toBe(0);
  });

  it('never submits from the right-arrow shortcut on the last question', async () => {
    seedDraft(
      Object.fromEntries(
        [1, 2, 3, 4, 5].map((number) => [`law-114-0${number}`, answered(0)]),
      ),
    );
    renderAt('/practice/mock-exam?subject=law&year=114&q=5');
    await screen.findByRole('region', { name: '題目與選項' });

    fireEvent.keyDown(screen.getByRole('heading', { name: '第 5 題，共 5 題' }), {
      key: 'ArrowRight',
    });
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=5');
    expect(appState.dispatch).not.toHaveBeenCalled();
  });

  it('Ctrl/Command+Enter opens the normal submit warning and cannot bypass it from the dialog', async () => {
    seedDraft({ 'law-114-01': answered(1) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=5');
    const heading = await screen.findByRole('heading', { name: '第 5 題，共 5 題' });
    await screen.findByRole('region', { name: '題目與選項' });
    fireEvent.keyDown(heading, { key: 'Enter', ctrlKey: true, repeat: true });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    fireEvent.keyDown(heading, { key: 'Enter', metaKey: true });
    const dialog = await screen.findByRole('alertdialog', { name: '確定要交卷嗎？' });
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true });
    expect(appState.dispatch).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  it('does not submit or change answers while the calculator receives shortcuts', async () => {
    seedDraft({ 'law-114-01': answered(1) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    fireEvent.click(screen.getByRole('button', { name: '開啟計算機' }));
    const input = screen.getByRole('textbox', { name: '計算算式' });
    fireEvent.change(input, { target: { value: '5+6' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(screen.getByRole('button', { name: '1' }), { key: 'ArrowRight' });
    expect(screen.getByText('= 11')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=1');
    expect(storedDraft()['law-114-01']?.selected).toBe(1);
  });

  it('carries the side column in the 題號 sheet for one-column widths', async () => {
    seedDraft({ 'law-114-01': answered(1), 'law-114-02': answered(0) });
    appState.state.difficultQuestionIds = ['law-114-03'];
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });

    // Hidden here: the stylesheet shows it from a container query jsdom does not run.
    const openSheet = () => fireEvent.click(screen.getByText('題號'));
    openSheet();
    const sheet = await screen.findByRole('dialog', { name: '題號導覽' });
    expect(sheet).toHaveTextContent('已作答 2・未作答 3・難題 1');
    expect(
      within(sheet).getByRole('button', { name: '前往第 3 題（未作答、已標記難題）' }),
    ).toBeInTheDocument();

    // Moving by a tile changes the question without reloading the page's data.
    fireEvent.click(within(sheet).getByRole('button', { name: /^前往第 2 題/ }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
    expect(screen.queryByRole('dialog', { name: '題號導覽' })).not.toBeInTheDocument();

    openSheet();
    const reopened = await screen.findByRole('dialog', { name: '題號導覽' });
    fireEvent.click(within(reopened).getByRole('button', { name: /先離開，保留進度/ }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114');
  });

  it('announces the question it moves to', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByRole('region', { name: '題目與選項' });
    expect(screen.getByRole('heading', { name: '第 1 題，共 5 題' })).toHaveAttribute(
      'aria-live',
      'polite',
    );
  });

  it('moves an out-of-range question number to where the paper left off', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=99');
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=2');
  });

  it('counts time only while a question is shown and saves it when moving on', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    seedDraft({
      'law-114-01': { elapsedSeconds: 0, startedAt: '2026-10-20T00:00:00.000Z' },
    });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await flush();

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByLabelText('作答時間 00:00:03')).toBeInTheDocument();
    // Not written every second.
    expect(storedDraft()['law-114-01']?.elapsedSeconds).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: /下一題/ }));
    await flush();
    expect(storedDraft()['law-114-01']?.elapsedSeconds).toBe(3);
    expect(storedDraft()['law-114-02']).toBeDefined();
  });

  it('pauses in the background and saves the counted time when the page is hidden', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    seedDraft({
      'law-114-01': { elapsedSeconds: 0, startedAt: '2026-10-20T00:00:00.000Z' },
    });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await flush();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    visibility.mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // Closing or switching away keeps the seconds counted so far.
    expect(storedDraft()['law-114-01']?.elapsedSeconds).toBe(2);

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByLabelText('作答時間 00:00:02')).toBeInTheDocument();
    visibility.mockReturnValue('visible');
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByLabelText('作答時間 00:00:03')).toBeInTheDocument();
  });

  it('counts a question once when another window times it too', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    seedDraft({
      'law-114-01': { elapsedSeconds: 0, startedAt: '2026-10-20T00:00:00.000Z' },
    });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });

    // The other window, on the same question for the same 4 seconds, saves them first.
    seedDraft({
      'law-114-01': { elapsedSeconds: 4, startedAt: '2026-10-20T00:00:00.000Z' },
    });
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: QUIZ_PROGRESS_STORAGE_KEY }),
      );
    });
    expect(screen.getByLabelText('作答時間 00:00:04')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /下一題/ }));
    await flush();
    expect(storedDraft()['law-114-01']?.elapsedSeconds).toBe(4);
  });

  it('stamps the question answered, so drafts list this paper first', async () => {
    seedDraft({
      'law-114-01': { elapsedSeconds: 0, startedAt: '2026-10-01T00:00:00.000Z' },
    });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    fireEvent.click(await screen.findByText('1-丙'));

    expect(storedDraft()['law-114-01']).toMatchObject({
      selected: 2,
      updatedAt: expect.any(String),
    });
    expect(storedDraft()['law-114-01']!.updatedAt! > '2026-10-01').toBe(true);
  });

  it('marks 難題 while answering, on the question and in the map', async () => {
    appState.state.difficultQuestionIds = ['law-114-03'];
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByText('114 年第 1 題題幹');

    fireEvent.click(screen.getByRole('button', { name: '標記為難題' }));
    expect(appState.dispatch).toHaveBeenCalledWith({
      type: 'toggle-difficult',
      questionId: 'law-114-01',
    });
    const navigator = screen.getByRole('region', { name: '題號導覽' });
    expect(
      within(navigator).getByRole('link', { name: '前往第 3 題（未作答、已標記難題）' }),
    ).toHaveAttribute('data-difficult', 'true');
    const progress = screen.getByRole('region', { name: '作答進度' });
    expect(within(progress).getByText('難題').previousElementSibling).toHaveTextContent(
      '1',
    );
  });

  it('follows another tab: a submitted paper sends this one back to the setup', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    expect(await screen.findByText('114 年第 1 題題幹')).toBeInTheDocument();

    writeQuizProgress(mockExamScope('law', 114), {});
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: QUIZ_PROGRESS_STORAGE_KEY }),
      );
    });
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114');
    expect(screen.getByRole('button', { name: '開始作答' })).toBeInTheDocument();
  });

  it('follows another device: a paper handed in there closes here, and its question links lead to the setup', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    expect(await screen.findByText('114 年第 1 題題幹')).toBeInTheDocument();

    // The sync takes that device's 交卷: the paper's draft, emptied and marked handed in.
    const handedIn = handInMockExamDraft(storedDraft(), paperIds);
    await act(async () => {
      applyProgressRecord(window.localStorage, 'paper-law-114', {
        version: 1,
        payload: JSON.stringify(handedIn),
        updatedAt: Date.now(),
        writer: 'phone',
      });
    });
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114');
    expect(screen.getByRole('button', { name: '開始作答' })).toBeInTheDocument();
    // Nothing opened a question of it again, nor counted time on it.
    expect(storedDraft()).toEqual(handedIn);
    expect(hasMockExamDraft(storedDraft())).toBe(false);

    // A question address of the paper handed in lands on its setup, as one without a draft.
    cleanup();
    router.replace.mockClear();
    renderAt('/practice/mock-exam?subject=law&year=114&q=3');
    await flush();
    expect(router.replace).toHaveBeenCalledWith(
      '/practice/mock-exam?subject=law&year=114',
      undefined,
      { shallow: true, scroll: false },
    );
    expect(await screen.findByRole('button', { name: '開始作答' })).toBeInTheDocument();
    expect(storedDraft()).toEqual(handedIn);
  });
});

describe('MockExamPage usage statistics', () => {
  it('tracks starting a paper under its own subject', async () => {
    renderAt('/practice/mock-exam?subject=env&year=114');
    fireEvent.click(await screen.findByRole('button', { name: '開始作答' }));
    await flush();
    expect(analytics.trackPractice.mock.calls).toEqual([['practice_start', 'mock_exam', 'env']]);
  });

  it('tracks a restart only after confirming it', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    renderAt('/practice/mock-exam?subject=law&year=114');
    fireEvent.click(await screen.findByRole('button', { name: /重新開始/ }));
    expect(analytics.trackPractice).not.toHaveBeenCalled();

    confirm.mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: /重新開始/ }));
    expect(analytics.trackPractice.mock.calls).toEqual([['practice_start', 'mock_exam', 'law']]);
  });

  it('tracks the first selection of a question, not a changed one', async () => {
    seedDraft({ 'law-114-01': { elapsedSeconds: 0, startedAt: '2026-10-20T00:00:00.000Z' } });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByText('114 年第 1 題題幹');

    fireEvent.click(option('1-甲'));
    expect(analytics.trackPractice.mock.calls).toEqual([['question_answered', 'mock_exam', 'law']]);

    fireEvent.click(option('1-乙'));
    expect(storedDraft()['law-114-01']?.selected).toBe(1);
    expect(analytics.trackPractice).toHaveBeenCalledTimes(1);
  });

  it('does not track clearing or marking a question', async () => {
    seedDraft({ 'law-114-01': answered(0) });
    renderAt('/practice/mock-exam?subject=law&year=114&q=1');
    await screen.findByText('114 年第 1 題題幹');

    fireEvent.click(option('1-甲'));
    expect(storedDraft()['law-114-01']?.selected).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: '刪去選項 C' }));

    expect(analytics.trackPractice).not.toHaveBeenCalled();
  });

  it('tracks 交卷 once the attempt exists', async () => {
    seedDraft(
      Object.fromEntries(
        [1, 2, 3, 4, 5].map((number) => [`law-114-0${number}`, answered(0)]),
      ),
    );
    renderAt('/practice/mock-exam?subject=law&year=114&q=2');

    const sidebar = await screen.findByRole('complementary', { name: '試卷資訊' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /交卷/ }));
    await flush();

    expect(appState.dispatch).toHaveBeenCalledTimes(1);
    expect(analytics.trackPractice.mock.calls).toEqual([['practice_complete', 'mock_exam', 'law']]);
  });
});

describe('MockExamPage submitting', () => {
  it.each(['loading', 'error'] as const)(
    'cannot submit while the paper is %s, and keeps the draft',
    async (status) => {
      bankState.status = status;
      seedDraft({ 'law-114-01': answered(0) });
      renderAt('/practice/mock-exam?subject=law&year=114&q=1');
      const sidebar = await screen.findByRole('complementary', { name: '試卷資訊' });

      expect(within(sidebar).getByRole('button', { name: /交卷/ })).toBeDisabled();
      fireEvent.click(within(sidebar).getByRole('button', { name: /交卷/ }));
      expect(appState.dispatch).not.toHaveBeenCalled();
      expect(storedDraft()['law-114-01']?.selected).toBe(0);
    },
  );

  it('counts the time on the question where 交卷 is pressed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    seedDraft({ 'law-114-05': { selected: 0, elapsedSeconds: 10, startedAt: 'a' } });
    renderAt('/practice/mock-exam?subject=law&year=114&q=5');
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    const sidebar = screen.getByRole('complementary', { name: '試卷資訊' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /交卷/ }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '確定交卷' }));

    expect(appState.dispatch.mock.calls[0][0].attempt.elapsedSeconds).toBe(14);
  });

  it('keeps a paper in progress untouched when an old result is viewed, without retake or paper-picker actions', async () => {
    seedDraft({ 'law-114-01': answered(0), 'law-114-02': answered(1) });
    appState.state.attempts = [
      {
        id: 'attempt-old',
        mode: 'paper',
        subject: 'law',
        year: 114,
        questionIds: [
          'law-114-01',
          'law-114-02',
          'law-114-03',
          'law-114-04',
          'law-114-05',
        ],
        answers: {},
        startedAt: '2026-10-01T00:00:00.000Z',
        submittedAt: '2026-10-01T01:00:00.000Z',
        elapsedSeconds: 0,
        correctCount: 1,
        wrongCount: 0,
        unansweredCount: 4,
      },
    ];
    renderAt('/practice/mock-exam?subject=law&year=114&result=attempt-old');
    const result = await screen.findByRole('region', { name: '法規 114 年模擬考結果' });

    expect(within(result).queryByRole('button')).not.toBeInTheDocument();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&result=attempt-old');
    expect(router.push).not.toHaveBeenCalled();
    expect(storedDraft()['law-114-02']?.selected).toBe(1);
  });

  function seedAnswers() {
    seedDraft({
      'law-114-01': answered(0, 30),
      'law-114-02': answered(2, 20),
      'law-114-03': { elapsedSeconds: 5, startedAt: '2026-10-20T00:00:00.000Z' },
    });
  }

  it('asks before leaving questions unanswered, and cancelling keeps answering', async () => {
    seedAnswers();
    renderAt('/practice/mock-exam?subject=law&year=114&q=3');

    const sidebar = await screen.findByRole('complementary', { name: '試卷資訊' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /交卷/ }));

    const dialog = await screen.findByRole('alertdialog', { name: '確定要交卷嗎？' });
    expect(dialog).toHaveTextContent(
      '還有 3 題未作答，其中 1 題一律給分仍會計分，其餘不給分。',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '回去檢查' }));
    await flush();

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(appState.dispatch).not.toHaveBeenCalled();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=3');
  });

  it('goes back to a blank question from the 交卷 check', async () => {
    seedAnswers();
    renderAt('/practice/mock-exam?subject=law&year=114&q=3');

    const sidebar = await screen.findByRole('complementary', { name: '試卷資訊' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /交卷/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog)
        .getAllByRole('button', { name: /^回到第/ })
        .map((button) => button.textContent),
    ).toEqual(['3', '4', '5']);
    fireEvent.click(within(dialog).getByRole('button', { name: '回到第 5 題' }));
    await flush();

    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=5');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(appState.dispatch).not.toHaveBeenCalled();
  });

  it('submits a finished paper straight away, with no check', async () => {
    seedDraft(
      Object.fromEntries(
        [1, 2, 3, 4, 5].map((number) => [`law-114-0${number}`, answered(0)]),
      ),
    );
    renderAt('/practice/mock-exam?subject=law&year=114&q=2');

    const sidebar = await screen.findByRole('complementary', { name: '試卷資訊' });
    fireEvent.click(within(sidebar).getByRole('button', { name: /交卷/ }));
    await flush();

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(appState.dispatch).toHaveBeenCalledTimes(1);
  });

  it('steps to the next blank from the 題號導覽', async () => {
    seedDraft({
      'law-114-01': answered(1),
      'law-114-02': answered(0),
      'law-114-04': answered(2),
    });
    renderAt('/practice/mock-exam?subject=law&year=114&q=2');
    await screen.findByRole('region', { name: '題目與選項' });

    expect(screen.queryByRole('button', { name: '待檢查' })).not.toBeInTheDocument();
    const navigator = screen.getByRole('region', { name: '題號導覽' });

    fireEvent.click(within(navigator).getByRole('button', { name: '下一個未作答' }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=3');
    fireEvent.click(within(navigator).getByRole('button', { name: '下一個未作答' }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=5');
    // From the last blank it comes round to the first one left.
    fireEvent.click(within(navigator).getByRole('button', { name: '下一個未作答' }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114&q=3');
  });

  it('saves the paper to 歷屆試題作答履歷 with the official score, and shows it until deleted', async () => {
    seedAnswers();
    renderAt('/practice/mock-exam?subject=law&year=114');
    const historyLength = window.history.length;
    fireEvent.click(await screen.findByRole('button', { name: '繼續作答（第 3 題）' }));
    await flush();
    // Moving within the paper replaces the entry, so the exam is one stop in history.
    for (const expected of [4, 5]) {
      fireEvent.click(screen.getByRole('button', { name: /下一題/ }));
      await flush();
      expect(router.snapshot.asPath).toBe(
        `/practice/mock-exam?subject=law&year=114&q=${expected}`,
      );
    }
    expect(window.history.length).toBe(historyLength + 1);

    const question = await screen.findByRole('region', { name: '題目與選項' });
    fireEvent.click(
      within(question.closest('article')!).getByRole('button', { name: /^交卷$/ }),
    );
    fireEvent.click(await screen.findByRole('button', { name: '確定交卷' }));
    await flush();

    expect(appState.dispatch).toHaveBeenCalledTimes(1);
    const [{ attempt, results }] = appState.dispatch.mock.calls[0];
    expect(attempt).toMatchObject({
      mode: 'paper',
      subject: 'law',
      year: 114,
      answers: { 'law-114-01': 0, 'law-114-02': 2 },
      elapsedSeconds: 55,
      // 一律給分 counts even unanswered, as on the original 歷屆試題討論版.
      correctCount: 2,
      wrongCount: 1,
      unansweredCount: 2,
    });
    expect(results).toEqual({
      'law-114-01': true,
      'law-114-02': false,
      'law-114-03': false,
      'law-114-04': false,
      'law-114-05': true,
    });
    // The draft stays, every question emptied and marked handed in as one change, so the 交卷
    // goes up as a change of each: another device's answers from before it do not come back.
    const handedIn = storedDraft();
    expect(Object.keys(handedIn).sort()).toEqual(paperIds);
    const stamp = handedIn['law-114-01']?.workAt;
    expect(stamp).toEqual(expect.any(Number));
    for (const entry of Object.values(handedIn)) {
      expect(entry).toEqual({ elapsedSeconds: 0, startedAt: '', workAt: stamp, handedIn: true });
    }
    expect(hasMockExamDraft(handedIn)).toBe(false);
    expect(router.snapshot.asPath).toBe(
      `/practice/mock-exam?subject=law&year=114&result=${encodeURIComponent(attempt.id)}`,
    );

    const result = screen.getByRole('region', { name: /法規 114 年模擬考結果/ });
    expect(result.parentElement?.parentElement).toHaveClass(styles.fullWidth);
    expect(within(result).getByRole('meter', { name: '模擬考分數' })).toHaveAttribute(
      'aria-valuetext', '2.50 分，滿分 100 分',
    );
    expect(within(result).queryByText('答對')).not.toBeInTheDocument();
    expect(within(result).getByText('答錯題數').nextElementSibling).toHaveTextContent('1');
    // Blank 一律給分 questions still score, but remain blank in this statistic.
    expect(within(result).getByText('未作答').nextElementSibling).toHaveTextContent('3');
    expect(screen.getByRole('tab', { name: '錯題統計結果' })).toBeInTheDocument();
    const map = screen.getByRole('complementary', { name: '作答結果題號導覽' });
    expect(within(map).getByRole('link', { name: /查看第 2 題結果/ })).toHaveAttribute(
      'data-wrong',
      'true',
    );
    // A blank 一律給分 question scored, so it is marked like the other correct ones.
    expect(within(map).getByRole('link', { name: /查看第 5 題結果/ })).toHaveAttribute(
      'data-answered',
      'true',
    );
    expect(
      within(map).getByRole('link', { name: /查看第 3 題結果/ }),
    ).not.toHaveAttribute('data-answered');

    // The result took the exam's place: Back lands on the paper's setup.
    expect(window.history.length).toBe(historyLength + 1);
    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114');
    expect(screen.getByRole('button', { name: '開始作答' })).toBeInTheDocument();
  });

  it('reads the saved score and only the three requested statistics on a result URL', async () => {
    appState.state.attempts = [
      {
        id: 'attempt-1',
        mode: 'paper',
        subject: 'law',
        year: 113,
        questionIds: ['law-113-01', 'law-113-02', 'law-113-03'],
        answers: { 'law-113-01': 0, 'law-113-02': 0, 'law-113-03': 1 },
        startedAt: '2026-10-01T00:00:00.000Z',
        submittedAt: '2026-10-01T01:00:00.000Z',
        elapsedSeconds: 60,
        correctCount: 2,
        wrongCount: 1,
        unansweredCount: 0,
      },
    ];
    renderAt('/practice/mock-exam?subject=law&year=113&result=attempt-1');

    const result = await screen.findByRole('region', { name: '法規 113 年模擬考結果' });
    const score = within(result).getByRole('meter', { name: '模擬考分數' });
    expect(score).toHaveAttribute('aria-valuenow', '2.5');
    expect(score).toHaveTextContent('2.50');
    expect([...result.querySelectorAll('dt')].map(element => element.textContent))
      .toEqual(['答錯題數', '未作答', '作答時間']);
    expect(within(result).queryByRole('button')).not.toBeInTheDocument();
    expect(storedDraft('law', 113)).toEqual({});
  });

  it('says so when the result is no longer saved', async () => {
    renderAt('/practice/mock-exam?subject=law&year=114&result=gone');

    expect(
      await screen.findByText('找不到這次的作答結果，可能已從歷屆試題作答履歷清除。'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '回到選卷' }));
    await flush();
    expect(router.snapshot.asPath).toBe('/practice/mock-exam?subject=law&year=114');
  });
});
