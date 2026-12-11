import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscussionPostDto } from '@/lib/discussion-posts';
import {
  forgetSharedDiscussions,
  useDiscussionPublisher,
  usePaperDiscussions,
  useSharedDiscussions,
} from '@/lib/shared-discussions';
import { settleCloud, stubCloudFetch, type CloudFetchStub } from '@/test/cloud-fetch';

type Services = {
  auth: { currentUser: { uid: string; getIdToken: () => Promise<string> } | null };
};

const cloud = vi.hoisted(() => ({ user: null as { uid: string } | null }));
// Configured and running, unless a test holds Firebase back as the crawler guard does.
const firebase = vi.hoisted(() => {
  const setup = {
    configured: true,
    services: { auth: { currentUser: null } } as Services | null,
  };
  return { ...setup, getServices: vi.fn(() => firebase.services) };
});

vi.mock('@/lib/firebase-client', () => ({
  firebaseConfigurationAvailable: () => firebase.configured,
  firebaseRunsHere: () => firebase.configured && firebase.services !== null,
  getFirebaseServices: () => firebase.getServices(),
  firestoreDebugRequested: () => false,
}));
vi.mock('@/components/cloud-sync-provider', () => ({
  useOptionalCloudSync: () =>
    cloud.user ? { user: cloud.user, signIn: async () => {} } : null,
}));
// The same state every render, as the app's store keeps it until something changes.
const appState = vi.hoisted(() => ({
  state: { discussionPosts: [] as unknown[] },
  dispatch: vi.fn(),
}));
vi.mock('@/state/app-state', () => ({ useAppState: () => appState }));

const readFailure = '無法讀取共享投稿，請檢查網路連線後重新整理網頁。';
const PAPER = '/discussions/paper/law/114';
const reactionsPath = (id: string) => `/discussions/question/law-114-01/posts/${id}/reactions`;
const REACTIONS = reactionsPath('post-1');
const MINUTE = 60_000;

let api: CloudFetchStub;
let visibility: DocumentVisibilityState = 'visible';

function signIn(uid = 'reader-1') {
  cloud.user = { uid };
  firebase.services = {
    auth: { currentUser: { uid, getIdToken: async () => `token-${uid}` } },
  };
}

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  act(() => document.dispatchEvent(new Event('visibilitychange')));
}

// A post as the API sends it; one author per post unless it says otherwise, since a second
// explanation by the same author is folded away.
function post(id: string, fields: Partial<DiscussionPostDto> = {}): DiscussionPostDto {
  return {
    id,
    questionId: 'law-114-01',
    type: 'explanation',
    content: `${id} 的內容`,
    images: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    authorId: `author-of-${id}`,
    authorName: '匿名使用者',
    ...fields,
  };
}

function paperAnswer(posts: DiscussionPostDto[], questionIds?: string[]) {
  return {
    prefix: 'law-114-',
    questionIds: questionIds ?? [...new Set(posts.map((item) => item.questionId))],
    posts,
  };
}

const answerPaper = (posts: DiscussionPostDto[], questionIds?: string[]) =>
  act(() => api.answer('GET', PAPER, paperAnswer(posts, questionIds)));

const answerReactions = (
  reactions: Record<
    string,
    { replies?: unknown[]; likedBy?: string[]; nextCursor?: string }
  >,
) =>
  act(async () => {
    await Promise.all(
      Object.entries(reactions).map(([postId, value]) =>
        api.answer('GET', reactionsPath(postId), {
          postId,
          replies: value.replies ?? [],
          likes: value.likedBy?.length ?? 0,
          nextCursor: value.nextCursor ?? null,
          likesLimited: false,
        }),
      ),
    );
  });

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Reads the paper once and leaves its read behind, as an earlier view of the page would. */
async function readPaperEarlier(posts: DiscussionPostDto[]) {
  const earlier = renderHook(() => usePaperDiscussions('law-114-'));
  await answerPaper(posts);
  earlier.unmount();
}

beforeEach(() => {
  forgetSharedDiscussions();
  window.sessionStorage.clear();
  api = stubCloudFetch();
  cloud.user = null;
  firebase.configured = true;
  firebase.services = { auth: { currentUser: null } };
  firebase.getServices.mockClear();
  appState.dispatch.mockClear();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter in the pollers
});
afterEach(() => {
  cleanup();
  forgetSharedDiscussions();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useSharedDiscussions', () => {
  it("reads the question's paper, once, after rendering", () => {
    const { result } = renderHook(() => useSharedDiscussions('law-114-01'));

    expect(api.waiting()).toEqual([`GET ${PAPER}`]);
    expect(api.calls[0].authorization).toBeNull();
    expect(result.current.loading).toBe(true);
  });

  it('reads nothing when no question is on screen, and waits for nothing', () => {
    const { result } = renderHook(() => useSharedDiscussions(null));

    expect(api.calls).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(result.current.posts).toEqual([]);
  });

  it('starts no Firebase just to render, with or without a question or a paper', () => {
    renderHook(() => ({
      question: useSharedDiscussions(null),
      paper: usePaperDiscussions(null),
    }));
    expect(firebase.getServices).not.toHaveBeenCalled();

    // Firebase starts for a read alone, in an effect, and not to learn it may run.
    renderHook(() => useSharedDiscussions('law-114-01'));
    expect(firebase.getServices).toHaveBeenCalled();
  });

  it("reads each post's replies and likes, and the reader's reports, by default", async () => {
    signIn();
    const { result } = renderHook(() => useSharedDiscussions('law-114-01'));
    await answerPaper([post('post-1'), post('post-2')]);

    expect(api.waiting()).toEqual([`GET ${REACTIONS}`, `GET ${reactionsPath('post-2')}`]);
    await answerReactions({
      'post-1': {
        likedBy: ['reader-1', 'reader-2'],
        replies: [
          {
            id: 'reply-2',
            content: '後來的回覆',
            createdAt: '2026-11-02T00:00:00.000Z',
            authorId: 'u2',
          },
          {
            id: 'reply-1',
            content: '先來的回覆',
            createdAt: '2026-11-01T12:00:00.000Z',
            authorId: 'u1',
          },
        ],
      },
      'post-2': {},
    });
    // Signed in: which of these posts the reader reported, privately.
    expect(api.waiting()).toEqual(['POST /discussions/my-reports']);
    expect(api.calls.at(-1)).toMatchObject({
      body: { postIds: ['post-1', 'post-2'] },
      authorization: 'Bearer token-reader-1',
    });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', {
        reportedPostIds: ['post-2'],
        likedPostIds: ['post-1'],
      }),
    );

    expect(result.current.posts).toEqual([
      expect.objectContaining({
        id: 'post-1',
        likes: 2,
        likedByCurrentUser: true,
        reported: false,
        replies: [
          expect.objectContaining({ id: 'reply-1' }),
          expect.objectContaining({ id: 'reply-2' }),
        ],
      }),
      expect.objectContaining({ id: 'post-2', likes: 0, reported: true }),
    ]);
  });

  it('reads three previews and only fetches older replies or another post on demand', async () => {
    const { result } = renderHook(() => useSharedDiscussions('law-114-01'));
    await answerPaper(
      ['post-1', 'post-2', 'post-3', 'post-4', 'post-5'].map((id) => post(id)),
    );
    expect(api.waiting()).toEqual(
      ['post-1', 'post-2', 'post-3'].map((id) => `GET ${reactionsPath(id)}`),
    );
    const reply = (id: string, day: number) => ({
      id,
      content: id,
      authorId: 'u1',
      createdAt: `2026-11-0${day}T00:00:00.000Z`,
    });
    await answerReactions({
      'post-1': { nextCursor: 'MT~Mg~cg.sig', replies: [reply('new', 2)] },
      'post-2': {},
      'post-3': {},
    });
    expect(api.waiting()).toEqual([]);
    const older = `${REACTIONS}/MT~Mg~cg.sig`;
    let work: Promise<void>;
    act(() => {
      work = result.current.loadMoreReplies('post-1');
      void result.current.loadMoreReplies('post-1');
    });
    expect(api.waiting()).toEqual([`GET ${older}`]);
    await act(async () => {
      await api.answer('GET', older, {
        postId: 'post-1',
        replies: [reply('old', 1)],
        nextCursor: null,
      });
      await work;
    });
    expect(result.current.posts[0].replies.map((item) => item.id)).toEqual([
      'old',
      'new',
    ]);
    expect(result.current.posts[0].hasOlderReplies).toBe(false);
    act(() => result.current.openReactions('post-5'));
    expect(api.waiting()).toEqual([`GET ${reactionsPath('post-5')}`]);
    await answerReactions({ 'post-5': {} });
    expect(result.current.posts[3].reactionsReady).toBe(false);
    expect(result.current.posts[4].reactionsReady).toBe(true);
  });

  it('asks for the reports at once when the reader signs in with 討論區 open', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    const { result, rerender } = renderHook(() =>
      useSharedDiscussions('law-114-01'),
    );
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': {} });
    // Signed out, there are no reports to ask about.
    expect(api.waiting()).toEqual([]);

    signIn();
    rerender();
    await act(() => settleCloud());
    expect(api.waiting()).toEqual(['POST /discussions/my-reports']);
    expect(api.calls.at(-1)).toMatchObject({
      path: '/discussions/my-reports',
      body: { postIds: ['post-1'] },
      authorization: 'Bearer token-reader-1',
    });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: ['post-1'], likedPostIds: [] }),
    );
    expect(result.current.posts[0].reported).toBe(true);
  });

  it('reads the posts alone with reactions off', async () => {
    signIn();
    const { result } = renderHook(() =>
      useSharedDiscussions('law-114-01', { reactions: false }),
    );
    expect(result.current.loading).toBe(true);
    await answerPaper([post('post-1')]);

    expect(api.calls.map((call) => call.path)).toEqual([PAPER]);
    expect(result.current.loading).toBe(false);
    expect(result.current.posts).toEqual([
      expect.objectContaining({
        id: 'post-1',
        content: 'post-1 的內容',
        replies: [],
        likes: 0,
        likedByCurrentUser: false,
        reported: false,
      }),
    ]);
  });

  it('reads reactions once, and none once they are turned off or another question shows', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    const { result, rerender } = renderHook(
      ({ questionId, reactions }) =>
        useSharedDiscussions(questionId, { reactions }),
      { initialProps: { questionId: 'law-114-01', reactions: true } },
    );
    await answerPaper([post('post-1'), post('post-2', { questionId: 'law-114-02' })]);
    await answerReactions({ 'post-1': { likedBy: ['someone'] } });
    expect(result.current.posts[0]).toMatchObject({ likes: 1 });

    // Not read again while it shows: only a page load reads it anew.
    await advance(MINUTE);
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);

    rerender({ questionId: 'law-114-01', reactions: false });
    expect(result.current.posts[0]).toMatchObject({
      likes: 0,
      likedByCurrentUser: false,
    });
    await advance(3 * MINUTE);
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);

    rerender({ questionId: 'law-114-02', reactions: false });
    await advance(3 * MINUTE);
    expect(api.callsTo('GET', /reactions$/)).toHaveLength(1);
  });

  it("takes the page's earlier read, its none too, without reading again", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    await readPaperEarlier([post('post-1')]);
    await advance(20 * MINUTE);

    const { result } = renderHook(() => ({
      shown: useSharedDiscussions('law-114-01', { reactions: false }),
      none: useSharedDiscussions('law-114-02', { reactions: false }),
    }));
    // However old, the page's read stands for every later view: only a reload reads anew.
    await act(async () => {});
    expect(result.current.shown).toMatchObject({
      loading: false,
      posts: [expect.objectContaining({ id: 'post-1' })],
    });
    expect(result.current.none).toMatchObject({ loading: false, posts: [], error: '' });
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
    expect(api.waiting()).toEqual([]);
  });

  it('with waitForServer, keeps loading until the page reads the paper, and reads it once', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    const { result } = renderHook(() =>
      useSharedDiscussions('law-114-01', { reactions: false, waitForServer: true }),
    );
    expect(result.current.loading).toBe(true);
    await answerPaper([post('post-1'), post('post-2')]);
    expect(result.current.loading).toBe(false);
    expect(result.current.posts.map((item) => item.id)).toEqual(['post-1', 'post-2']);

    // Another view of the paper, twenty minutes on, takes that read without asking again.
    await advance(20 * MINUTE);
    const other = renderHook(() =>
      useSharedDiscussions('law-114-02', { reactions: false, waitForServer: true }),
    );
    await act(async () => {});
    expect(other.result.current).toMatchObject({ loading: false, posts: [] });
    expect(api.calls).toHaveLength(1);
  });

  it('settles on no posts when Firebase is configured but held back', () => {
    firebase.services = null;
    const { result } = renderHook(() => {
      const paper = usePaperDiscussions('law-114-');
      return {
        question: useSharedDiscussions('law-114-01'),
        fromPaper: useSharedDiscussions('law-114-01', { paper }),
        paper,
      };
    });

    expect(api.calls).toEqual([]);
    expect(result.current.question).toMatchObject({
      enabled: true,
      loading: false,
      posts: [],
      error: '',
    });
    expect(result.current.fromPaper).toMatchObject({
      loading: false,
      posts: [],
      error: '',
    });
    expect(result.current.paper).toMatchObject({ ready: true, settled: true, error: '' });
    expect([...result.current.paper.questionIds]).toEqual([]);
  });

  it('says a failed read, and the next view of the paper reads it, since the page has none', async () => {
    const first = renderHook(() =>
      useSharedDiscussions('law-114-01', { reactions: false, waitForServer: true }),
    );
    await act(() =>
      api.fail('GET', PAPER, 503, { code: 'unavailable', message: 'Firestore is down' }),
    );
    expect(first.result.current).toMatchObject({
      loading: false,
      posts: [],
      error: readFailure,
    });
    first.unmount();

    const second = renderHook(() =>
      useSharedDiscussions('law-114-01', { reactions: false, waitForServer: true }),
    );
    expect(api.waiting()).toEqual([`GET ${PAPER}`]);
    await answerPaper([post('post-1')]);
    expect(second.result.current).toMatchObject({ loading: false, error: '' });
    expect(second.result.current.posts).toEqual([expect.objectContaining({ id: 'post-1' })]);
  });

  it('keeps the local fallback without Firebase configuration, and fetches nothing', async () => {
    firebase.configured = false;
    const { result } = renderHook(() => useSharedDiscussions('law-114-01'));
    expect(result.current).toMatchObject({ enabled: false, loading: false, posts: [] });

    await act(() => result.current.addPost('question', '  本機提問\n'));
    await act(() => result.current.toggleLike('post-1', false));
    await act(() => result.current.reportPost('post-1'));
    expect(appState.dispatch.mock.calls.map(([action]) => action.type)).toEqual([
      'add-discussion-post',
      'like-discussion-post',
      'report-discussion-post',
    ]);
    expect(appState.dispatch.mock.calls[0][0].post).toMatchObject({
      questionId: 'law-114-01',
      type: 'question',
      content: '  本機提問\n',
      images: [],
    });
    expect(appState.dispatch.mock.calls[0][0].post.id).toMatch(/^post-\d{4}-/);
    expect(api.calls).toEqual([]);
  });
});

describe("useSharedDiscussions with its paper's posts", () => {
  function renderQuestion(
    questionId: string | null,
    { reactions = false, prefix = 'law-114-' as string | null } = {},
  ) {
    return renderHook(
      ({ questionId: shown, prefix: paperPrefix }) => {
        const paper = usePaperDiscussions(paperPrefix);
        return { paper, question: useSharedDiscussions(shown, { paper, reactions }) };
      },
      { initialProps: { questionId, prefix } },
    );
  }

  it('loads marker pages automatically, retries a failed marker page on request, and loads posts on demand', async () => {
    const { result, rerender } = renderQuestion('law-114-01');
    const q2 = 'law-114-02';
    const questionPath = '/discussions/question/' + q2 + '/posts';
    await act(() =>
      api.answer('GET', PAPER, {
        ...paperAnswer([post('p1'), post('p2', { questionId: q2 })]),
        incompleteFrom: q2,
        nextCursor: 'markers-2',
      }),
    );
    expect(api.waiting()).toEqual(['GET ' + PAPER + '/markers/markers-2']);
    await act(() => api.drop('GET', PAPER + '/markers/markers-2'));
    expect(result.current.paper.markerError).toBe(readFailure);
    expect(api.waiting()).toEqual([]);
    expect(result.current.question.posts.map((p) => p.id)).toEqual(['p1']);

    rerender({ questionId: q2, prefix: 'law-114-' });
    expect(api.waiting()).toEqual(['GET ' + questionPath]);
    await act(() =>
      api.answer('GET', questionPath, {
        questionId: q2,
        posts: [post('p2', { questionId: q2 })],
        nextCursor: 'posts-2',
      }),
    );
    expect(result.current.question.hasMorePosts).toBe(true);
    expect(api.waiting()).toEqual([]);
    act(() => void result.current.question.loadMorePosts());
    await act(() =>
      api.answer('GET', questionPath + '/page/posts-2', {
        questionId: q2,
        nextCursor: null,
        posts: [post('p3', { questionId: q2, createdAt: '2026-10-01T00:00:00.000Z' })],
      }),
    );
    expect(result.current.question.posts.map((p) => p.id)).toEqual(['p2', 'p3']);
    expect(result.current.question.hasMorePosts).toBe(false);
    expect(result.current.paper.questionIds.has('law-114-03')).toBe(false);

    act(() => void result.current.paper.loadMoreMarkers());
    await act(() =>
      api.answer('GET', PAPER + '/markers/markers-2', {
        questionIds: ['law-114-03'],
        nextCursor: 'markers-3',
      }),
    );
    expect(result.current.paper.questionIds.has('law-114-03')).toBe(true);
    expect(api.waiting()).toEqual(['GET ' + PAPER + '/markers/markers-3']);
    await act(() =>
      api.answer('GET', PAPER + '/markers/markers-3', {
        questionIds: ['law-114-05'],
        nextCursor: null,
      }),
    );
    expect(result.current.paper.questionIds.has('law-114-05')).toBe(true);
    expect(result.current.paper.hasMoreMarkers).toBe(false);
    expect(result.current.paper.canRefreshMarkers).toBe(true);
    rerender({ questionId: 'law-114-04', prefix: 'law-114-' });
    // An old marker list can predate a just-published post.
    expect(api.waiting()).toEqual(['GET /discussions/question/law-114-04/posts']);
  });

  it('keeps marker pages for the page: none read again back from another paper or 歷屆試題', async () => {
    const first = renderQuestion('law-114-01');
    await act(() =>
      api.answer('GET', PAPER, {
        ...paperAnswer([post('p1')]),
        incompleteFrom: 'law-114-02',
        nextCursor: 'markers-2',
      }),
    );
    await act(() =>
      api.answer('GET', PAPER + '/markers/markers-2', {
        questionIds: ['law-114-05'],
        nextCursor: null,
      }),
    );
    expect(first.result.current.paper.questionIds.has('law-114-05')).toBe(true);

    // Another paper and back, then away from 歷屆試題 and back: nothing is read again.
    first.rerender({ questionId: 'law-113-01', prefix: 'law-113-' });
    await act(() =>
      api.answer('GET', '/discussions/paper/law/113', {
        prefix: 'law-113-',
        questionIds: [],
        posts: [],
      }),
    );
    first.rerender({ questionId: 'law-114-01', prefix: 'law-114-' });
    first.unmount();
    const again = renderQuestion('law-114-01');
    await act(async () => {});
    expect(api.waiting()).toEqual([]);
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
    expect(api.callsTo('GET', PAPER + '/markers/markers-2')).toHaveLength(1);
    expect(again.result.current.paper.questionIds.has('law-114-05')).toBe(true);
  });

  it('reads no posts of its own, and takes them from the paper', async () => {
    const { result, rerender } = renderQuestion('law-114-01');
    expect(api.waiting()).toEqual([`GET ${PAPER}`]);
    expect(result.current.question).toMatchObject({ loading: true, posts: [] });

    await answerPaper([post('post-1'), post('post-2', { questionId: 'law-114-02' })]);
    expect(result.current.question).toMatchObject({
      loading: false,
      posts: [expect.objectContaining({ id: 'post-1', content: 'post-1 的內容' })],
    });

    // The next question of the paper shows at once, from the same read.
    rerender({ questionId: 'law-114-02', prefix: 'law-114-' });
    expect(result.current.question).toMatchObject({
      loading: false,
      posts: [expect.objectContaining({ id: 'post-2' })],
    });
    rerender({ questionId: 'law-114-03', prefix: 'law-114-' });
    expect(result.current.question).toMatchObject({ loading: false, posts: [] });
    expect(api.calls).toHaveLength(1);
  });

  it('lists the posts as every reader does: newest first, one explanation per author', async () => {
    const { result } = renderQuestion('law-114-01');
    await answerPaper(
      [
        post('old', { createdAt: '2026-11-01T00:00:00.000Z' }),
        post('new', { createdAt: '2026-11-03T00:00:00.000Z' }),
        post('first-copy', {
          authorId: 'author-1',
          createdAt: '2026-11-01T12:00:00.000Z',
        }),
        post('latest-copy', {
          authorId: 'author-1',
          createdAt: '2026-11-02T00:00:00.000Z',
        }),
        // The same author on another question is another explanation.
        post('elsewhere', { questionId: 'law-114-02', authorId: 'author-1' }),
      ],
      // 提問 or malformed posts the server could not list still mark their question.
      ['law-114-01', 'law-114-02', 'law-114-05'],
    );

    expect(result.current.question.posts.map((item) => item.id)).toEqual([
      'new',
      'latest-copy',
      'old',
    ]);
    expect(result.current.paper.posts.get('law-114-02')?.map((item) => item.id)).toEqual([
      'elsewhere',
    ]);
    expect([...result.current.paper.questionIds]).toEqual([
      'law-114-01',
      'law-114-02',
      'law-114-05',
    ]);
  });

  it("takes the page's read back from the paper's overview, its none too", async () => {
    const { result, rerender } = renderQuestion('law-114-02');
    await answerPaper([post('post-1')]);
    // To the paper's overview and back: the page's read stands, and nothing is read again.
    rerender({ questionId: null, prefix: null });
    rerender({ questionId: 'law-114-02', prefix: 'law-114-' });
    await act(async () => {});
    expect(api.waiting()).toEqual([]);
    expect(result.current.paper).toMatchObject({ ready: true, settled: true });
    expect(result.current.question).toMatchObject({ loading: false, posts: [] });

    rerender({ questionId: 'law-114-01', prefix: 'law-114-' });
    expect(result.current.question).toMatchObject({
      loading: false,
      posts: [expect.objectContaining({ id: 'post-1' })],
    });
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
  });

  it("takes the paper's failure for its own", async () => {
    const { result } = renderQuestion('law-114-01');
    await act(() =>
      api.fail('GET', PAPER, 503, {
        code: 'resource-exhausted',
        reason: 'daily-budget',
        retryAt: Date.now() + 3_600_000,
      }),
    );

    // A spent budget, not the connection: it says so.
    expect(result.current.question).toMatchObject({
      loading: false,
      posts: [],
      error: '今天的雲端額度已用完，暫時無法讀取共享投稿，額度恢復後重新整理網頁即可。',
      paused: true,
    });
  });

  it('says the posts are unavailable, not the connection, on a deployment without the key', async () => {
    const { result } = renderHook(() =>
      useSharedDiscussions('law-114-01', { reactions: false, waitForServer: true }),
    );
    await act(() =>
      api.fail('GET', PAPER, 503, {
        code: 'unavailable',
        reason: 'not-configured',
        message: 'Cloud is not configured on this deployment',
      }),
    );
    expect(result.current).toMatchObject({
      loading: false,
      posts: [],
      error: '共享投稿暫時無法使用。',
    });
  });

  it("reads reactions for the question's posts alone, by their ids", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderHook(() => {
      const paper = usePaperDiscussions('law-114-');
      return { question: useSharedDiscussions('law-114-01', { paper }) };
    });
    await answerPaper([post('post-1'), post('post-2', { questionId: 'law-114-02' })]);
    expect(api.waiting()).toEqual([`GET ${REACTIONS}`]);
    await answerReactions({ 'post-1': { likedBy: ['reader-1'] } });
    expect(api.calls.at(-1)).toMatchObject({
      path: '/discussions/my-reports',
      body: { postIds: ['post-1'] },
    });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: ['post-1'] }),
    );

    expect(result.current.question.posts).toEqual([
      expect.objectContaining({ id: 'post-1', likes: 1, likedByCurrentUser: true }),
    ]);
  });
});

describe('usePaperDiscussions', () => {
  it('is ready once its paper is read, and reads another paper anew', async () => {
    const { result, rerender } = renderHook(({ prefix }) => usePaperDiscussions(prefix), {
      initialProps: { prefix: 'law-114-' },
    });
    expect(api.waiting()).toEqual([`GET ${PAPER}`]);
    expect(result.current).toMatchObject({ ready: false, settled: false, error: '' });

    await answerPaper([post('post-3', { questionId: 'law-114-03' })]);
    expect(result.current).toMatchObject({ ready: true, settled: true });
    expect([...result.current.questionIds]).toEqual(['law-114-03']);

    rerender({ prefix: 'law-113-' });
    expect(result.current).toMatchObject({ ready: false, settled: false });
    expect(api.waiting()).toEqual(['GET /discussions/paper/law/113']);
    await act(() =>
      api.answer('GET', '/discussions/paper/law/113', {
        prefix: 'law-113-',
        questionIds: [],
        posts: [],
      }),
    );
    expect(result.current).toMatchObject({ ready: true, settled: true, error: '' });
  });

  it("shows the page's read back from its overview, without reading again", async () => {
    const { result, rerender } = renderHook(
      ({ prefix }: { prefix: string | null }) => usePaperDiscussions(prefix),
      { initialProps: { prefix: 'law-114-' as string | null } },
    );
    await answerPaper([post('post-3', { questionId: 'law-114-03' })]);

    // The paper's overview reads nothing; back on the paper, the page's read shows again.
    rerender({ prefix: null });
    rerender({ prefix: 'law-114-' });
    await act(async () => {});
    expect(api.waiting()).toEqual([]);
    expect(result.current).toMatchObject({ ready: true, settled: true });
    expect([...result.current.questionIds]).toEqual(['law-114-03']);
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
  });

  it('drops an earlier failure once the paper is read anew', async () => {
    const { result, rerender } = renderHook(
      ({ prefix }: { prefix: string | null }) => usePaperDiscussions(prefix),
      { initialProps: { prefix: 'law-114-' as string | null } },
    );
    await act(() => api.drop('GET', PAPER));
    expect(result.current).toMatchObject({
      ready: true,
      settled: true,
      error: readFailure,
    });

    rerender({ prefix: null });
    rerender({ prefix: 'law-114-' });
    expect(result.current).toMatchObject({ ready: false, settled: false, error: '' });
    await answerPaper([post('post-3', { questionId: 'law-114-03' })]);
    expect(result.current).toMatchObject({ ready: true, settled: true, error: '' });
  });

  it('reads a paper once per page load: not every minute, nor when the tab or network comes back', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    renderHook(() => usePaperDiscussions('law-114-'));
    await answerPaper([]);

    await advance(10 * MINUTE);
    setVisibility('hidden');
    await advance(3 * MINUTE);
    setVisibility('visible');
    act(() => window.dispatchEvent(new Event('online')));
    await act(async () => {});
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
    expect(api.waiting()).toEqual([]);
  });

  it("is ready, with an error, when the paper's read fails with nothing read before", async () => {
    const { result, rerender } = renderHook(({ prefix }) => usePaperDiscussions(prefix), {
      initialProps: { prefix: 'law-114-' },
    });
    await act(() =>
      api.fail('GET', PAPER, 503, {
        code: 'resource-exhausted',
        reason: 'firestore-quota',
      }),
    );
    // Firestore's own daily quota: a spent budget, said as one.
    expect(result.current).toMatchObject({
      ready: true,
      settled: true,
      failed: true,
      error: '今天的雲端額度已用完，暫時無法讀取共享投稿，額度恢復後重新整理網頁即可。',
    });

    rerender({ prefix: 'law-113-' });
    expect(result.current).toMatchObject({ ready: false, error: '' });
  });

  it('waits for nothing without a paper, without Firebase, or outside the catalog', () => {
    const overview = renderHook(() => usePaperDiscussions(null));
    expect(overview.result.current).toMatchObject({ ready: true, settled: true });

    const unknown = renderHook(() => usePaperDiscussions('law-099-'));
    expect(unknown.result.current).toMatchObject({
      ready: true,
      settled: true,
      error: '',
    });

    firebase.configured = false;
    const local = renderHook(() => usePaperDiscussions('law-114-'));
    expect(local.result.current).toMatchObject({ ready: true, settled: true });
    expect(api.calls).toEqual([]);
  });
});

describe('discussion writes', () => {
  function renderPage(questionId = 'law-114-01') {
    return renderHook(() => {
      const paper = usePaperDiscussions('law-114-');
      return {
        paper,
        question: useSharedDiscussions(questionId, {
          paper,
          reactions: true,
        }),
      };
    });
  }

  it('posts through the API and shows the stored post until the page loads again', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([]);

    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = result.current.question.addPost('explanation', '\n  新的詳解\n');
    });
    // The request leaves once the ID token is ready.
    await act(() => settleCloud());
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/discussions/posts',
      body: { questionId: 'law-114-01', type: 'explanation', content: '\n  新的詳解\n' },
      authorization: 'Bearer token-reader-1',
    });
    const stored = post('mine', { content: '\n  新的詳解\n', authorId: 'reader-1' });
    await act(() => api.answer('POST', '/discussions/posts', { post: stored }));
    await act(() => done);

    expect(result.current.question.posts).toEqual([
      expect.objectContaining({ id: 'mine', ownedByCurrentUser: true }),
    ]);
    expect(result.current.paper.questionIds.has('law-114-01')).toBe(true);
    expect(window.sessionStorage.getItem('shaneweb:discussion-overlay')).toContain(
      'mine',
    );

    // The page reads the posts no more, so the post stays over its one read, past the eight
    // minutes a page load would still show it for.
    await advance(20 * MINUTE);
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
    expect(result.current.question.posts.map((item) => item.id)).toEqual(['mine']);
    expect(window.sessionStorage.getItem('shaneweb:discussion-overlay')).toContain(
      'mine',
    );
  });

  it("keeps this tab's own posts across a page load, for eight minutes", () => {
    const now = Date.now();
    window.sessionStorage.setItem(
      'shaneweb:discussion-overlay',
      JSON.stringify({
        posts: {
          shared: { questionId: 'law-114-01', post: post('shared'), at: now - 1_000 },
          expired: {
            questionId: 'law-114-01',
            post: post('expired'),
            at: now - 8 * MINUTE - 1_000,
          },
          broken: null,
        },
        replies: {},
        likes: {},
      }),
    );
    const { result } = renderHook(() =>
      useSharedDiscussions('law-114-01', { reactions: false }),
    );

    expect(result.current.posts.map((item) => item.id)).toEqual(['shared']);
  });

  it("shares a note as the author's one explanation, text only", async () => {
    signIn();
    const { result } = renderHook(() => useDiscussionPublisher('law-114-01'));
    const image = {
      id: 'image-1',
      name: '筆記.png',
      type: 'image/png',
      dataUrl: 'data:image/png;base64,aGVsbG8=',
    };

    let shared: Promise<{ imagesShared: boolean }> = Promise.resolve({
      imagesShared: true,
    });
    act(() => {
      shared = result.current.publish('explanation', '我的筆記', [image]);
    });
    await act(async () => {});
    expect(api.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/discussions/share',
      body: { questionId: 'law-114-01', content: '我的筆記' },
      authorization: 'Bearer token-reader-1',
    });
    await act(() =>
      api.answer('POST', '/discussions/share', {
        post: post('mine', { content: '我的筆記', authorId: 'reader-1' }),
        created: true,
      }),
    );
    // The text is shared; the images stay in the note on this device.
    await expect(shared).resolves.toEqual({ imagesShared: false });

    await expect(result.current.publish('explanation', '', [image])).rejects.toThrow(
      '目前方案無法共享圖片。請加入文字後再分享；圖片仍會保存在本機筆記。',
    );
    await expect(result.current.publish('explanation', ' \n ')).rejects.toThrow(
      '請先輸入要分享的內容或加入圖片。',
    );
    firebase.services = { auth: { currentUser: null } };
    await expect(result.current.publish('explanation', '登出後分享')).rejects.toThrow(
      '請先使用 Google 登入後再分享。',
    );
    expect(api.calls).toHaveLength(1);
  });

  it('likes at once, and takes the like back when the server refuses', async () => {
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );

    let liked: Promise<void> = Promise.resolve();
    act(() => {
      liked = result.current.question.toggleLike('post-1', false);
      liked.catch(() => undefined);
    });
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: true,
    });
    await act(() => settleCloud());
    expect(api.waiting()).toEqual(['PUT /discussions/posts/post-1/like']);
    await act(() =>
      api.fail('PUT', '/discussions/posts/post-1/like', 409, {
        code: 'failed-precondition',
        reason: 'post-inactive',
        message: '這則投稿目前無法回覆或互動。',
      }),
    );

    await expect(liked).rejects.toThrow('這則投稿目前無法回覆或互動。');
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 0,
      likedByCurrentUser: false,
    });

    // A post the server says is deleted leaves at once.
    act(() => {
      liked = result.current.question.toggleLike('post-1', false);
      liked.catch(() => undefined);
    });
    await act(() => settleCloud());
    await act(() =>
      api.fail('PUT', '/discussions/posts/post-1/like', 409, {
        code: 'failed-precondition',
        reason: 'post-deleted',
        message: '這則投稿已刪除。',
      }),
    );
    await expect(liked).rejects.toThrow('這則投稿已刪除。');
    expect(result.current.question.posts).toEqual([]);
  });

  it('takes one like or unlike of a post at a time, so failed ones show the answered state', async () => {
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 0,
      likedByCurrentUser: false,
      likePending: false,
    });
    const like = '/discussions/posts/post-1/like';
    const presses: Array<Promise<void>> = [];
    const press = (liked: boolean) =>
      act(() => {
        const pressed = result.current.question.toggleLike('post-1', liked);
        pressed.catch(() => undefined);
        presses.push(pressed);
      });

    // 按讚, then 取消 before the server answered.
    press(false);
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: true,
      likePending: true,
    });
    press(true);
    await act(() => settleCloud());
    // Every request sent fails, the first one first.
    for (const method of ['PUT', 'DELETE']) {
      if (api.waiting().includes(`${method} ${like}`)) {
        await act(() => api.fail(method, like, 503, { code: 'unavailable' }));
      }
    }
    await act(() => Promise.allSettled(presses));
    // No like went through: none shows.
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 0,
      likedByCurrentUser: false,
      likePending: false,
    });
    // The 取消 pressed while the like was on its way did nothing: one request went out.
    expect(api.callsTo('PUT', like)).toHaveLength(1);
    expect(api.callsTo('DELETE', like)).toHaveLength(0);
    await expect(presses[0]).rejects.toThrow('無法連線到伺服器，請檢查網路連線後再試。');
    await expect(presses[1]).resolves.toBeUndefined();

    // Answered, the post takes presses again: a like the server takes, then an unlike it
    // refuses, which puts back that like.
    press(false);
    await act(() => settleCloud());
    await act(() => api.answer('PUT', like, { liked: true }));
    await act(() => presses[2]);
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: true,
      likePending: false,
    });
    press(true);
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 0,
      likedByCurrentUser: false,
      likePending: true,
    });
    press(false);
    await act(() => settleCloud());
    expect(api.waiting()).toEqual([`DELETE ${like}`]);
    await act(() => api.fail('DELETE', like, 503, { code: 'unavailable' }));
    await act(() => Promise.allSettled(presses));
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: true,
      likePending: false,
    });
    expect(api.callsTo('PUT', like)).toHaveLength(2);
    expect(api.callsTo('DELETE', like)).toHaveLength(1);
  });

  it("reads the posts, each post's replies and likes, and the reader's own, once per page load", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([
      post('post-1', { createdAt: '2026-11-04T00:00:00.000Z' }),
      post('post-2', { createdAt: '2026-11-03T00:00:00.000Z' }),
      post('post-3', { createdAt: '2026-11-02T00:00:00.000Z' }),
      post('post-4', { createdAt: '2026-11-01T00:00:00.000Z' }),
    ]);
    await answerReactions({ 'post-1': { likedBy: ['reader-1'] }, 'post-2': {}, 'post-3': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: ['post-1'] }),
    );

    // Ten minutes with 討論區 open, then the page hidden and shown again: nothing is read
    // again, neither the posts nor their replies, likes or the reader's own like and report.
    await advance(10 * MINUTE);
    setVisibility('hidden');
    await advance(5 * MINUTE);
    setVisibility('visible');
    await act(async () => {});
    expect(api.waiting()).toEqual([]);
    expect(api.callsTo('GET', PAPER)).toHaveLength(1);
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);
    expect(api.callsTo('POST', '/discussions/my-reports')).toHaveLength(1);
    expect(result.current.question.posts[0]).toMatchObject({
      id: 'post-1',
      likes: 1,
      likedByCurrentUser: true,
    });

    // An older post opened on request is read once, alone.
    act(() => result.current.question.openReactions('post-4'));
    expect(api.waiting()).toEqual([`GET ${reactionsPath('post-4')}`]);
    await answerReactions({ 'post-4': {} });
    expect(api.calls.at(-1)).toMatchObject({
      path: '/discussions/my-reports',
      body: { postIds: ['post-4'] },
    });
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);
  });

  it("keeps the reader's own like and its count until the page loads again", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': { likedBy: ['reader-2'] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: false,
    });
    const toggle = async (liked: boolean) => {
      let pending: Promise<void> = Promise.resolve();
      act(() => {
        pending = result.current.question.toggleLike('post-1', liked);
      });
      await act(() => settleCloud());
      await act(() =>
        api.answer(liked ? 'DELETE' : 'PUT', '/discussions/posts/post-1/like', {
          liked: !liked,
        }),
      );
      await act(() => pending);
    };

    await toggle(false);
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 2,
      likedByCurrentUser: true,
    });
    // Twenty minutes on, no count is read again: the like and its count stay as pressed.
    for (let minute = 0; minute < 20; minute += 1) {
      await advance(MINUTE);
      if (api.waiting().includes(`GET ${PAPER}`)) await answerPaper([post('post-1')]);
    }
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 2,
      likedByCurrentUser: true,
    });
    await toggle(true);
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: false,
    });
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);
    expect(api.callsTo('POST', '/discussions/my-reports')).toHaveLength(1);
  });

  it("keeps this tab's own replies and deletions until the page loads again", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    const reply = (id: string, content = id) => ({
      id,
      content,
      createdAt: '2026-11-27T12:00:00.000Z',
      authorId: 'reader-1',
    });
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': { replies: [reply('older')] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    const run = async (
      action: () => Promise<void>,
      method: string,
      path: string,
      body: unknown,
    ) => {
      let pending: Promise<void> = Promise.resolve();
      act(() => {
        pending = action();
      });
      await act(async () => {});
      await act(() => api.answer(method, path, body));
      await act(() => pending);
    };
    await run(
      () => result.current.question.addReply('post-1', '我的回覆'),
      'POST',
      '/discussions/posts/post-1/replies',
      { reply: reply('mine', '我的回覆') },
    );
    await run(
      () => result.current.question.deleteReply('post-1', 'older'),
      'DELETE',
      '/discussions/posts/post-1/replies/older',
      { ok: true },
    );
    expect(result.current.question.posts[0].replies.map((item) => item.id)).toEqual(['mine']);

    // Twenty minutes on, with the replies never read again: both stay as done here.
    for (let minute = 0; minute < 20; minute += 1) {
      await advance(MINUTE);
      if (api.waiting().includes(`GET ${PAPER}`)) await answerPaper([post('post-1')]);
    }
    expect(result.current.question.posts[0].replies.map((item) => item.id)).toEqual(['mine']);
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);
  });

  it("keeps the count of the reader's own like across a page load", async () => {
    signIn();
    window.sessionStorage.setItem(
      'shaneweb:discussion-overlay',
      JSON.stringify({
        posts: {},
        replies: {},
        likes: {
          'post-1/reader-1': {
            postId: 'post-1',
            uid: 'reader-1',
            liked: true,
            likes: 2,
            at: Date.now() - 1_000,
          },
        },
      }),
    );
    const { result } = renderHook(() => useSharedDiscussions('law-114-01'));
    await answerPaper([post('post-1')]);
    // The copy read is still from before the like, which the server already has.
    await answerReactions({ 'post-1': { likedBy: ['reader-2'] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: ['post-1'] }),
    );
    expect(result.current.posts[0]).toMatchObject({ likes: 2, likedByCurrentUser: true });
  });

  it("drops this tab's own replies and likes older than eight minutes at a page load", async () => {
    signIn();
    const now = Date.now();
    const reply = (id: string) => ({
      id,
      content: id,
      createdAt: '2026-11-28T12:00:00.000Z',
      authorId: 'reader-1',
    });
    window.sessionStorage.setItem(
      'shaneweb:discussion-overlay',
      JSON.stringify({
        posts: {},
        replies: {
          recent: { postId: 'post-1', reply: reply('recent'), at: now - MINUTE },
          old: { postId: 'post-1', reply: reply('old'), at: now - 9 * MINUTE },
        },
        likes: {
          'post-1/reader-1': {
            postId: 'post-1',
            uid: 'reader-1',
            liked: true,
            likes: 9,
            at: now - 9 * MINUTE,
          },
        },
      }),
    );
    const { result } = renderHook(() => useSharedDiscussions('law-114-01'));
    await answerPaper([post('post-1')]);
    // Past eight minutes every copy has the like: the read's count stands.
    await answerReactions({ 'post-1': { likedBy: ['reader-2', 'reader-1'] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: ['post-1'] }),
    );
    expect(result.current.posts[0]).toMatchObject({ likes: 2, likedByCurrentUser: true });
    expect(result.current.posts[0].replies.map((item) => item.id)).toEqual(['recent']);
  });

  it('reads nothing again when 歷屆試題 is left and opened again on the same page', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const first = renderPage();
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': { likedBy: ['reader-2'] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    let liked: Promise<void> = Promise.resolve();
    act(() => {
      liked = first.result.current.question.toggleLike('post-1', false);
    });
    await act(() => settleCloud());
    await act(() => api.answer('PUT', '/discussions/posts/post-1/like', { liked: true }));
    await act(() => liked);
    first.unmount();

    // Twenty minutes on another page, then back: the replies, the likes and the reader's own
    // like are not read again, and the like stays as pressed.
    await advance(20 * MINUTE);
    const again = renderPage();
    if (api.waiting().includes(`GET ${PAPER}`)) await answerPaper([post('post-1')]);
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);
    expect(api.callsTo('POST', '/discussions/my-reports')).toHaveLength(1);
    expect(again.result.current.question.posts[0]).toMatchObject({
      likes: 2,
      likedByCurrentUser: true,
    });
  });

  it('keeps a like the server has not answered off the stored copy', async () => {
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    const stored = () =>
      (
        JSON.parse(
          window.sessionStorage.getItem('shaneweb:discussion-overlay') ?? '{"likes":{}}',
        ) as { likes: Record<string, unknown> }
      ).likes;
    let liked: Promise<void> = Promise.resolve();
    act(() => {
      liked = result.current.question.toggleLike('post-1', false);
    });
    // Shown at once, but a reload now shows the server's state, without this like.
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 1,
      likedByCurrentUser: true,
    });
    expect(stored()).toEqual({});
    await act(() => settleCloud());
    await act(() => api.answer('PUT', '/discussions/posts/post-1/like', { liked: true }));
    await act(() => liked);
    expect(stored()).toMatchObject({ 'post-1/reader-1': { liked: true, likes: 1 } });
  });

  it('keeps the count of a like made here after signing out', async () => {
    signIn();
    const { result, rerender } = renderPage();
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': { likedBy: ['reader-2'] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    let liked: Promise<void> = Promise.resolve();
    act(() => {
      liked = result.current.question.toggleLike('post-1', false);
    });
    await act(() => settleCloud());
    await act(() => api.answer('PUT', '/discussions/posts/post-1/like', { liked: true }));
    await act(() => liked);

    // Signed out, the count still has the like, as the server's does: nothing reads it again.
    cloud.user = null;
    firebase.services = { auth: { currentUser: null } };
    rerender();
    expect(result.current.question.posts[0]).toMatchObject({
      likes: 2,
      likedByCurrentUser: false,
    });
  });

  it('reads a failed first read again only when asked to', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1')]);
    await act(() => api.drop('GET', REACTIONS));
    await act(() => settleCloud());
    await act(() => api.drop('POST', '/discussions/my-reports'));
    expect(result.current.question.posts[0]).toMatchObject({
      reactionsReady: false,
      viewerReady: false,
    });

    // Minutes of polls and the page coming back read neither again.
    for (let minute = 0; minute < 10; minute += 1) {
      await advance(MINUTE);
      if (api.waiting().includes(`GET ${PAPER}`)) await answerPaper([post('post-1')]);
    }
    setVisibility('hidden');
    setVisibility('visible');
    await advance(0);
    if (api.waiting().includes(`GET ${PAPER}`)) await answerPaper([post('post-1')]);
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(1);
    expect(api.callsTo('POST', '/discussions/my-reports')).toHaveLength(1);

    // 載入回覆與按讚 reads both once more.
    act(() => result.current.question.openReactions('post-1'));
    await answerReactions({ 'post-1': { likedBy: ['reader-1'] } });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: ['post-1'] }),
    );
    expect(result.current.question.posts[0]).toMatchObject({
      reactionsReady: true,
      viewerReady: true,
      likes: 1,
      likedByCurrentUser: true,
    });
    expect(api.callsTo('GET', REACTIONS)).toHaveLength(2);
  });

  it('explains a failed write in Chinese, and pauses every write while a budget is spent', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    const publisher = renderHook(() => useDiscussionPublisher('law-114-01'));
    await answerPaper([post('post-1')]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );

    const attempt = async (fail: () => Promise<void>) => {
      let pending: Promise<void> = Promise.resolve();
      act(() => {
        pending = result.current.question.addReply('post-1', '回覆內容');
        pending.catch(() => undefined);
      });
      await act(() => settleCloud());
      await act(fail);
      return pending;
    };
    const replies = '/discussions/posts/post-1/replies';
    await expect(
      attempt(() =>
        api.fail('POST', replies, 429, {
          code: 'resource-exhausted',
          reason: 'content-limit',
          message: '回覆太頻繁，請稍候幾秒再試。',
          retryAt: Date.now() + 10_000,
        }),
      ),
    ).rejects.toThrow('回覆太頻繁，請稍候幾秒再試。');
    expect(result.current.question.paused).toBe(false);
    // Today's replies used up: the server names no time, and the toast adds this clock's.
    await expect(
      attempt(() =>
        api.fail('POST', replies, 429, {
          code: 'resource-exhausted',
          reason: 'daily-content-limit',
          message: '今天的回覆次數已達上限。',
          retryAt: Date.parse('2026-11-29T08:00:00Z'),
        }),
      ),
    ).rejects.toThrow(/^今天的回覆次數已達上限，(?:明天 )?\d{2}:\d{2} 後可以再試。$/);
    expect(result.current.question.paused).toBe(false);
    await expect(attempt(() => api.drop('POST', replies))).rejects.toThrow(
      '無法連線到伺服器，請檢查網路連線後再試。',
    );
    // Firestore's own failed precondition, as the server passes it on: no post was deleted.
    await expect(
      attempt(() =>
        api.fail('POST', replies, 409, {
          code: 'failed-precondition',
          message: 'Firestore precondition failed',
        }),
      ),
    ).rejects.toThrow(/^請稍後再試。$/);

    // The next midnight Pacific, when the budget comes back (16:00 in Taipei).
    const reset = Date.parse('2026-11-29T08:00:00Z');
    await expect(
      attempt(() =>
        api.fail('POST', replies, 503, {
          code: 'resource-exhausted',
          reason: 'daily-budget',
          message: 'The cloud used its daily budget',
          retryAt: reset,
        }),
      ),
    ).rejects.toThrow(/^今天的雲端額度已用完，(?:明天 )?\d{2}:\d{2} 後可以再發文。$/);
    expect(result.current.question).toMatchObject({ paused: true, pausedUntil: reset });
    expect(publisher.result.current).toMatchObject({ paused: true, pausedUntil: reset });
    // The list keeps what it read.
    expect(result.current.question.posts.map((item) => item.id)).toEqual(['post-1']);

    // No read comes in the page to lift it: each is made once per page load.
    await advance(MINUTE);
    expect(result.current.question.paused).toBe(true);
    expect(publisher.result.current.paused).toBe(true);

    // Nothing can ask sooner without a write: the buttons stay off until the time the
    // server named (a reload, or an edit that goes through, ends it early).
    await advance(30 * MINUTE);
    expect(result.current.question.paused).toBe(true);
    await advance(reset - Date.now() - 1);
    expect(result.current.question.paused).toBe(true);
    await advance(1);
    expect(result.current.question).toMatchObject({ paused: false, pausedUntil: null });
    expect(publisher.result.current.paused).toBe(false);
  });

  it('a public read refused for the share of requests without an account pauses no writes', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    const publisher = renderHook(() => useDiscussionPublisher('law-114-01'));
    await act(() =>
      api.fail('GET', PAPER, 503, {
        code: 'resource-exhausted',
        reason: 'anonymous-budget',
        retryAt: Date.parse('2026-11-29T08:00:00Z'),
      }),
    );
    // The reads say the budget is spent; posting runs on the rest of it and stays on.
    expect(result.current.question).toMatchObject({
      error: '今天的雲端額度已用完，暫時無法讀取共享投稿，額度恢復後重新整理網頁即可。',
      paused: false,
      pausedUntil: null,
    });
    expect(publisher.result.current.paused).toBe(false);
  });

  it("pauses writes five minutes, not until the reset, for Firestore's own quota", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    const publisher = renderHook(() => useDiscussionPublisher('law-114-01'));
    // On Blaze a RESOURCE_EXHAUSTED is a passing throttle, though the server names the reset.
    await act(() =>
      api.fail('GET', PAPER, 503, {
        code: 'resource-exhausted',
        reason: 'firestore-quota',
        retryAt: Date.parse('2026-11-29T08:00:00Z'),
      }),
    );
    const until = Date.parse('2026-11-28T12:05:00Z');
    expect(result.current.question).toMatchObject({ paused: true, pausedUntil: until });
    expect(publisher.result.current).toMatchObject({ paused: true, pausedUntil: until });
    await advance(5 * MINUTE);
    expect(result.current.question).toMatchObject({ paused: false, pausedUntil: null });
    expect(publisher.result.current.paused).toBe(false);
  });

  it("never shortens a pause until the reset for Firestore's own quota", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([
      post('post-1', { createdAt: '2026-11-04T00:00:00.000Z' }),
      post('post-2', { createdAt: '2026-11-03T00:00:00.000Z' }),
      post('post-3', { createdAt: '2026-11-02T00:00:00.000Z' }),
      post('post-4', { createdAt: '2026-11-01T00:00:00.000Z' }),
    ]);
    await answerReactions({ 'post-1': {}, 'post-2': {}, 'post-3': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    const reset = Date.parse('2026-11-29T08:00:00Z');
    let reply: Promise<void> = Promise.resolve();
    act(() => {
      reply = result.current.question.addReply('post-1', '回覆內容');
      reply.catch(() => undefined);
    });
    await act(() => settleCloud());
    await act(() =>
      api.fail('POST', '/discussions/posts/post-1/replies', 503, {
        code: 'resource-exhausted',
        reason: 'daily-budget',
        retryAt: reset,
      }),
    );
    expect(result.current.question).toMatchObject({ paused: true, pausedUntil: reset });
    // An older post opened on request misses the CDN and meets Firestore's own throttle.
    act(() => result.current.question.openReactions('post-4'));
    await act(() =>
      api.fail('GET', reactionsPath('post-4'), 503, {
        code: 'resource-exhausted',
        reason: 'firestore-quota',
        retryAt: reset,
      }),
    );
    await act(() => settleCloud());
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    expect(result.current.question).toMatchObject({ paused: true, pausedUntil: reset });
    await advance(10 * MINUTE);
    expect(result.current.question.paused).toBe(true);
  });

  it("drops this tab's own copy of a post the server says is gone", async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([]);
    const stored = post('mine', { content: '我的詳解', authorId: 'reader-1' });
    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = result.current.question.addPost('explanation', '我的詳解');
    });
    await act(() => settleCloud());
    await act(() => api.answer('POST', '/discussions/posts', { post: stored }));
    await act(() => done);
    // Deleted from another device: this page reads nothing again, and the overlay keeps it.
    await advance(MINUTE);
    expect(result.current.question.posts.map((item) => item.id)).toEqual(['mine']);

    let edit: Promise<void> = Promise.resolve();
    act(() => {
      edit = result.current.question.editPost('mine', '改過的詳解');
      edit.catch(() => undefined);
    });
    await act(() => settleCloud());
    await act(() =>
      api.fail('PATCH', '/discussions/posts/mine', 409, {
        code: 'failed-precondition',
        reason: 'post-deleted',
        message: '這則投稿已刪除。',
      }),
    );
    await expect(edit).rejects.toThrow('這則投稿已刪除。');
    expect(result.current.question.posts).toEqual([]);
  });

  it('unmarks a question once this tab deleted every post the read had for it', async () => {
    signIn();
    const { result } = renderPage();
    await answerPaper([post('mine', { authorId: 'reader-1' })]);
    expect(result.current.paper.questionIds.has('law-114-01')).toBe(true);

    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.question.deletePost('mine');
    });
    await act(async () => {});
    await act(() => api.answer('DELETE', '/discussions/posts/mine', { ok: true }));
    await act(() => pending);
    expect(result.current.question.posts).toEqual([]);
    expect(result.current.paper.questionIds.has('law-114-01')).toBe(false);
  });

  it('says a read refused for the address’s daily allowance is not the connection', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    const { result } = renderHook(() => usePaperDiscussions('law-114-'));
    await act(() =>
      api.fail('GET', PAPER, 429, {
        code: 'resource-exhausted',
        reason: 'ip-daily-limit',
        retryAt: Date.parse('2026-11-29T08:00:00Z'),
      }),
    );
    expect(result.current.error).toMatch(
      /^這個網路今天讀取共享投稿的次數已達上限，(?:明天 )?\d{2}:\d{2} 後重新整理網頁即可讀取。$/,
    );
  });

  it('lifts the pause as soon as a write goes through', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1', { authorId: 'reader-1' })]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );

    const edit = async (settle: () => Promise<void>) => {
      let pending: Promise<void> = Promise.resolve();
      act(() => {
        pending = result.current.question.editPost('post-1', '修改後的詳解');
        pending.catch(() => undefined);
      });
      await act(() => settleCloud());
      await act(settle);
      return pending;
    };
    const path = '/discussions/posts/post-1';
    await expect(
      edit(() =>
        api.fail('PATCH', path, 429, {
          code: 'resource-exhausted',
          reason: 'account-daily-limit',
          retryAt: Date.parse('2026-11-29T08:00:00Z'),
        }),
      ),
    ).rejects.toThrow(/^今天的雲端額度已用完/);
    expect(result.current.question.paused).toBe(true);

    // 編輯 is not held back while paused, and one that goes through shows the budget is back.
    await edit(() =>
      api.answer('PATCH', path, {
        post: post('post-1', { authorId: 'reader-1', content: '修改後的詳解' }),
      }),
    );
    expect(result.current.question).toMatchObject({ paused: false, pausedUntil: null });
  });

  it('sends nothing for an edit that leaves the text as shown, and keeps its own copy as it was', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1', { authorId: 'reader-1' })]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    const sent = api.calls.length;

    // The text as the paper's read shows it: nothing sent, nothing kept.
    await act(() => result.current.question.editPost('post-1', 'post-1 的內容'));
    expect(api.calls).toHaveLength(sent);
    expect(window.sessionStorage.getItem('shaneweb:discussion-overlay')).toBeNull();

    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.question.editPost('post-1', '修改後的詳解');
    });
    await act(() => settleCloud());
    await act(() =>
      api.answer('PATCH', '/discussions/posts/post-1', {
        post: post('post-1', { authorId: 'reader-1', content: '修改後的詳解' }),
      }),
    );
    await act(() => pending);
    const kept = window.sessionStorage.getItem('shaneweb:discussion-overlay');
    expect(kept).toContain('修改後的詳解');

    // This tab's own copy as shown: nothing sent again, and the copy keeps its time.
    await advance(MINUTE);
    await act(() => result.current.question.editPost('post-1', '修改後的詳解'));
    expect(api.callsTo('PATCH', '/discussions/posts/post-1')).toHaveLength(1);
    expect(window.sessionStorage.getItem('shaneweb:discussion-overlay')).toBe(kept);
    expect(result.current.question.posts[0].content).toBe('修改後的詳解');
  });

  it('edits, deletes, replies and reports through the API, showing each result at once', async () => {
    signIn();
    const { result } = renderPage();
    await answerPaper([post('post-1', { authorId: 'reader-1' })]);
    await answerReactions({ 'post-1': {} });
    await act(() =>
      api.answer('POST', '/discussions/my-reports', { reportedPostIds: [], likedPostIds: [] }),
    );
    expect(result.current.question.posts[0].ownedByCurrentUser).toBe(true);

    const run = async (
      action: () => Promise<void>,
      method: string,
      path: string,
      body: unknown,
    ) => {
      let pending: Promise<void> = Promise.resolve();
      act(() => {
        pending = action();
      });
      await act(async () => {});
      await act(() => api.answer(method, path, body));
      await act(() => pending);
    };

    await run(
      () => result.current.question.editPost('post-1', '修改後的詳解'),
      'PATCH',
      '/discussions/posts/post-1',
      { post: post('post-1', { authorId: 'reader-1', content: '修改後的詳解' }) },
    );
    expect(api.calls.at(-1)?.body).toEqual({ content: '修改後的詳解' });
    expect(result.current.question.posts[0].content).toBe('修改後的詳解');

    await run(
      () => result.current.question.addReply('post-1', '我的回覆'),
      'POST',
      '/discussions/posts/post-1/replies',
      {
        reply: {
          id: 'reply-1',
          content: '我的回覆',
          createdAt: '2026-11-28T12:00:00.000Z',
          authorId: 'reader-1',
        },
      },
    );
    expect(result.current.question.posts[0].replies).toEqual([
      expect.objectContaining({ id: 'reply-1', content: '我的回覆' }),
    ]);

    await run(
      () => result.current.question.deleteReply('post-1', 'reply-1'),
      'DELETE',
      '/discussions/posts/post-1/replies/reply-1',
      { ok: true },
    );
    expect(result.current.question.posts[0].replies).toEqual([]);

    await run(
      () => result.current.question.reportPost('post-1'),
      'PUT',
      '/discussions/posts/post-1/report',
      { reported: true },
    );
    expect(result.current.question.posts[0].reported).toBe(true);

    await run(
      () => result.current.question.deletePost('post-1'),
      'DELETE',
      '/discussions/posts/post-1',
      { ok: true },
    );
    expect(result.current.question.posts).toEqual([]);
    expect(
      api.calls.every(
        (call) => call.method === 'GET' || call.authorization === 'Bearer token-reader-1',
      ),
    ).toBe(true);
  });
});

describe('discussion first-page cache', () => {
  const path = (id: string) => '/discussions/question/' + id + '/posts';
  const open = (id: string) =>
    renderHook(() => useSharedDiscussions(id, { reactions: false, questionOnly: true }));
  const answer = (id: string, posts: DiscussionPostDto[] = []) =>
    act(() => api.answer('GET', path(id), { questionId: id, posts, nextCursor: null }));

  it('evicts the oldest idle question while preserving observed, recent and in-flight reads', async () => {
    const observed = 'law-114-01';
    const pending = 'law-114-02';
    const oldest = 'law-114-03';
    open(observed);
    await answer(observed);
    open(pending).unmount();
    for (let number = 3; number <= 39; number++) {
      const id = 'law-114-' + String(number).padStart(2, '0');
      const question = open(id);
      await answer(id);
      question.unmount();
    }
    open('law-114-39');
    open(observed);
    open(pending);
    expect(api.callsTo('GET', path('law-114-39'))).toHaveLength(1);
    expect(api.callsTo('GET', path(observed))).toHaveLength(1);
    expect(api.callsTo('GET', path(pending))).toHaveLength(1);
    await answer(pending);
    open(oldest);
    expect(api.callsTo('GET', path(oldest))).toHaveLength(2);
    await answer(oldest);
  });

  it('discards a large legacy response when the last reader leaves it', async () => {
    const id = 'law-114-01';
    const question = open(id);
    const images = [{
      id: 'img',
      type: 'image/png',
      name: 'legacy',
      dataUrl: 'https://example.org/' + 'x'.repeat(550_000),
    }];
    await answer(id, ['a', 'b', 'c', 'd'].map((key) => post(key, { images })));
    expect(question.result.current.posts).toHaveLength(4);
    question.unmount();
    open(id);
    expect(api.callsTo('GET', path(id))).toHaveLength(2);
    await answer(id);
  });

  it('waits for a read the page dropped again, instead of taking it for none', async () => {
    const row = renderHook(
      ({ id }: { id: string | null }) =>
        useSharedDiscussions(id, { reactions: false, questionOnly: true, waitForServer: true }),
      { initialProps: { id: 'law-114-01' as string | null } },
    );
    await answer('law-114-01', [post('p1')]);
    expect(row.result.current.posts).toHaveLength(1);

    // Closed, and 37 other questions read since: the page dropped its read.
    row.rerender({ id: null });
    for (let number = 2; number <= 38; number++) {
      const id = 'law-114-' + String(number).padStart(2, '0');
      const other = open(id);
      await answer(id);
      other.unmount();
    }
    row.rerender({ id: 'law-114-01' });
    expect(api.callsTo('GET', path('law-114-01'))).toHaveLength(2);
    expect(row.result.current).toMatchObject({ loading: true, posts: [] });
    await answer('law-114-01', [post('p1')]);
    expect(row.result.current.loading).toBe(false);
    expect(row.result.current.posts).toHaveLength(1);
  });
});
