// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { discussionDocumentSegment } from '@/lib/discussion-posts';
import { fakeRequest, fakeResponse, type FakeRequestInit } from '@/test/cloud-route';
import { decodeDiscussionCursor, encodeDiscussionCursor } from './discussion-cursor.server';
import { nextUsageReset } from './day.server';
import {
  CONTENT_LIMITS,
  chargeContentLimit,
  discussionRoutes,
  newestOwnExplanation,
  paperAnswer,
  postTags,
  reactionTags,
  replyPageAnswer,
  ANSWER_BUDGET_BYTES,
} from './discussions.server';
import { CloudError } from './errors.server';
import { createCloudRouter } from './router.server';
import { fakeCloudDeps, fakeFirestore } from './testing';

const NOW = new Date('2026-11-28T12:00:00Z');
const at = (ms: number) => Timestamp.fromMillis(NOW.getTime() + ms);

afterEach(() => {
  vi.restoreAllMocks();
});

function limitError(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(CloudError);
    return error as CloudError;
  }
  throw new Error('expected a content limit');
}

describe('content limits', () => {
  it('counts the first post of the day and keeps its time', () => {
    expect(chargeContentLimit(undefined, 'posts', NOW)).toEqual({
      day: '2026-11-28',
      posts: 1,
      replies: 0,
      reports: 0,
      likes: 0,
      edits: 0,
      lastPostAt: Timestamp.fromMillis(NOW.getTime()),
    });
  });

  it('keeps posts a minute apart, and says when the next may go', () => {
    const stored = chargeContentLimit(undefined, 'posts', NOW);
    const error = limitError(() =>
      chargeContentLimit(stored, 'posts', new Date(NOW.getTime() + 59_000)),
    );
    expect(error).toMatchObject({
      code: 'resource-exhausted',
      reason: 'content-limit',
      httpStatus: 429,
      message: '發文太頻繁，請稍候一分鐘再試。',
      retryAt: NOW.getTime() + 60_000,
    });
    expect(
      chargeContentLimit(stored, 'posts', new Date(NOW.getTime() + 60_000)),
    ).toMatchObject({ posts: 2 });
  });

  it('stops each kind at its daily count until midnight Pacific', () => {
    // No 明天: the reset is 16:00 (15:00 in summer) the same day in Taiwan, and the browser
    // says when on its own clock.
    const cases = [
      ['posts', 30, '今天的發文次數已達上限。'],
      ['replies', 100, '今天的回覆次數已達上限。'],
      ['reports', 20, '今天的檢舉次數已達上限。'],
      ['likes', 300, '今天的按讚次數已達上限。'],
      ['edits', 100, '今天的編輯與刪除次數已達上限。'],
    ] as const;
    for (const [kind, perDay, message] of cases) {
      expect(CONTENT_LIMITS[kind].perDay).toBe(perDay);
      const stored = { day: '2026-11-28', [kind]: perDay };
      expect(limitError(() => chargeContentLimit(stored, kind, NOW))).toMatchObject({
        reason: 'daily-content-limit',
        httpStatus: 429,
        message,
        retryAt: nextUsageReset(NOW).getTime(),
      });
      expect(chargeContentLimit({ ...stored, [kind]: perDay - 1 }, kind, NOW)[kind]).toBe(
        perDay,
      );
    }
  });

  it('starts the counts again on a new Pacific day, keeping the last times', () => {
    const stored = {
      day: '2026-11-27',
      posts: 30,
      replies: 100,
      lastPostAt: at(-3_600_000),
      lastReplyAt: at(-5_000),
    };
    expect(chargeContentLimit(stored, 'posts', NOW)).toEqual({
      day: '2026-11-28',
      posts: 1,
      replies: 0,
      reports: 0,
      likes: 0,
      edits: 0,
      lastPostAt: Timestamp.fromMillis(NOW.getTime()),
      lastReplyAt: at(-5_000),
    });
    // The shortest wait holds across midnight.
    expect(limitError(() => chargeContentLimit(stored, 'replies', NOW))).toMatchObject({
      message: '回覆太頻繁，請稍候幾秒再試。',
      retryAt: NOW.getTime() + 5_000,
    });
  });

  it('reads a broken count as none, and a time ahead of this clock as just now', () => {
    expect(
      chargeContentLimit({ day: '2026-11-28', likes: 'many', edits: -3 }, 'likes', NOW),
    ).toMatchObject({ likes: 1, edits: 0 });
    expect(
      limitError(() => chargeContentLimit({ lastPostAt: at(120_000) }, 'posts', NOW)),
    ).toMatchObject({ retryAt: NOW.getTime() + 60_000 });
  });
});

type Doc = { id: string; data: () => Record<string, unknown>; createTime?: Timestamp };
const doc = (id: string, data: Record<string, unknown>, createTime?: Timestamp): Doc => ({
  id,
  data: () => data,
  createTime,
});

describe('paper answer', () => {
  it('lists the questions with content before parsing, and the posts as readers show them', () => {
    const base = {
      type: 'explanation',
      content: '詳解',
      authorId: 'u1',
      authorName: '匿名使用者',
      images: [],
      deleted: false,
    };
    const answer = paperAnswer('law-114-', [
      doc('old', { ...base, questionId: 'law-114-01', createdAt: at(-2_000) }),
      doc('new', {
        ...base,
        questionId: 'law-114-01',
        createdAt: at(-1_000),
        images: [
          { id: 'i1', name: 'a.png', type: 'image/png', dataUrl: 'https://x.test/a.png' },
          {
            id: 'i2',
            name: 'b.png',
            type: 'image/png',
            dataUrl: 'data:image/png;base64,eA==',
          },
        ],
      }),
      doc('gone', { ...base, questionId: 'law-114-02', content: '', deleted: true }),
      doc('asked', { ...base, questionId: 'law-114-03', type: 'question' }, at(-500)),
      doc('broken', { questionId: 'law-114-04', content: '沒有作者' }),
      doc('legacy', {
        questionId: 'law-114-written-01',
        type: 'correction',
        content: '早期勘誤',
        authorId: 'u2',
        createdAt: at(-3_000),
      }),
    ]);

    expect(answer.prefix).toBe('law-114-');
    expect(answer.questionIds).toEqual([
      'law-114-01',
      'law-114-03',
      'law-114-04',
      'law-114-written-01',
    ]);
    expect(answer.posts.map((post) => post.id)).toEqual([
      'asked',
      'new',
      'old',
      'legacy',
    ]);
    expect(answer.posts[1]).toEqual({
      id: 'new',
      questionId: 'law-114-01',
      type: 'explanation',
      content: '詳解',
      images: [
        { id: 'i1', name: 'a.png', type: 'image/png', dataUrl: 'https://x.test/a.png' },
      ],
      createdAt: '2026-11-28T11:59:59.000Z',
      authorId: 'u1',
      authorName: '匿名使用者',
    });
    // No time of its own: the document's creation time keeps its place.
    expect(answer.posts[0].createdAt).toBe('2026-11-28T11:59:59.500Z');
    expect(answer.posts[3]).toMatchObject({ authorName: '匿名使用者', images: [] });
  });

  it('fits a single escaped legacy post while preserving the following page', () => {
    const data = {
      questionId: 'law-114-01',
      type: 'explanation',
      authorId: 'u',
      content: '筆記',
      images: [
        {
          id: 'large',
          name: 'bad',
          type: 'png',
          dataUrl: 'https://x/' + '\u0001'.repeat(700_000),
        },
        { id: 'ok', name: 'ok', type: 'png', dataUrl: 'https://x.test/a' },
      ],
    };
    const answer = paperAnswer('law-114-', [doc('huge', data), doc('next', data)], 1);
    expect(answer.posts[0]).toMatchObject({
      id: 'huge',
      content: '筆記',
      images: [data.images[1]],
    });
    expect(answer.nextCursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(3_500_000);
  });

  it('returns a continuation for posts past the byte budget, even on a short page', () => {
    // At the 5000-character limit, all CJK: about 15 KB of JSON each.
    const big = (id: string, questionId: string, ms: number) =>
      doc(id, {
        questionId,
        type: 'explanation',
        content: '長'.repeat(5000),
        authorId: `author-of-${id}`,
        authorName: '匿名使用者',
        images: [],
        deleted: false,
        createdAt: at(ms),
      });
    const docs = [
      big('oldest', 'law-114-01', -3_000),
      big('newest', 'law-114-03', -1_000),
      big('older', 'law-114-02', -2_000),
    ];
    expect(paperAnswer('law-114-', docs).posts).toHaveLength(3);

    // Room for two of them.
    const budget = 31_000 + 16_384;
    const answer = paperAnswer('law-114-', docs, 25, budget);
    expect(answer.posts.map((post) => post.id)).toEqual(['newest', 'oldest']);
    expect(answer.questionIds).toEqual(['law-114-01', 'law-114-03']);
    expect(answer.incompleteFrom).toBe('law-114-02');
    expect(answer.nextCursor).toEqual(expect.any(String));
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(budget);
  });
});

describe('reply page size', () => {
  it('excerpts only a single reply too big for the response and resumes before the first unserved reply', () => {
    const scope = 'replies/law-114-01/p1';
    const reply = (id: string, length: number) =>
      doc(id, {
        authorId: 'u1',
        createdAt: at(0),
        content: '\0'.repeat(length),
      });
    const docs = [
      reply('r4', 850_000),
      reply('r3', 250_000),
      reply('r2', 250_000),
      reply('r1', 250_000),
    ];
    const head = replyPageAnswer(scope, 'p1', docs);
    expect(Buffer.byteLength(JSON.stringify(head))).toBeLessThan(ANSWER_BUDGET_BYTES);
    expect(head.replies.map((item) => item.id)).toEqual(['r2', 'r3', 'r4']);
    expect(head.replies[2].content).toMatch(/僅顯示前段/);
    expect(head.replies[0].content).toHaveLength(250_000);
    expect(decodeDiscussionCursor(scope, head.nextCursor!).at(-1)).toBe('r2');
    const tail = replyPageAnswer(scope, 'p1', docs.slice(3));
    expect(tail.replies.map((item) => item.id)).toEqual(['r1']);
    expect(tail.nextCursor).toBeNull();
  });
});

describe('分享到討論版 target', () => {
  const mine = (id: string, fields: Record<string, unknown>) =>
    doc(id, { authorId: 'u1', type: 'explanation', deleted: false, ...fields });

  it("picks the account's newest explanation that an edit may still change", () => {
    const docs = [
      mine('older', { createdAt: at(-3_000) }),
      mine('newest', { createdAt: at(-1_000) }),
      mine('deleted', { createdAt: at(0), deleted: true }),
      mine('asked', { createdAt: at(0), type: 'question' }),
      doc('theirs', { authorId: 'u2', type: 'explanation', createdAt: at(0) }),
    ];
    expect(newestOwnExplanation(docs, 'u1')?.id).toBe('newest');
    expect(newestOwnExplanation(docs, 'u3')).toBeNull();
  });

  it('takes a legacy post without deleted, counts a missing time as 0, and keeps the first of a tie', () => {
    expect(
      newestOwnExplanation(
        [
          doc('legacy', { authorId: 'u1', type: 'explanation', createdAt: 'yesterday' }),
          mine('odd', { createdAt: at(0), deleted: 'yes' }),
        ],
        'u1',
      )?.id,
    ).toBe('legacy');
    expect(
      newestOwnExplanation(
        [mine('first', { createdAt: at(0) }), mine('second', { createdAt: at(0) })],
        'u1',
      )?.id,
    ).toBe('first');
  });
});

describe('cache tags', () => {
  it("purges a post's paper and question, but only the question for replies and likes", () => {
    expect(postTags('law-114-written-01')).toEqual([
      'cloud-paper-law-114',
      'cloud-question-law-114-written-01',
    ]);
    expect(reactionTags('env-100-03')).toEqual(['cloud-question-env-100-03']);
    // A stored id outside the catalog has no cached answer to purge.
    expect(postTags('law-099-01')).toEqual([]);
    expect(reactionTags(undefined)).toEqual([]);
  });
});

describe('discussion routes', () => {
  it('serves public cached reads and signed-in, no-store writes', () => {
    const table = Object.fromEntries(
      discussionRoutes.map(({ path, route }) => [
        `${route.methods.join(',')} ${path}`,
        {
          auth: route.auth,
          rate: route.rate,
          cache: route.cache
            ? { cdnMaxAge: route.cache.cdnMaxAge, swr: route.cache.staleWhileRevalidate }
            : null,
          maxBodyBytes: route.maxBodyBytes ?? null,
        },
      ]),
    );
    const read = {
      auth: 'none',
      rate: 'anonymous',
      cache: { cdnMaxAge: 60, swr: 300 },
      maxBodyBytes: null,
    };
    const write = (maxBodyBytes: number) => ({
      auth: 'required',
      rate: 'authenticated',
      cache: null,
      maxBodyBytes,
    });
    expect(table).toEqual({
      'GET /discussions/paper/:subject/:year': read,
      'GET /discussions/paper/:subject/:year/markers/:cursor': read,
      'GET /discussions/question/:questionId/posts': read,
      'GET /discussions/question/:questionId/posts/page/:cursor': read,
      'GET /discussions/question/:questionId/reactions': read,
      'GET /discussions/question/:questionId/posts/:postId/reactions': read,
      'GET /discussions/question/:questionId/posts/:postId/reactions/:cursor': read,
      'POST /discussions/my-reports': write(8192),
      'POST /discussions/posts': write(65536),
      'POST /discussions/share': write(65536),
      'PATCH,DELETE /discussions/posts/:postId': write(65536),
      'POST /discussions/posts/:postId/replies': write(8192),
      'DELETE /discussions/posts/:postId/replies/:replyId': write(8192),
      'PUT,DELETE /discussions/posts/:postId/like': write(8192),
      'PUT /discussions/posts/:postId/report': write(8192),
    });
  });

  async function send(
    init: FakeRequestInit,
    docs: Record<string, Record<string, unknown>> = {},
  ) {
    const { db } = fakeFirestore(docs);
    const { deps, lease } = fakeCloudDeps({ db, now: () => NOW });
    const router = createCloudRouter([discussionRoutes], { deps: () => deps });
    const { res, sent } = fakeResponse();
    await router(fakeRequest(init), res);
    return { sent, lease };
  }
  const signedIn = { authorization: 'Bearer token-u1' };

  it('answers an address outside the catalog with 404 before any read, never cached', async () => {
    for (const path of [
      '/discussions/paper/law/0114',
      '/discussions/paper/law/099',
      '/discussions/paper/art/114',
      '/discussions/question/law-114-1/reactions',
      '/discussions/question/law-116-01/reactions',
    ]) {
      const { sent, lease } = await send({ path });
      expect(sent.statusCode, path).toBe(404);
      expect(sent.body).toMatchObject({ error: { code: 'not-found' } });
      expect(sent.headers['cache-control']).toBe('private, no-store');
      expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
      expect(lease).not.toHaveBeenCalled();
    }
    const { sent } = await send({ path: '/discussions/paper/law/114?nocache=1' });
    expect(sent.statusCode).toBe(400);
    expect(sent.body).toMatchObject({ error: { reason: 'query-string' } });
  });

  it('rejects invalid reply cursors and cursors from another post before reading', async () => {
    const base = '/discussions/question/law-114-01/posts/p1/reactions';
    const elsewhere = encodeDiscussionCursor('replies/law-114-01/p2', ['10', '0', 'r1']);
    for (const cursor of ['bogus', elsewhere]) {
      const invalid = await send({ path: base + '/' + cursor });
      expect(invalid.sent.statusCode).toBe(400);
      expect(invalid.lease).not.toHaveBeenCalled();
    }
  });

  it('privately reads this account’s report and like on legacy Unicode post IDs', async () => {
    const id = '詳解 ?';
    expect(discussionDocumentSegment('page')).toBe('~cGFnZQ');
    expect(discussionDocumentSegment(id)).toMatch(/^~[A-Za-z0-9_-]+$/);
    const { sent } = await send(
      {
        method: 'POST',
        path: '/discussions/my-reports',
        headers: signedIn,
        body: { postIds: [id, 'p2'], includeLikes: true },
      },
      {
        [`discussionPosts/${id}/likes/u1`]: {},
        'discussionPosts/p2/likes/u2': {},
        'discussionPosts/p2/reports/u1': {},
      },
    );
    expect(sent.body).toEqual({ likedPostIds: [id], reportedPostIds: ['p2'] });
    expect(sent.headers['x-cloud-cost']).toBe('reads=4;writes=0');
  });

  it('rejects forged pagination cursors before charging a database read', async () => {
    for (const path of [
      '/discussions/paper/law/114/markers/forged',
      '/discussions/question/law-114-01/posts/page/forged',
    ]) {
      const { sent, lease } = await send({ path });
      expect(sent.statusCode).toBe(400);
      expect(sent.body).toMatchObject({ error: { reason: 'invalid-cursor' } });
      expect(lease).not.toHaveBeenCalled();
    }
  });

  it('needs a signed-in account for every write and for reports', async () => {
    for (const [method, path] of [
      ['POST', '/discussions/posts'],
      ['POST', '/discussions/share'],
      ['PATCH', '/discussions/posts/p1'],
      ['DELETE', '/discussions/posts/p1'],
      ['POST', '/discussions/posts/p1/replies'],
      ['DELETE', '/discussions/posts/p1/replies/r1'],
      ['PUT', '/discussions/posts/p1/like'],
      ['DELETE', '/discussions/posts/p1/like'],
      ['PUT', '/discussions/posts/p1/report'],
      ['POST', '/discussions/my-reports'],
    ]) {
      const { sent } = await send({ method, path, body: { content: '內容' } });
      expect(sent.statusCode, `${method} ${path}`).toBe(401);
    }
    const { sent } = await send({ method: 'GET', path: '/discussions/posts/p1/like' });
    expect(sent.statusCode).toBe(405);
    expect(sent.headers.allow).toBe('PUT, DELETE');
  });

  it('refuses what the old rules refused, in Chinese for the toast, before Firestore', async () => {
    const content = '內容不能空白，且投稿最多 5000 字、回覆最多 2000 字。';
    const cases: Array<[FakeRequestInit, string]> = [
      [
        {
          method: 'POST',
          path: '/discussions/posts',
          body: { questionId: 'law-114-01', type: 'question', content: ' \n\t' },
        },
        content,
      ],
      [
        {
          method: 'POST',
          path: '/discussions/posts',
          body: { questionId: 'law-114-01', type: 'question', content: 'x'.repeat(5001) },
        },
        content,
      ],
      [
        {
          method: 'POST',
          path: '/discussions/posts',
          body: { questionId: 'law-114-01', type: 'rumor', content: '內容' },
        },
        '投稿類型不正確，請重新整理後再試。',
      ],
      [
        {
          method: 'POST',
          path: '/discussions/posts',
          body: { questionId: 'law-099-01', type: 'question', content: '內容' },
        },
        '找不到這一題，請重新整理後再試。',
      ],
      [
        {
          method: 'POST',
          path: '/discussions/share',
          body: { questionId: 'law-114-01', content: 5 },
        },
        content,
      ],
      [
        { method: 'POST', path: '/discussions/share', body: ['law-114-01'] },
        '投稿資料不完整，請重新整理後再試。',
      ],
      [
        { method: 'PATCH', path: '/discussions/posts/p1', body: { content: '' } },
        content,
      ],
      [
        {
          method: 'POST',
          path: '/discussions/posts/p1/replies',
          body: { content: 'x'.repeat(2001) },
        },
        content,
      ],
    ];
    for (const [init, message] of cases) {
      const { sent, lease } = await send({ ...init, headers: signedIn });
      expect(sent.statusCode, JSON.stringify(init.body).slice(0, 60)).toBe(400);
      expect(sent.body).toMatchObject({ error: { code: 'invalid-argument', message } });
      expect(lease).not.toHaveBeenCalled();
    }
    // An id no stored post can have is a missing post, answered before any read.
    const { sent } = await send({
      method: 'POST',
      path: '/discussions/posts/not an id/replies',
      body: { content: '回覆' },
      headers: signedIn,
    });
    expect(sent.statusCode).toBe(404);
    expect(sent.body).toMatchObject({
      error: { message: '找不到這則投稿，可能已被刪除。' },
    });
  });

  it("answers which of the asked posts the reader reported, and nobody else's", async () => {
    const { sent } = await send(
      {
        method: 'POST',
        path: '/discussions/my-reports',
        body: { postIds: ['p1', 'p2', 'p1', 'p3'] },
        headers: signedIn,
      },
      {
        'discussionPosts/p1/reports/u1': { reporterId: 'u1' },
        'discussionPosts/p2/reports/u2': { reporterId: 'u2' },
      },
    );
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({ reportedPostIds: ['p1'] });
    expect(sent.headers['cache-control']).toBe('private, no-store');
    expect(sent.headers['x-cloud-cost']).toBe('reads=3;writes=0');

    const empty = await send({
      method: 'POST',
      path: '/discussions/my-reports',
      body: { postIds: [] },
      headers: signedIn,
    });
    expect(empty.sent.body).toEqual({ reportedPostIds: [] });
    expect(empty.lease).not.toHaveBeenCalled();

    for (const postIds of [
      Array.from({ length: 51 }, (_, index) => `p${index}`),
      ['a/b'],
      'p1',
    ]) {
      const refused = await send({
        method: 'POST',
        path: '/discussions/my-reports',
        body: { postIds },
        headers: signedIn,
      });
      expect(refused.sent.statusCode).toBe(400);
    }
  });
});
