/**
 * 討論區: the real hooks of src/lib/shared-discussions.ts (usePaperDiscussions,
 * useSharedDiscussions, useDiscussionPublisher) against the real /api/cloud/discussions routes.
 * Each write is read back from the emulator; each read goes through the hooks' own parsers, and
 * a new page (forgetSharedDiscussions) shows what the server, not this tab's overlay, answers.
 * One account per post: the server keeps posts of one account a minute apart.
 */
import { act, renderHook, type RenderHookResult } from '@testing-library/react';
import { Timestamp } from 'firebase-admin/firestore';
import type { ReactNode } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  forgetSharedDiscussions,
  useDiscussionPublisher,
  usePaperDiscussions,
  useSharedDiscussions,
} from '@/lib/shared-discussions';
import { AppStateProvider } from '@/state/app-state';
import { callsTo, signInAs } from './browser';
import { adminDb, signUp, type Account } from './environment';

const QUESTION = 'law-114-01';
const PAPER = '/discussions/paper/law/114';
const reactionsPath = (id: string) => `/discussions/question/${QUESTION}/posts/${id}/reactions`;
const waitLong = { timeout: 15_000, interval: 50 };

const wrapper = ({ children }: { children: ReactNode }) => (
  <AppStateProvider>{children}</AppStateProvider>
);

async function storedPost(id: string) {
  const snapshot = await adminDb().doc(`discussionPosts/${id}`).get();
  return snapshot.exists ? (snapshot.data() ?? null) : null;
}

/** The ids of an account's posts on the question, as stored. */
async function postsBy(account: Account) {
  const snapshot = await adminDb()
    .collection('discussionPosts')
    .where('authorId', '==', account.uid)
    .get();
  return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
}

const iso = (value: unknown) => {
  expect(value).toBeInstanceOf(Timestamp);
  return (value as Timestamp).toDate().toISOString();
};

/** This tab's own writes as the overlay keeps them (sessionStorage), parsed from the answers. */
function overlay() {
  return JSON.parse(
    window.sessionStorage.getItem('shaneweb:discussion-overlay') ?? 'null',
  ) as {
    posts: Record<string, { questionId: string; post: Record<string, unknown> | null }>;
    replies: Record<string, { postId: string; reply: Record<string, unknown> | null }>;
    likes: Record<string, { liked: boolean }>;
  } | null;
}

/** A new page: no read, no overlay, no pause carried over. */
function newPage() {
  forgetSharedDiscussions();
}

type Shared = ReturnType<typeof useSharedDiscussions>;

function renderQuestion() {
  return renderHook(() => useSharedDiscussions(QUESTION), { wrapper });
}

/** Until the view has read its posts and `shown` holds. */
async function loaded(view: RenderHookResult<Shared, unknown>, shown: () => boolean) {
  await vi.waitFor(() => {
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe('');
    expect(shown()).toBe(true);
  }, waitLong);
}

const postOf = (view: RenderHookResult<Shared, unknown>, id: string) =>
  view.result.current.posts.find((post) => post.id === id);

let author: Account;
let sharer: Account;
let updater: Account;
let reader: Account;
let authorPostId = '';
let sharedPostId = '';
let updatedPostId = '';
let readerPostId = '';
let replyId = '';

beforeAll(async () => {
  [author, sharer, updater, reader] = await Promise.all([
    signUp('discussion-author'),
    signUp('discussion-sharer'),
    signUp('discussion-updater'),
    signUp('discussion-reader'),
  ]);
});

describe('討論區 (shared-discussions.ts → /discussions/*)', () => {
  it("分享 posts a question, and 分享到討論版 creates or updates the author's 題目詳解", async () => {
    // A question post (送出共享投稿 from the publisher).
    signInAs(author);
    newPage();
    const publisher = renderHook(() => useDiscussionPublisher(QUESTION), { wrapper });
    const question = '<p>契約測試：作者的<strong>提問</strong></p>';
    await act(async () => {
      await expect(
        publisher.result.current.publish('question', question),
      ).resolves.toEqual({
        imagesShared: true,
      });
    });
    const [create] = callsTo('POST', '/discussions/posts');
    expect(create).toMatchObject({
      status: 200,
      authorization: `Bearer ${author.idToken}`,
      body: { questionId: QUESTION, type: 'question', content: question },
    });
    const [authored] = await postsBy(author);
    authorPostId = authored.id;
    expect(authored.data).toEqual({
      questionId: QUESTION,
      type: 'question',
      content: question,
      images: [],
      authorId: author.uid,
      authorName: '匿名使用者',
      createdAt: expect.any(Timestamp),
      deleted: false,
    });
    // The answer was this tab's to show at once: the overlay took it as stored.
    expect(overlay()?.posts[authorPostId]?.post).toEqual({
      id: authorPostId,
      questionId: QUESTION,
      type: 'question',
      content: question,
      images: [],
      createdAt: iso(authored.data.createdAt),
      authorId: author.uid,
      authorName: '匿名使用者',
    });
    publisher.unmount();

    // 分享到討論版 with no 題目詳解 of the author's yet: a new one.
    signInAs(sharer);
    newPage();
    const sharing = renderHook(() => useDiscussionPublisher(QUESTION), { wrapper });
    const explanation = '<p>契約測試：分享的詳解</p>';
    await act(async () => {
      await expect(
        sharing.result.current.publish('explanation', explanation),
      ).resolves.toEqual({
        imagesShared: true,
      });
    });
    expect(callsTo('POST', '/discussions/share')[0]).toMatchObject({
      status: 200,
      body: { questionId: QUESTION, content: explanation },
    });
    const [shared] = await postsBy(sharer);
    sharedPostId = shared.id;
    expect(shared.data).toMatchObject({
      questionId: QUESTION,
      type: 'explanation',
      content: explanation,
      images: [],
      authorId: sharer.uid,
      deleted: false,
    });
    expect(overlay()?.posts[sharedPostId]?.post).toMatchObject({
      id: sharedPostId,
      type: 'explanation',
      content: explanation,
    });
    sharing.unmount();

    // 分享到討論版 again over an older 題目詳解 with an image: updated in place, text only.
    signInAs(updater);
    newPage();
    const older = adminDb().collection('discussionPosts').doc();
    updatedPostId = older.id;
    const createdAt = Timestamp.fromMillis(Date.UTC(2026, 10, 1, 8));
    await older.set({
      questionId: QUESTION,
      type: 'explanation',
      content: '<p>契約測試：舊的詳解</p>',
      images: [
        {
          id: 'image-1',
          name: '圖.png',
          type: 'image/png',
          dataUrl: 'https://example.com/a.png',
        },
      ],
      authorId: updater.uid,
      authorName: '匿名使用者',
      createdAt,
      deleted: false,
    });
    const updating = renderHook(() => useDiscussionPublisher(QUESTION), { wrapper });
    const updated = '<p>契約測試：更新的詳解</p>';
    const image = {
      id: 'note-image',
      name: '筆記圖.png',
      type: 'image/png',
      dataUrl: 'data:image/png;base64,AAAA',
    };
    await act(async () => {
      await expect(
        updating.result.current.publish('explanation', updated, [image]),
      ).resolves.toEqual({ imagesShared: false });
    });
    expect(await postsBy(updater)).toHaveLength(1);
    expect(await storedPost(updatedPostId)).toEqual({
      questionId: QUESTION,
      type: 'explanation',
      content: updated,
      images: [],
      authorId: updater.uid,
      authorName: '匿名使用者',
      createdAt,
      deleted: false,
    });
    expect(overlay()?.posts[updatedPostId]?.post).toMatchObject({
      content: updated,
      createdAt: createdAt.toDate().toISOString(),
    });
    updating.unmount();
  });

  it('a reader sees the posts, replies, likes, reports and posts, and a new page reads them back', async () => {
    signInAs(reader);
    newPage();
    let view = renderQuestion();
    await loaded(view, () =>
      Boolean(
        postOf(view, authorPostId) &&
        postOf(view, sharedPostId) &&
        postOf(view, updatedPostId),
      ),
    );
    act(() => view.result.current.openReactions(authorPostId));
    await vi.waitFor(() => expect(postOf(view, authorPostId)).toMatchObject({
      reactionsReady: true, viewerReady: true,
    }), waitLong);
    const authored = await storedPost(authorPostId);
    expect(postOf(view, authorPostId)).toEqual({
      id: authorPostId,
      questionId: QUESTION,
      type: 'question',
      content: authored?.content,
      images: [],
      createdAt: iso(authored?.createdAt),
      likes: 0,
      replies: [],
      reported: false,
      authorId: author.uid,
      authorName: '匿名使用者',
      likedByCurrentUser: false,
      likePending: false,
      ownedByCurrentUser: false,
      hasOlderReplies: false,
      likesLimited: false,
      reactionsReady: true,
      viewerReady: true,
    });
    expect(callsTo('GET', PAPER)[0]).toMatchObject({ status: 200, authorization: null });
    await vi.waitFor(() => {
      expect(callsTo('GET', reactionsPath(authorPostId))[0]).toMatchObject({
        status: 200, authorization: null,
      });
    }, waitLong);
    await vi.waitFor(
      () => expect(callsTo('POST', '/discussions/my-reports')).not.toHaveLength(0),
      waitLong,
    );
    const reports = callsTo('POST', '/discussions/my-reports');
    const checked = reports.flatMap((request) => {
      expect(request).toMatchObject({
        status: 200, authorization: `Bearer ${reader.idToken}`, body: { includeLikes: true },
      });
      const { postIds } = request.body as { postIds: string[] };
      expect(postIds.length).toBeLessThanOrEqual(4);
      return postIds;
    });
    expect(checked).toContain(authorPostId);

    // 回覆
    const reply = '<p>契約測試：讀者的回覆</p>';
    await act(() => view.result.current.addReply(authorPostId, reply));
    expect(
      callsTo('POST', `/discussions/posts/${authorPostId}/replies`)[0],
    ).toMatchObject({
      status: 200,
      body: { content: reply },
    });
    const replies = await adminDb()
      .collection(`discussionPosts/${authorPostId}/replies`)
      .get();
    expect(replies.docs).toHaveLength(1);
    replyId = replies.docs[0].id;
    expect(replies.docs[0].data()).toEqual({
      content: reply,
      authorId: reader.uid,
      authorName: '匿名使用者',
      createdAt: expect.any(Timestamp),
    });
    expect(postOf(view, authorPostId)?.replies).toEqual([
      {
        id: replyId,
        content: reply,
        createdAt: iso(replies.docs[0].data().createdAt),
        authorId: reader.uid,
      },
    ]);

    // 按讚, 收回讚, 按讚
    const likeRef = adminDb().doc(`discussionPosts/${authorPostId}/likes/${reader.uid}`);
    await act(() => view.result.current.toggleLike(authorPostId, false));
    expect(callsTo('PUT', `/discussions/posts/${authorPostId}/like`)[0]).toMatchObject({
      status: 200,
    });
    expect((await likeRef.get()).data()).toEqual({
      userId: reader.uid,
      createdAt: expect.any(Timestamp),
    });
    expect(postOf(view, authorPostId)).toMatchObject({
      likes: 1,
      likedByCurrentUser: true,
    });
    await act(() => view.result.current.toggleLike(authorPostId, true));
    expect(callsTo('DELETE', `/discussions/posts/${authorPostId}/like`)[0]).toMatchObject(
      { status: 200 },
    );
    expect((await likeRef.get()).exists).toBe(false);
    expect(postOf(view, authorPostId)).toMatchObject({
      likes: 0,
      likedByCurrentUser: false,
    });
    await act(() => view.result.current.toggleLike(authorPostId, false));
    expect((await likeRef.get()).exists).toBe(true);

    // 檢舉
    await act(() => view.result.current.reportPost(sharedPostId));
    expect(callsTo('PUT', `/discussions/posts/${sharedPostId}/report`)[0]).toMatchObject({
      status: 200,
    });
    expect(
      (
        await adminDb().doc(`discussionPosts/${sharedPostId}/reports/${reader.uid}`).get()
      ).data(),
    ).toEqual({
      reporterId: reader.uid,
      createdAt: expect.any(Timestamp),
    });
    expect(postOf(view, sharedPostId)?.reported).toBe(true);

    // 送出共享投稿 from 討論區 itself
    const supplement = '<p>契約測試：讀者的補充</p>';
    await act(() => view.result.current.addPost('supplement', supplement));
    expect(callsTo('POST', '/discussions/posts')[0]).toMatchObject({
      status: 200,
      body: { questionId: QUESTION, type: 'supplement', content: supplement },
    });
    const [own] = await postsBy(reader);
    readerPostId = own.id;
    expect(own.data).toMatchObject({
      type: 'supplement',
      content: supplement,
      authorId: reader.uid,
      deleted: false,
    });
    expect(postOf(view, readerPostId)).toMatchObject({
      content: supplement,
      ownedByCurrentUser: true,
    });

    // Refusals reach the toast in the server's own words.
    await act(async () => {
      await expect(
        view.result.current.addPost('question', '<p>契約測試：太快的第二則</p>'),
      ).rejects.toThrow('發文太頻繁，請稍候一分鐘再試。');
    });
    expect(callsTo('POST', '/discussions/posts')[1]).toMatchObject({ status: 429 });
    expect(await postsBy(reader)).toHaveLength(1);
    const sharedBefore = await storedPost(sharedPostId);
    await act(async () => {
      await expect(
        view.result.current.editPost(sharedPostId, '<p>契約測試：改別人的</p>'),
      ).rejects.toThrow('只能修改自己的投稿。');
    });
    expect(callsTo('PATCH', `/discussions/posts/${sharedPostId}`)[0]).toMatchObject({
      status: 403,
    });
    expect(await storedPost(sharedPostId)).toEqual(sharedBefore);
    // A refusal is no spent budget: nothing waits.
    expect(view.result.current.paused).toBe(false);
    view.unmount();

    // A new page: everything above comes from the server's answers now.
    newPage();
    view = renderQuestion();
    await loaded(view, () => Boolean(postOf(view, readerPostId)));
    act(() => view.result.current.openReactions(authorPostId));
    await vi.waitFor(() => {
      expect(postOf(view, authorPostId)).toMatchObject({
        likes: 1,
        likedByCurrentUser: true,
        replies: [{ id: replyId, content: reply, authorId: reader.uid }],
      });
    }, waitLong);
    act(() => view.result.current.openReactions(sharedPostId));
    await vi.waitFor(() => expect(postOf(view, sharedPostId)?.reported).toBe(true), waitLong);
    expect(postOf(view, readerPostId)).toMatchObject({
      content: supplement,
      ownedByCurrentUser: true,
    });
    expect(overlay()).toBeNull();

    // 刪除回覆
    await act(() => view.result.current.deleteReply(authorPostId, replyId));
    expect(
      callsTo('DELETE', `/discussions/posts/${authorPostId}/replies/${replyId}`)[0],
    ).toMatchObject({ status: 200 });
    expect(
      (await adminDb().doc(`discussionPosts/${authorPostId}/replies/${replyId}`).get())
        .exists,
    ).toBe(false);
    expect(postOf(view, authorPostId)?.replies).toEqual([]);
    view.unmount();
  });

  it('the author edits the post, then deletes it', async () => {
    signInAs(author);
    newPage();
    const view = renderQuestion();
    await loaded(view, () => Boolean(postOf(view, authorPostId)));
    expect(postOf(view, authorPostId)?.ownedByCurrentUser).toBe(true);
    const before = await storedPost(authorPostId);

    const edited = '<p>契約測試：改過的提問</p>';
    await act(() => view.result.current.editPost(authorPostId, edited));
    expect(callsTo('PATCH', `/discussions/posts/${authorPostId}`)[0]).toMatchObject({
      status: 200,
      body: { content: edited },
    });
    expect(await storedPost(authorPostId)).toEqual({
      ...before,
      content: edited,
      images: [],
      deleted: false,
    });
    expect(postOf(view, authorPostId)).toMatchObject({
      content: edited,
      createdAt: iso(before?.createdAt),
    });

    await act(() => view.result.current.deletePost(authorPostId));
    expect(callsTo('DELETE', `/discussions/posts/${authorPostId}`)[0]).toMatchObject({
      status: 200,
    });
    expect(await storedPost(authorPostId)).toEqual({
      ...before,
      content: '',
      images: [],
      deleted: true,
      deletedAt: expect.any(Timestamp),
    });
    expect(postOf(view, authorPostId)).toBeUndefined();

    // A view still holding the deleted post: replying to it says it is gone.
    await act(async () => {
      await expect(
        view.result.current.addReply(authorPostId, '<p>契約測試：太晚的回覆</p>'),
      ).rejects.toThrow('這則投稿已刪除。');
    });
    expect(
      callsTo('POST', `/discussions/posts/${authorPostId}/replies`)[0],
    ).toMatchObject({
      status: 409,
    });
    expect(
      (await adminDb().collection(`discussionPosts/${authorPostId}/replies`).get()).size,
    ).toBe(0);
    view.unmount();
  });

  it("the paper's read lists its questions and their posts, deleted ones left out", async () => {
    signInAs(null);
    newPage();
    const view = renderHook(() => usePaperDiscussions('law-114-'), { wrapper });
    await vi.waitFor(() => {
      expect(view.result.current.settled).toBe(true);
      expect(view.result.current.failed).toBe(false);
    }, waitLong);
    expect(callsTo('GET', PAPER)[0]).toMatchObject({ status: 200, authorization: null });
    expect(view.result.current.questionIds.has(QUESTION)).toBe(true);
    const posts = view.result.current.posts.get(QUESTION) ?? [];
    const shown = posts.map((post) => post.id);
    expect(shown).toEqual(
      expect.arrayContaining([sharedPostId, updatedPostId, readerPostId]),
    );
    expect(shown).not.toContain(authorPostId);
    // Newest first, as every list shows them.
    const times = posts.map((post) => post.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    // The same posts the emulator holds for the paper, each as stored.
    const stored = await storedPost(updatedPostId);
    expect(posts.find((post) => post.id === updatedPostId)).toMatchObject({
      type: 'explanation',
      content: stored?.content,
      images: [],
      createdAt: iso(stored?.createdAt),
      authorId: updater.uid,
    });
    view.unmount();
  });
});
