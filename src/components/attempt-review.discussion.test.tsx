import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttemptReview } from '@/components/attempt-review';
import { ToastProvider } from '@/components/ui/ui';
import type { DiscussionPostDto } from '@/lib/discussion-posts';
import { forgetSharedDiscussions } from '@/lib/shared-discussions';
import type { QuizAttempt } from '@/lib/types';
import { AppStateProvider } from '@/state/app-state';
import { settleCloud, stubCloudFetch, type CloudFetchStub } from '@/test/cloud-fetch';

// Signed in, so reading reactions would also ask for this reader's reports.
const cloud = vi.hoisted(() => ({
  value: { user: { uid: 'reader-1' }, signIn: async () => {} },
}));

vi.mock('@/lib/firebase-client', () => ({
  firebaseConfigurationAvailable: () => true,
  firebaseRunsHere: () => true,
  getFirebaseServices: () => ({
    auth: { currentUser: { uid: 'reader-1', getIdToken: async () => 'token-reader-1' } },
  }),
  firestoreDebugRequested: () => false,
}));
vi.mock('@/components/cloud-sync-provider', () => ({
  useOptionalCloudSync: () => cloud.value,
}));

const options = ['選項 A', '選項 B', '選項 C', '選項 D'];
const questions = [
  {
    id: 'law-114-01',
    year: 114,
    questionNumber: 1,
    text: '第一題',
    options,
    answerKey: { kind: 'accepted' as const, options: [1] },
    explanation: '官方題目詳解',
  },
  {
    id: 'law-114-02',
    year: 114,
    questionNumber: 2,
    text: '第二題',
    options,
    answerKey: { kind: 'accepted' as const, options: [2] },
  },
  {
    id: 'law-114-03',
    year: 114,
    questionNumber: 3,
    text: '第三題',
    options,
    answerKey: { kind: 'accepted' as const, options: [0] },
    explanation: '第三題內建詳解',
  },
];

const attempt: QuizAttempt = {
  id: 'attempt-1',
  mode: 'paper',
  subject: 'law',
  year: 114,
  questionIds: questions.map((question) => question.id),
  answers: { 'law-114-01': 1, 'law-114-02': 0, 'law-114-03': 0 },
  startedAt: '2026-07-25T00:00:00.000Z',
  submittedAt: '2026-07-25T00:01:00.000Z',
  elapsedSeconds: 60,
  correctCount: 2,
  wrongCount: 1,
  unansweredCount: 0,
};

const readFailure = '無法讀取共享投稿，請檢查網路連線後重試。';
const questionPath = (id: string) => '/discussions/question/' + id + '/posts';
let api: CloudFetchStub;

function renderReview() {
  const view = render(
    <ToastProvider>
      <AppStateProvider>
        <AttemptReview attempt={attempt} questions={questions} />
      </AppStateProvider>
    </ToastProvider>,
  );
  const row = (questionId: string) =>
    within(
      view.container.querySelector<HTMLElement>(`[data-question-id="${questionId}"]`)!,
    );
  return { row, unmount: view.unmount };
}

function post(id: string, questionId: string, content: string): DiscussionPostDto {
  return {
    id,
    questionId,
    type: 'explanation',
    content,
    images: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    // One author per post: a second explanation by the same author is folded away.
    authorId: `author-of-${id}`,
    authorName: '匿名使用者',
  };
}

const answerQuestion = (
  id: string,
  posts: DiscussionPostDto[],
  nextCursor: string | null = null,
) =>
  act(() => api.answer('GET', questionPath(id), { questionId: id, posts, nextCursor }));

const open = (row: ReturnType<typeof renderReview>['row'], questionId: string) =>
  fireEvent.click(row(questionId).getByRole('button', { name: '顯示詳解與討論' }));

async function readEarlier(id: string, posts: DiscussionPostDto[]) {
  const earlier = renderReview();
  open(earlier.row, id);
  await answerQuestion(id, posts);
  earlier.unmount();
}

describe('AttemptReview discussion reads', () => {
  beforeEach(() => {
    forgetSharedDiscussions();
    window.sessionStorage.clear();
    api = stubCloudFetch();
  });
  afterEach(() => {
    cleanup();
    forgetSharedDiscussions();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lists every question without reading any discussion', () => {
    const { row } = renderReview();

    expect(
      row('law-114-03').getByRole('button', { name: '顯示詳解與討論' }),
    ).toBeVisible();
    expect(api.calls).toEqual([]);
  });

  it('shows the built-in explanation and a loading status as soon as a row opens', () => {
    const { row } = renderReview();
    open(row, 'law-114-01');

    expect(row('law-114-01').getByText('官方題目詳解')).toBeInTheDocument();
    expect(row('law-114-01').getByRole('status')).toHaveTextContent(
      '正在載入詳解與討論…',
    );
    expect(row('law-114-01').queryByText('尚未有詳解或討論。')).not.toBeInTheDocument();
  });

  it('reads only the opened question, once, and no reactions', async () => {
    const { row } = renderReview();
    open(row, 'law-114-01');
    expect(api.waiting()).toEqual([`GET ${questionPath('law-114-01')}`]);

    await answerQuestion('law-114-01', [post('post-1', 'law-114-01', '共享的解題筆記')]);
    expect(row('law-114-01').getByText('共享的解題筆記')).toBeInTheDocument();
    expect(row('law-114-01').getByText('官方題目詳解')).toBeInTheDocument();
    expect(row('law-114-01').queryByRole('status')).not.toBeInTheDocument();
    expect(api.calls.map((call) => call.path)).toEqual([questionPath('law-114-01')]);
  });

  it('keeps the read while collapsed, so reopening reads nothing', async () => {
    const { row } = renderReview();
    open(row, 'law-114-01');
    await answerQuestion('law-114-01', [post('post-1', 'law-114-01', '共享的解題筆記')]);

    fireEvent.click(row('law-114-01').getByRole('button', { name: '收合詳解與討論' }));
    expect(row('law-114-01').queryByText('共享的解題筆記')).not.toBeInTheDocument();
    expect(row('law-114-01').queryByText('官方題目詳解')).not.toBeInTheDocument();

    open(row, 'law-114-01');
    await act(() => settleCloud());
    expect(row('law-114-01').getByText('共享的解題筆記')).toBeInTheDocument();
    expect(row('law-114-01').queryByRole('status')).not.toBeInTheDocument();
    expect(api.calls).toHaveLength(1);
  });

  it('reads each opened row independently and loads a second page only on click', async () => {
    const { row } = renderReview();
    open(row, 'law-114-01');
    await answerQuestion(
      'law-114-01',
      [post('p1', 'law-114-01', '第一題的筆記')],
      'next',
    );
    expect(api.waiting()).toEqual([]);
    fireEvent.click(row('law-114-01').getByRole('button', { name: '載入更多投稿' }));
    await act(() =>
      api.answer('GET', questionPath('law-114-01') + '/page/next', {
        questionId: 'law-114-01',
        posts: [post('p2', 'law-114-01', '另一則筆記')],
        nextCursor: null,
      }),
    );
    expect(row('law-114-01').getByText('第一題的筆記')).toBeInTheDocument();
    expect(row('law-114-01').getByText('另一則筆記')).toBeInTheDocument();
    open(row, 'law-114-03');
    expect(api.waiting()).toEqual(['GET ' + questionPath('law-114-03')]);
    await answerQuestion('law-114-03', [post('p3', 'law-114-03', '第三題的筆記')]);
    expect(row('law-114-03').getByText('第三題的筆記')).toBeInTheDocument();
  });

  it('says a row without explanation has no discussion only after its read answers', async () => {
    const { row } = renderReview();
    expect(api.calls).toEqual([]);

    open(row, 'law-114-02');
    expect(row('law-114-02').getByRole('status')).toHaveTextContent(
      '正在載入詳解與討論…',
    );
    expect(row('law-114-02').queryByText('尚未有詳解或討論。')).not.toBeInTheDocument();

    await answerQuestion('law-114-02', []);
    expect(row('law-114-02').getByText('尚未有詳解或討論。')).toBeInTheDocument();
    expect(row('law-114-02').queryByRole('status')).not.toBeInTheDocument();
  });

  it("does not take an earlier read's none for no discussion", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-28T12:00:00Z') });
    await readEarlier('law-114-02', []);
    vi.setSystemTime(new Date('2026-11-28T12:02:00Z'));

    const { row } = renderReview();
    open(row, 'law-114-02');
    // Read minutes ago, perhaps out of date: a new read is asked for and waited for.
    expect(api.waiting()).toEqual([`GET ${questionPath('law-114-02')}`]);
    expect(row('law-114-02').getByRole('status')).toHaveTextContent(
      '正在載入詳解與討論…',
    );
    expect(row('law-114-02').queryByText('尚未有詳解或討論。')).not.toBeInTheDocument();

    await answerQuestion('law-114-02', []);
    expect(row('law-114-02').getByText('尚未有詳解或討論。')).toBeInTheDocument();
    expect(row('law-114-02').queryByRole('status')).not.toBeInTheDocument();
  });

  it("shows an earlier read's posts at once and keeps loading until the new read answers", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-28T12:00:00Z') });
    await readEarlier('law-114-02', [post('post-1', 'law-114-02', '先前讀到的筆記')]);
    vi.setSystemTime(new Date('2026-11-28T12:02:00Z'));

    const { row } = renderReview();
    open(row, 'law-114-02');
    expect(row('law-114-02').getByText('先前讀到的筆記')).toBeInTheDocument();
    expect(row('law-114-02').getByRole('status')).toBeInTheDocument();

    await answerQuestion('law-114-02', [
      post('post-1', 'law-114-02', '先前讀到的筆記'),
      post('post-2', 'law-114-02', '後來分享的筆記'),
    ]);
    expect(row('law-114-02').getByText('先前讀到的筆記')).toBeInTheDocument();
    expect(row('law-114-02').getByText('後來分享的筆記')).toBeInTheDocument();
    expect(row('law-114-02').queryByRole('status')).not.toBeInTheDocument();
  });

  it("says a failed read instead of an earlier read's none", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-28T12:00:00Z') });
    await readEarlier('law-114-01', [post('post-1', 'law-114-01', '第一題的筆記')]);
    vi.setSystemTime(new Date('2026-11-28T12:02:00Z'));

    const { row } = renderReview();
    open(row, 'law-114-02');
    await act(() => api.drop('GET', questionPath('law-114-02')));

    // That read has nothing for this row, but it may be out of date.
    expect(row('law-114-02').getByRole('alert')).toHaveTextContent(readFailure);
    expect(row('law-114-02').queryByText('尚未有詳解或討論。')).not.toBeInTheDocument();
    expect(row('law-114-02').queryByRole('status')).not.toBeInTheDocument();

    // A row it has posts of shows them, without the failure.
    open(row, 'law-114-01');
    await act(() => settleCloud());
    expect(row('law-114-01').getByText('第一題的筆記')).toBeInTheDocument();
    expect(row('law-114-01').queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the built-in explanation beside a read failure', async () => {
    const { row } = renderReview();
    open(row, 'law-114-03');
    await act(() =>
      api.fail('GET', questionPath('law-114-03'), 403, {
        code: 'permission-denied',
        message: 'Denied',
      }),
    );

    expect(row('law-114-03').getByRole('alert')).toHaveTextContent(readFailure);
    expect(row('law-114-03').getByText('第三題內建詳解')).toBeInTheDocument();
    expect(row('law-114-03').queryByText('尚未有詳解或討論。')).not.toBeInTheDocument();
  });
});
