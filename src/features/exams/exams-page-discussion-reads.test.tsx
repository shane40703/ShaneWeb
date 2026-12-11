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
const readFailure = '無法讀取共享投稿，請檢查網路連線後重新整理網頁。';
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

  it("takes the page's read back from the paper's overview, its none too", async () => {
    const view = render(page());
    await answerPaper([sharedPost]);
    // To the paper's overview and on to the second question: the page's read stands.
    router.query = { slug: ['law', '114'] };
    view.rerender(page());
    router.query = { slug: examsSlug('law-114-02') };
    view.rerender(page());
    await act(() => settleCloud());
    expect(api.waiting()).toEqual([]);

    // That read has no explanation for this question, and only a reload reads anew.
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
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

  it('shows a new post at once, and says others see it after a reload', async () => {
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
      await screen.findByText('其他使用者重新整理網頁後就會看到這則內容。'),
    ).toBeInTheDocument();
    expect(screen.getByText('我的共享詳解')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '編輯' })).toBeInTheDocument();
  });

  it('takes no typing in the post box, and no second press, while its post is being sent', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    await answerPaper([]);
    const box = screen.getByLabelText('內容');
    fillRichEditor(box, '我的共享詳解');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    await act(() => settleCloud());
    expect(api.waiting()).toContain('POST /discussions/posts');
    // The box empties once the post is in: what was typed into it meanwhile would go too.
    expect(box).toHaveAttribute('contenteditable', 'false');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: '送出共享投稿' })).toBeDisabled();
    const sent = api.calls.at(-1)!;
    await act(() =>
      api.answer('POST', '/discussions/posts', {
        post: {
          ...post('mine', 'law-114-01', (sent.body as { content: string }).content),
          authorId: 'reader-1',
        },
      }),
    );
    expect(
      await screen.findByText('其他使用者重新整理網頁後就會看到這則內容。'),
    ).toBeInTheDocument();
    expect(box).toHaveAttribute('contenteditable', 'true');
    expect(box).toHaveAttribute('aria-disabled', 'false');
    expect(box).toHaveAttribute('data-empty', 'true');
    expect(screen.getByRole('button', { name: '送出共享投稿' })).toBeEnabled();
    expect(api.callsTo('POST', '/discussions/posts')).toHaveLength(1);
  });

  it('takes no typing in a reply box, and no second press, while its reply is being sent', async () => {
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
    const box = screen.getByLabelText('回覆這則內容');
    fireEvent.change(box, { target: { value: '我的回覆' } });
    fireEvent.click(screen.getByRole('button', { name: '回覆' }));
    await act(() => settleCloud());
    expect(api.waiting()).toContain('POST /discussions/posts/post-1/replies');
    // The box empties once the reply is in: what was typed into it meanwhile would go too.
    expect(box).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '回覆' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '回覆' }));
    await act(() => settleCloud());
    expect(api.callsTo('POST', /\/replies$/)).toHaveLength(1);
    await act(() =>
      api.answer('POST', '/discussions/posts/post-1/replies', {
        reply: { id: 'reply-1', content: '我的回覆', createdAt: '2026-12-11T00:00:00.000Z', authorId: 'reader-1' },
      }),
    );
    expect(box).toHaveValue('');
    expect(box).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '回覆' })).toBeEnabled();
    expect(api.callsTo('POST', /\/replies$/)).toHaveLength(1);
  });

  it('takes no typing in an edited post’s box, and no second press, while the edit is being saved', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    const mine = { ...post('post-1', 'law-114-01', '我的詳解'), authorId: 'reader-1' };
    await answerPaper([mine]);
    await act(() =>
      api.answer('GET', '/discussions/question/law-114-01/posts/post-1/reactions', {
        postId: 'post-1', replies: [], nextCursor: null, likes: 0,
      }),
    );
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    const box = screen.getByLabelText('編輯投稿內容');
    fillRichEditor(box, '修改後的詳解');
    fireEvent.click(screen.getByRole('button', { name: '儲存修改' }));
    await act(() => settleCloud());
    expect(api.waiting()).toContain('PATCH /discussions/posts/post-1');
    // The box closes once the edit is saved: what was typed into it meanwhile would go too.
    expect(box).toHaveAttribute('contenteditable', 'false');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: '儲存修改' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '儲存修改' }));
    await act(() => settleCloud());
    const [sent] = api.callsTo('PATCH', '/discussions/posts/post-1');
    expect(api.callsTo('PATCH', '/discussions/posts/post-1')).toHaveLength(1);
    await act(() =>
      api.answer('PATCH', '/discussions/posts/post-1', {
        post: { ...mine, content: (sent.body as { content: string }).content },
      }),
    );
    expect(screen.queryByLabelText('編輯投稿內容')).not.toBeInTheDocument();
    expect(api.callsTo('PATCH', '/discussions/posts/post-1')).toHaveLength(1);
  });

  it('keeps an edit whose save fails open, as 取消 waits while the edit is being saved', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    const mine = { ...post('post-1', 'law-114-01', '我的詳解'), authorId: 'reader-1' };
    await answerPaper([mine]);
    await act(() =>
      api.answer('GET', '/discussions/question/law-114-01/posts/post-1/reactions', {
        postId: 'post-1', replies: [], nextCursor: null, likes: 0,
      }),
    );
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    fillRichEditor(screen.getByLabelText('編輯投稿內容'), '修改後的詳解');
    const actions = screen.getByRole('button', { name: '儲存修改' }).parentElement!;
    fireEvent.click(within(actions).getByRole('button', { name: '儲存修改' }));
    await act(() => settleCloud());
    expect(api.waiting()).toContain('PATCH /discussions/posts/post-1');
    const cancel = within(actions).getByRole('button', { name: '取消' });
    expect(cancel).toBeDisabled();
    fireEvent.click(cancel);
    await act(() =>
      api.fail('PATCH', '/discussions/posts/post-1', 503, { code: 'unavailable' }),
    );
    expect(await screen.findByText('編輯失敗')).toBeInTheDocument();
    // The edit is still there, to save again or to cancel now.
    expect(screen.getByLabelText('編輯投稿內容')).toHaveTextContent('修改後的詳解');
    expect(within(actions).getByRole('button', { name: '取消' })).toBeEnabled();
    expect(within(actions).getByRole('button', { name: '儲存修改' })).toBeEnabled();
  });

  it('keeps an edit whose save fails open, as 編輯 on another post waits while the edit is being saved', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    // Two of the reader's own posts, of two types: of an author's 題目詳解 only the newest is listed.
    const mine = { ...post('post-1', 'law-114-01', '我的詳解'), authorId: 'reader-1' };
    const other = {
      ...post('post-3', 'law-114-01', '我的觀念補充'),
      authorId: 'reader-1',
      type: 'supplement' as const,
      createdAt: '2026-11-02T00:00:00.000Z',
    };
    await answerPaper([mine, other]);
    for (const id of ['post-1', 'post-3']) {
      await act(() =>
        api.answer('GET', `/discussions/question/law-114-01/posts/${id}/reactions`, {
          postId: id, replies: [], nextCursor: null, likes: 0,
        }),
      );
    }
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    const first = screen.getByText('我的詳解').closest('article')!;
    const second = screen.getByText('我的觀念補充').closest('article')!;
    fireEvent.click(within(first).getByRole('button', { name: '編輯' }));
    fillRichEditor(within(first).getByLabelText('編輯投稿內容'), '修改後的詳解');
    fireEvent.click(within(first).getByRole('button', { name: '儲存修改' }));
    await act(() => settleCloud());
    expect(api.waiting()).toContain('PATCH /discussions/posts/post-1');
    // Pressed now, it would move the edit box to the other post, past the edit being saved.
    const otherEdit = within(second).getByRole('button', { name: '編輯' });
    expect(otherEdit).toBeDisabled();
    expect(within(first).getByRole('button', { name: '編輯' })).toBeDisabled();
    fireEvent.click(otherEdit);
    await act(() =>
      api.fail('PATCH', '/discussions/posts/post-1', 503, { code: 'unavailable' }),
    );
    expect(await screen.findByText('編輯失敗')).toBeInTheDocument();
    // The edit is still there, on its own post and the only one open, to save again.
    expect(screen.getAllByLabelText('編輯投稿內容')).toHaveLength(1);
    expect(within(first).getByLabelText('編輯投稿內容')).toHaveTextContent('修改後的詳解');
    expect(otherEdit).toBeEnabled();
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
    // The like went back, and the list keeps what it read. Its button takes no press, and is
    // aria-disabled, not natively disabled: in a browser that would drop the keyboard focus. jsdom
    // keeps the focus either way, so the attributes are what this checks.
    const like = screen.getByRole('button', { name: '讚 0' });
    expect(like).toHaveAttribute('aria-disabled', 'true');
    expect(like).not.toBeDisabled();
    fireEvent.click(like);
    await act(() => settleCloud());
    expect(api.callsTo('PUT', '/discussions/posts/post-1/like')).toHaveLength(1);
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
  });

  it('keeps the like button busy until the server answers, so 取消 sends nothing meanwhile', async () => {
    router.query = { slug: examsSlug('law-114-01'), tab: 'discussion' };
    render(page());
    await answerPaper([sharedPost]);
    await act(() =>
      api.answer('GET', '/discussions/question/law-114-01/posts/post-1/reactions', {
        postId: 'post-1',
        replies: [],
        nextCursor: null,
        likes: 0,
      }),
    );
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );

    const heart = screen.getByRole('button', { name: '讚 0' });
    fireEvent.click(heart);
    const busy = screen.getByRole('button', { name: '讚 1' });
    expect(busy).toHaveAttribute('aria-pressed', 'true');
    expect(busy).toHaveAttribute('aria-busy', 'true');
    // It takes no press, and is aria-disabled, not natively disabled: in a browser that would send
    // the keyboard focus to the page at every press. jsdom keeps the focus either way, so the
    // attributes are what this checks.
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    expect(busy).not.toBeDisabled();
    fireEvent.click(busy);
    await act(() => settleCloud());
    expect(api.waiting()).toEqual(['PUT /discussions/posts/post-1/like']);

    // Refused: the post shows what the server last said, and takes presses again.
    await act(() =>
      api.fail('PUT', '/discussions/posts/post-1/like', 503, { code: 'unavailable' }),
    );
    const like = screen.getByRole('button', { name: '讚 0' });
    expect(like).toHaveAttribute('aria-pressed', 'false');
    expect(like).not.toHaveAttribute('aria-busy');
    expect(like).toHaveAttribute('aria-disabled', 'false');
    expect(like).not.toBeDisabled();
    expect(await screen.findByText('無法更新按讚')).toBeInTheDocument();
    expect(api.callsTo('DELETE', '/discussions/posts/post-1/like')).toEqual([]);
  });
});
