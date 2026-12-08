import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/ui';
import { ExamsPage } from '@/features/exams/exams-page';
import type { DiscussionPostDto } from '@/lib/discussion-posts';
import { examsSlug } from '@/lib/question-path';
import { forgetSharedDiscussions } from '@/lib/shared-discussions';
import type { Question } from '@/lib/types';
import { AppStateProvider } from '@/state/app-state';
import { settleCloud, stubCloudFetch, type CloudFetchStub } from '@/test/cloud-fetch';
import { fillRichEditor } from '@/test/rich-editor';

const router = vi.hoisted(() => ({
  isReady: true,
  pathname: '/exams/[[...slug]]',
  query: {} as Record<string, string | string[] | undefined>,
  replace: vi.fn(),
  // Next's push settles once the new place has rendered.
  push: vi.fn(() => Promise.resolve(true)),
}));
// Signed in, so reading reactions also asks which posts this reader reported.
const cloud = vi.hoisted(() => ({
  value: { user: { uid: 'reader-1' }, signIn: async () => {} },
}));

vi.mock('next/router', () => ({ useRouter: () => router }));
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

function question(id: string, questionNumber: number): Question {
  return {
    id,
    subject: 'law',
    year: 114,
    questionNumber,
    topic: '測試主題',
    primaryCategory: '測試分類',
    tags: [],
    text: `${id} 題幹`,
    content: [{ kind: 'text', text: `${id} 題幹` }],
    options: [`${id} A`, `${id} B`, `${id} C`, `${id} D`],
    answerKey: { kind: 'accepted', options: [0] },
    source: { kind: 'sample' },
  };
}

function post(id: string, questionId: string, content: string): DiscussionPostDto {
  return {
    id,
    questionId,
    type: 'explanation',
    content,
    images: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    authorId: `author-of-${id}`,
    authorName: '匿名使用者',
  };
}

const questions = [question('law-114-01', 1), question('law-114-02', 2)];
const sharedPost = post('post-1', 'law-114-01', '共享的詳解');
const secondPost = post('post-2', 'law-114-02', '第二題的詳解');
const readFailure = '無法讀取共享投稿，請檢查網路連線後重試。';
const PAPER = '/discussions/paper/law/114';

let api: CloudFetchStub;

function page() {
  return (
    <ToastProvider>
      <AppStateProvider>
        <ExamsPage questions={questions} />
      </AppStateProvider>
    </ToastProvider>
  );
}

const openTab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));

const answerPaper = (posts: DiscussionPostDto[]) =>
  act(() =>
    api.answer('GET', PAPER, {
      prefix: 'law-114-',
      questionIds: [...new Set(posts.map((item) => item.questionId))],
      posts,
    }),
  );

const reactionCalls = () => api.callsTo('GET', /\/reactions$/);

// jsdom does not scroll.
vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

describe('ExamsPage discussion reads', () => {
  beforeEach(() => {
    forgetSharedDiscussions();
    window.localStorage.clear();
    window.sessionStorage.clear();
    api = stubCloudFetch();
    router.isReady = true;
    router.query = { slug: examsSlug('law-114-01') };
    router.replace.mockReset();
    router.push.mockReset();
  });
  afterEach(() => {
    cleanup();
    forgetSharedDiscussions();
    vi.unstubAllGlobals();
  });

  it("reads each question from its paper's read, with no read of its own", async () => {
    const view = render(page());

    // One read, the paper's, which its tiles need anyway; nothing signed is sent with it.
    expect(api.waiting()).toEqual([`GET ${PAPER}`]);
    expect(api.calls[0].authorization).toBeNull();

    // 下一題 stays in the paper, and shows its posts from the same read at once.
    await answerPaper([sharedPost, secondPost]);
    router.query = { slug: examsSlug('law-114-02'), tab: 'discussion' };
    view.rerender(page());
    expect(screen.getByText('第二題的詳解')).toBeInTheDocument();
    expect(screen.queryByText('正在載入共享投稿…')).not.toBeInTheDocument();
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
  });

  it('marks other questions after loading continuation pages without a click', async () => {
    render(page());
    await act(() =>
      api.answer('GET', PAPER, {
        questionIds: ['law-114-01'],
        posts: [sharedPost],
        incompleteFrom: 'law-114-02',
        nextCursor: 'markers-2',
      }),
    );
    expect(screen.getAllByText('正在載入討論標記…').length).toBeGreaterThan(0);

    await act(() =>
      api.answer('GET', PAPER + '/markers/markers-2', {
        questionIds: ['law-114-02'],
        nextCursor: null,
      }),
    );
    expect(screen.queryByText('正在載入討論標記…')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('group', { name: '題號' })).getByRole('link', {
        name: '第 2 題（有詳解或討論）',
      }),
    ).toBeInTheDocument();
  });

  it('waits for the paper before saying there is no explanation, then shows and counts its posts', async () => {
    render(page());
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(screen.getByText('正在載入詳解…')).toBeInTheDocument();
    expect(screen.queryByText('目前尚無詳解。')).not.toBeInTheDocument();

    await answerPaper([sharedPost]);
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
    expect(screen.queryByText('正在載入詳解…')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /討論區/ })).toHaveTextContent('討論區1');
    expect(
      within(screen.getByRole('group', { name: '題號' })).getByRole('link', {
        name: '第 1 題（有詳解或討論）',
      }),
    ).toBeInTheDocument();
  });

  it("does not take the paper's earlier read for no explanation", async () => {
    const view = render(page());
    await answerPaper([sharedPost]);
    // To the paper's overview and on to the second question: the paper is read anew.
    router.query = { slug: ['law', '114'] };
    view.rerender(page());
    router.query = { slug: examsSlug('law-114-02') };
    view.rerender(page());
    expect(api.waiting()).toEqual([`GET ${PAPER}`]);

    // The earlier read may be stale, so it cannot say this question has none.
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(screen.getByText('正在載入詳解…')).toBeInTheDocument();
    expect(screen.queryByText('目前尚無詳解。')).not.toBeInTheDocument();

    await answerPaper([sharedPost]);
    expect(screen.getByText('目前尚無詳解。')).toBeInTheDocument();
    expect(screen.queryByText('正在載入詳解…')).not.toBeInTheDocument();
  });

  it("shows the question's posts from the paper's earlier read at once", async () => {
    const view = render(page());
    await answerPaper([sharedPost]);
    router.query = { slug: ['law', '114'] };
    view.rerender(page());
    router.query = { slug: examsSlug('law-114-01') };
    view.rerender(page());

    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
    expect(screen.queryByText('正在載入詳解…')).not.toBeInTheDocument();
  });

  it('reads replies, likes and reports once 討論區 opens, until another question is shown', async () => {
    const view = render(page());
    await answerPaper([sharedPost, secondPost]);
    expect(reactionCalls()).toEqual([]);

    openTab(/討論區/);
    expect(api.waiting()).toEqual(['GET /discussions/question/law-114-01/posts/post-1/reactions']);
    await act(() =>
      api.answer('GET', '/discussions/question/law-114-01/posts/post-1/reactions', {
        postId: 'post-1',
        replies: [],
        nextCursor: null,
        likes: 2,
      }),
    );
    // Reports are private: asked for with the reader's token, for this question's posts.
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/discussions/my-reports',
      body: { postIds: ['post-1'] },
      authorization: 'Bearer token-reader-1',
    });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: ['post-1'], likedPostIds: ['post-1'] }),
    );
    expect(screen.getByRole('button', { name: '讚 2' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: '已檢舉' })).toBeDisabled();

    // Flipping tabs keeps what was read instead of reading it again.
    const asked = api.calls.length;
    openTab(/^題目$/);
    openTab(/討論區/);
    await act(() => settleCloud());
    expect(api.calls).toHaveLength(asked);
    expect(screen.getByRole('button', { name: '讚 2' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Another question, on 題目: none, and none for the first one either when it is back.
    openTab(/^題目$/);
    router.query = { slug: examsSlug('law-114-02') };
    view.rerender(page());
    router.query = { slug: examsSlug('law-114-01') };
    view.rerender(page());
    await act(() => settleCloud());
    expect(reactionCalls()).toHaveLength(1);
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
  });

  it("shows the paper's read failure in 討論區 instead of an endless wait", async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    await act(() =>
      api.fail('GET', PAPER, 503, { code: 'unavailable', message: 'Firestore is down' }),
    );

    expect(screen.getByRole('alert')).toHaveTextContent(readFailure);
    expect(screen.queryByText('正在載入共享投稿…')).not.toBeInTheDocument();
  });

  it('says a failed new read for a question the earlier read had no posts of', async () => {
    const view = render(page());
    await answerPaper([sharedPost]);
    // To the paper's overview and on to the second question's 討論區: the new read fails.
    router.query = { slug: ['law', '114'] };
    view.rerender(page());
    router.query = { slug: examsSlug('law-114-02'), tab: 'discussion' };
    view.rerender(page());
    await act(() => api.drop('GET', PAPER));

    // The earlier read has nothing for this question, but it may be out of date.
    expect(screen.getByRole('alert')).toHaveTextContent(readFailure);
    expect(screen.queryByText('正在載入共享投稿…')).not.toBeInTheDocument();

    // The first question's posts in that read still show, without the failure.
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    view.rerender(page());
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it("waits for the paper's new read back from its overview, without the old failure", async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    const view = render(page());
    await act(() => api.drop('GET', PAPER));
    expect(screen.getByRole('alert')).toHaveTextContent(readFailure);

    router.query = { slug: ['law', '114'] };
    view.rerender(page());
    expect(api.waiting()).toEqual([]);

    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    view.rerender(page());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('正在載入共享投稿…')).toBeInTheDocument();

    await answerPaper([sharedPost]);
    expect(screen.queryByText('正在載入共享投稿…')).not.toBeInTheDocument();
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
  });

  it('shows a new post at once, and says others see it within a minute', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    await answerPaper([]);
    // No posts, so no replies or likes to read.
    expect(reactionCalls()).toEqual([]);
    expect(
      screen.getByText(
        '共享投稿會公開顯示給所有使用者；目前僅共享文字，圖片保存在本機筆記。',
      ),
    ).toBeInTheDocument();

    fillRichEditor(screen.getByLabelText('內容'), '我的共享詳解');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    await act(() => settleCloud());
    const sent = api.calls.at(-1)!;
    expect(sent).toMatchObject({
      method: 'POST',
      path: '/discussions/posts',
      authorization: 'Bearer token-reader-1',
    });
    expect(sent.body).toMatchObject({ questionId: 'law-114-01', type: 'explanation' });
    await act(() =>
      api.answer('POST', '/discussions/posts', {
        post: {
          ...post('mine', 'law-114-01', (sent.body as { content: string }).content),
          authorId: 'reader-1',
        },
      }),
    );

    expect(
      await screen.findByText('其他使用者約 1–2 分鐘內就會看到這則內容。'),
    ).toBeInTheDocument();
    expect(screen.getByText('我的共享詳解')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '編輯' })).toBeInTheDocument();
  });

  it('holds back posting, replies, likes and reports while the daily budget is spent', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    await answerPaper([sharedPost]);
    await act(() =>
      api.answer('GET', '/discussions/question/law-114-01/posts/post-1/reactions', {
        postId: 'post-1', replies: [], nextCursor: null, likes: 0,
      }),
    );
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );

    fireEvent.click(screen.getByRole('button', { name: '讚 0' }));
    await act(() => settleCloud());
    await act(() =>
      api.fail('PUT', '/discussions/posts/post-1/like', 503, {
        code: 'resource-exhausted',
        reason: 'daily-budget',
        retryAt: Date.now() + 3_600_000,
      }),
    );

    const paused = /^今天的雲端額度已用完，(?:明天 )?\d{2}:\d{2} 後可以再發文。$/;
    // Said by the list for its buttons, by the compose form, and by the like's toast.
    expect(screen.getAllByText(paused)).toHaveLength(3);
    expect(screen.getByRole('button', { name: '送出共享投稿' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回覆' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '檢舉' })).toBeDisabled();
    // The like went back, and the list keeps what it read.
    expect(screen.getByRole('button', { name: '讚 0' })).toBeDisabled();
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
  });
});
