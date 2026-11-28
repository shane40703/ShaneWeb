/**
 * Run only against the local emulator: npm run test:api-emulator (Java 21+). Checks the
 * /api/cloud/discussions routes through the real router and Admin SDK: what each write stores
 * (the shapes the old rules and parsers accept), who may write it, the content limits, and the
 * shapes the cached reads answer with. Its own project id, so the other test-api-* files,
 * which run at the same time and clear their project before each test, never clear this one.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { deleteApp, getApps } from 'firebase-admin/app';
import { Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse } from '../src/test/cloud-route';
import {
  forgetCloudAdmin,
  getCloudAdmin,
  type CloudAdmin,
} from '../src/server/cloud/admin.server';
import { nextUsageReset } from '../src/server/cloud/day.server';
import {
  createDiscussionRoutes,
  discussionLimitsRef,
  type DiscussionRouteOptions,
} from '../src/server/cloud/discussions.server';
import { CloudError } from '../src/server/cloud/errors.server';
import type { CloudDeps } from '../src/server/cloud/handler.server';
import { AccountMeter, IpRateLimiter } from '../src/server/cloud/limits.server';
import { createCloudRouter } from '../src/server/cloud/router.server';
import {
  firestoreLedgerStore,
  UsageLedger,
} from '../src/server/cloud/usage-ledger.server';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error('Local FIRESTORE_EMULATOR_HOST is required');
}
const projectId = 'demo-shane-api-discussions';
/** 04:00 Pacific on 2026-11-28. */
const START = Date.parse('2026-11-28T12:00:00Z');
const PAPER = '/discussions/paper/law/114';
const ANONYMOUS = '匿名使用者';

let admin: CloudAdmin;
let db: Firestore;
let clock = START;
const now = () => new Date(clock);
let invalidated: string[][] = [];
let deps: CloudDeps;
let ledger: UsageLedger;

before(() => {
  forgetCloudAdmin();
  const created = getCloudAdmin({
    FIRESTORE_EMULATOR_HOST: host,
    FIREBASE_PROJECT_ID: projectId,
  });
  assert.ok(created, 'the emulator configures cloud without credentials');
  admin = created;
  db = admin.db;
});
beforeEach(async () => {
  const cleared = await fetch(
    `http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.ok(cleared.ok, 'the emulator clears its data');
  clock = START;
  invalidated = [];
  deps = {
    admin: () => ({
      ...admin,
      // A stand-in for Firebase Auth: 'token-<uid>' is that user's verified token.
      async verifyIdToken(token) {
        const uid = /^token-(.+)$/.exec(token)?.[1];
        if (!uid) throw new CloudError('unauthenticated', 'Invalid token');
        return { uid };
      },
    }),
    ledger: () => ledger,
    accounts: new AccountMeter({ reads: 100_000, writes: 10_000 }, { now }),
    ips: new IpRateLimiter(
      { anonymous: 10_000, authenticated: 10_000 },
      { now: () => clock },
    ),
    now,
  };
  ledger = new UsageLedger(firestoreLedgerStore(db), {
    defaults: { reads: 1_000_000, writes: 100_000 },
    now,
  });
});
after(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

function routerWith(options: DiscussionRouteOptions = {}) {
  return createCloudRouter(
    [
      createDiscussionRoutes({
        invalidate: async (tags) => {
          invalidated.push([...tags]);
        },
        ...options,
      }),
    ],
    { deps: () => deps },
  );
}

interface Sent {
  statusCode: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  {
    uid,
    body,
    options,
  }: { uid?: string; body?: unknown; options?: DiscussionRouteOptions } = {},
): Promise<Sent> {
  const { res, sent } = fakeResponse();
  await routerWith(options)(
    fakeRequest({
      method,
      path,
      body,
      headers: uid ? { authorization: `Bearer token-${uid}` } : {},
    }),
    res,
  );
  return sent as Sent;
}

const posts = () => db.collection('discussionPosts');
const iso = (ms: number) => new Date(ms).toISOString();
const at = (ms: number) => Timestamp.fromMillis(ms);

function seedPost(id: string, data: DocumentData) {
  return posts()
    .doc(id)
    .set({
      questionId: 'law-114-01',
      type: 'explanation',
      content: `${id} 的內容`,
      images: [],
      authorId: 'author',
      authorName: ANONYMOUS,
      createdAt: at(START - 60_000),
      deleted: false,
      ...data,
    });
}

const stored = async (path: string) => (await db.doc(path).get()).data();
const limitsOf = async (uid: string) => (await discussionLimitsRef(db, uid).get()).data();

test('the paper answers every post of the paper as readers list them, cached under its tag', async () => {
  const https = {
    id: 'i1',
    name: 'a.png',
    type: 'image/png',
    dataUrl: 'https://x.test/a.png',
  };
  await Promise.all([
    seedPost('p-old', { createdAt: at(START - 3_000) }),
    seedPost('p-new', {
      createdAt: at(START - 1_000),
      authorId: 'other',
      images: [https, { ...https, id: 'i2', dataUrl: 'data:image/png;base64,eA==' }],
    }),
    seedPost('p-gone', { questionId: 'law-114-02', content: '', deleted: true }),
    seedPost('p-asked', {
      questionId: 'law-114-03',
      type: 'question',
      createdAt: at(START),
    }),
    seedPost('p-broken', { questionId: 'law-114-04', authorId: null }),
    // Written before the field existed: shown, as the parser always showed it.
    posts()
      .doc('p-legacy')
      .set({
        questionId: 'law-114-written-01',
        type: 'correction',
        content: '早期勘誤',
        authorId: 'early',
        createdAt: at(START - 5_000),
      }),
    seedPost('p-elsewhere', { questionId: 'law-113-01' }),
    seedPost('p-near', { questionId: 'law-1145-01' }),
  ]);

  const sent = await call('GET', PAPER);
  assert.equal(sent.statusCode, 200);
  assert.equal(sent.body.prefix, 'law-114-');
  // Every question with a post that is not deleted, taken before parsing.
  assert.deepEqual(sent.body.questionIds, [
    'law-114-01',
    'law-114-03',
    'law-114-04',
    'law-114-written-01',
  ]);
  assert.deepEqual(
    sent.body.posts.map((post: { id: string }) => post.id),
    ['p-asked', 'p-new', 'p-old', 'p-legacy'],
  );
  assert.deepEqual(sent.body.posts[1], {
    id: 'p-new',
    questionId: 'law-114-01',
    type: 'explanation',
    content: 'p-new 的內容',
    images: [https],
    createdAt: iso(START - 1_000),
    authorId: 'other',
    authorName: ANONYMOUS,
  });
  assert.equal(sent.headers['cache-control'], 'public, max-age=0, must-revalidate');
  assert.equal(
    sent.headers['vercel-cdn-cache-control'],
    'max-age=60, stale-while-revalidate=300',
  );
  assert.equal(sent.headers['vercel-cache-tag'], 'cloud-paper-law-114');
  // The six posts in the paper's range, deleted ones too, and nothing else.
  assert.equal(sent.headers['x-cloud-cost'], 'reads=6;writes=0');
});

test('a big paper is read in pages of documents, each with a limit, up to the last page', async () => {
  for (let index = 0; index < 7; index += 1) {
    await seedPost(`p${index}`, {
      questionId: `law-114-0${(index % 3) + 1}`,
      createdAt: at(START - index * 1_000),
    });
  }
  const paged = await call('GET', PAPER, {
    options: { paperPageSize: 3, paperMaxPages: 3 },
  });
  assert.equal(paged.body.posts.length, 7);
  assert.equal(paged.headers['x-cloud-cost'], 'reads=7;writes=0');
  const capped = await call('GET', PAPER, {
    options: { paperPageSize: 2, paperMaxPages: 3 },
  });
  assert.equal(capped.body.posts.length, 6, 'past the last page the rest is left out');
});

test('other papers and spellings are refused before any read, and never cached', async () => {
  for (const path of [
    '/discussions/paper/law/0114',
    '/discussions/paper/law/099',
    '/discussions/paper/arts/114',
  ]) {
    const sent = await call('GET', path);
    assert.equal(sent.statusCode, 404, path);
    assert.equal(sent.headers['x-cloud-cost'], 'reads=0;writes=0');
    assert.equal(sent.headers['cache-control'], 'private, no-store');
  }
  const query = await call('GET', `${PAPER}?fresh=1`);
  assert.equal(query.statusCode, 400);
});

test("a question's reactions are its shown posts' replies, oldest first, and their likers", async () => {
  await seedPost('p1', {});
  await seedPost('p2', { content: '', deleted: true });
  await seedPost('p3', { questionId: 'law-114-02' });
  const p1 = posts().doc('p1');
  await Promise.all([
    p1
      .collection('replies')
      .doc('r2')
      .set({
        content: '後來的回覆',
        authorId: 'u2',
        authorName: ANONYMOUS,
        createdAt: at(START - 1_000),
      }),
    p1
      .collection('replies')
      .doc('r1')
      .set({
        content: '先來的回覆',
        authorId: 'u1',
        authorName: ANONYMOUS,
        createdAt: at(START - 2_000),
      }),
    p1
      .collection('replies')
      .doc('r-bad')
      .set({ content: '沒有作者', createdAt: at(START) }),
    p1
      .collection('likes')
      .doc('u1')
      .set({ userId: 'u1', createdAt: at(START) }),
    p1
      .collection('likes')
      .doc('u2')
      .set({ userId: 'u2', createdAt: at(START) }),
    posts()
      .doc('p2')
      .collection('replies')
      .doc('r9')
      .set({ content: '刪除投稿的回覆', authorId: 'u1', createdAt: at(START) }),
  ]);

  const sent = await call('GET', '/discussions/question/law-114-01/reactions');
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, {
    questionId: 'law-114-01',
    reactions: {
      p1: {
        replies: [
          {
            id: 'r1',
            content: '先來的回覆',
            createdAt: iso(START - 2_000),
            authorId: 'u1',
          },
          {
            id: 'r2',
            content: '後來的回覆',
            createdAt: iso(START - 1_000),
            authorId: 'u2',
          },
        ],
        likedBy: ['u1', 'u2'],
      },
    },
  });
  // The question's tag alone: posts elsewhere in the paper change nothing here.
  assert.equal(sent.headers['vercel-cache-tag'], 'cloud-question-law-114-01');
  // Two posts of the question, then p1's three replies and two likes.
  assert.equal(sent.headers['x-cloud-cost'], 'reads=7;writes=0');
});

test("a question's reactions read posts, replies and likes a page at a time, all of them", async () => {
  await seedPost('p1', {});
  const p1 = posts().doc('p1');
  const batch = db.batch();
  for (let index = 0; index < 60; index += 1) {
    batch.set(p1.collection('replies').doc(`r${String(index).padStart(2, '0')}`), {
      content: `回覆 ${index}`,
      authorId: `u${index}`,
      authorName: ANONYMOUS,
      createdAt: at(START - (60 - index) * 1_000),
    });
  }
  for (let index = 0; index < 120; index += 1) {
    const uid = `u${String(index).padStart(3, '0')}`;
    batch.set(p1.collection('likes').doc(uid), { userId: uid, createdAt: at(START) });
  }
  await batch.commit();
  const sent = await call('GET', '/discussions/question/law-114-01/reactions');
  assert.equal(sent.statusCode, 200);
  const { replies, likedBy } = sent.body.reactions.p1;
  assert.deepEqual(
    replies.map((reply: { id: string }) => reply.id),
    Array.from({ length: 60 }, (_, index) => `r${String(index).padStart(2, '0')}`),
  );
  assert.equal(likedBy.length, 120);
  assert.equal(new Set(likedBy).size, 120);
  // One post, then the replies in pages of 50 (50 + 10) and the likes in pages of 100 (100 + 20).
  assert.equal(sent.headers['x-cloud-cost'], 'reads=181;writes=0');
  // Each call reserves one page (at most 300 here), so one base lease of 500 serves it all.
  assert.equal(ledger.ledgerSnapshot().granted.reads, 500);
});

test("a question with more posts than a page reads every one's reactions", async () => {
  await Promise.all(
    Array.from({ length: 55 }, (_, index) =>
      seedPost(`p${String(index).padStart(2, '0')}`, {}),
    ),
  );
  const sent = await call('GET', '/discussions/question/law-114-01/reactions');
  assert.equal(sent.statusCode, 200);
  assert.equal(Object.keys(sent.body.reactions).length, 55);
  // The posts in pages of 50 (50 + 5), then each post's empty replies and likes, one read each.
  assert.equal(sent.headers['x-cloud-cost'], 'reads=165;writes=0');
});

test("my-reports answers only the reader's own reports, privately", async () => {
  await Promise.all([
    posts()
      .doc('p1')
      .collection('reports')
      .doc('u1')
      .set({ reporterId: 'u1', createdAt: at(START) }),
    posts()
      .doc('p2')
      .collection('reports')
      .doc('u2')
      .set({ reporterId: 'u2', createdAt: at(START) }),
  ]);
  const sent = await call('POST', '/discussions/my-reports', {
    uid: 'u1',
    body: { postIds: ['p1', 'p2', 'p3'] },
  });
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, { reportedPostIds: ['p1'] });
  assert.equal(sent.headers['cache-control'], 'private, no-store');
  assert.equal(sent.headers['x-cloud-cost'], 'reads=3;writes=0');
  assert.equal(
    (await call('POST', '/discussions/my-reports', { body: { postIds: ['p1'] } }))
      .statusCode,
    401,
  );
});

test('a new post is stored in the shape the old rules accepted, and answered as stored', async () => {
  const content = '\n  第一行\n\n\t第二行 **重點**\n';
  const sent = await call('POST', '/discussions/posts', {
    uid: 'u1',
    body: { questionId: 'law-114-01', type: 'question', content },
  });
  assert.equal(sent.statusCode, 200);
  const { post } = sent.body;
  assert.deepEqual(post, {
    id: post.id,
    questionId: 'law-114-01',
    type: 'question',
    content,
    images: [],
    createdAt: iso(START),
    authorId: 'u1',
    authorName: ANONYMOUS,
  });
  const data = await stored(`discussionPosts/${post.id}`);
  assert.deepEqual(Object.keys(data!).sort(), [
    'authorId',
    'authorName',
    'content',
    'createdAt',
    'deleted',
    'images',
    'questionId',
    'type',
  ]);
  assert.ok(data!.createdAt instanceof Timestamp);
  assert.equal(data!.createdAt.toMillis(), START);
  assert.equal(data!.deleted, false);
  assert.deepEqual(data!.images, []);
  assert.equal(
    data!.content,
    content,
    'kept as typed, indentation and blank lines included',
  );
  assert.deepEqual(invalidated, [['cloud-paper-law-114', 'cloud-question-law-114-01']]);
  assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=2');
  const limits = await limitsOf('u1');
  assert.deepEqual(
    { ...limits, lastPostAt: limits?.lastPostAt.toMillis() },
    {
      day: '2026-11-28',
      posts: 1,
      replies: 0,
      reports: 0,
      likes: 0,
      edits: 0,
      lastPostAt: START,
    },
  );

  // Readers find it as the poster saw it.
  const paper = await call('GET', PAPER);
  assert.deepEqual(paper.body.posts, [post]);
});

test('posts the old rules refused are refused, and nothing is stored', async () => {
  const send = (body: unknown, uid?: string) =>
    call('POST', '/discussions/posts', { uid, body });
  const valid = { questionId: 'law-114-01', type: 'explanation', content: '內容' };
  for (const body of [
    { ...valid, content: ' \n\t' },
    { ...valid, content: 'x'.repeat(5001) },
    { ...valid, type: 'rumor' },
    { ...valid, questionId: 'law-099-01' },
    { ...valid, questionId: 'law-114-1' },
  ]) {
    assert.equal(
      (await send(body, 'u1')).statusCode,
      400,
      JSON.stringify(body).slice(0, 60),
    );
  }
  assert.equal((await send(valid)).statusCode, 401);
  assert.equal((await posts().limit(1).get()).size, 0);
  // The full 5000 characters, formatting included, are fine.
  assert.equal(
    (await send({ ...valid, content: 'x'.repeat(5000) }, 'u1')).statusCode,
    200,
  );
});

test('posts go at most one a minute and 30 a day per account, counted again each Pacific day', async () => {
  const send = (uid = 'u1') =>
    call('POST', '/discussions/posts', {
      uid,
      body: { questionId: 'law-114-01', type: 'supplement', content: '補充' },
    });
  assert.equal((await send()).statusCode, 200);
  clock += 59_000;
  const soon = await send();
  assert.equal(soon.statusCode, 429);
  assert.deepEqual(soon.body.error, {
    code: 'resource-exhausted',
    message: '發文太頻繁，請稍候一分鐘再試。',
    reason: 'content-limit',
    retryAt: START + 60_000,
  });
  assert.equal(soon.headers['retry-after'], '1');
  assert.equal((await send('u2')).statusCode, 200, 'another account is not held back');
  clock += 1_000;
  assert.equal((await send()).statusCode, 200);

  await discussionLimitsRef(db, 'u1').set({
    day: '2026-11-28',
    posts: 30,
    lastPostAt: at(START - 3_600_000),
  });
  const daily = await send();
  assert.equal(daily.statusCode, 429);
  assert.equal(daily.body.error.message, '今天的發文次數已達上限。');
  assert.equal(daily.body.error.reason, 'daily-content-limit');
  assert.equal(daily.body.error.retryAt, nextUsageReset(now()).getTime());

  clock = nextUsageReset(now()).getTime();
  assert.equal((await send()).statusCode, 200);
  assert.equal((await limitsOf('u1'))?.posts, 1);
});

test("分享到討論版 updates the author's newest explanation in one transaction, keeping its place", async () => {
  await Promise.all([
    seedPost('e-old', { authorId: 'u1', createdAt: at(START - 3_000) }),
    seedPost('e-new', {
      authorId: 'u1',
      createdAt: at(START - 2_000),
      images: [
        { id: 'i1', name: 'a.png', type: 'image/png', dataUrl: 'https://x.test/a.png' },
      ],
    }),
    seedPost('e-gone', {
      authorId: 'u1',
      createdAt: at(START - 1_000),
      content: '',
      deleted: true,
    }),
    seedPost('q-own', { authorId: 'u1', type: 'question', createdAt: at(START) }),
    seedPost('e-theirs', { authorId: 'u2', createdAt: at(START) }),
    seedPost('e-elsewhere', {
      authorId: 'u1',
      questionId: 'law-114-02',
      createdAt: at(START),
    }),
  ]);
  const share = (uid: string, content: string, questionId = 'law-114-01') =>
    call('POST', '/discussions/share', { uid, body: { questionId, content } });

  const sent = await share('u1', '新的筆記');
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, {
    post: {
      id: 'e-new',
      questionId: 'law-114-01',
      type: 'explanation',
      content: '新的筆記',
      images: [],
      createdAt: iso(START - 2_000),
      authorId: 'u1',
      authorName: ANONYMOUS,
    },
    created: false,
  });
  const updated = await stored('discussionPosts/e-new');
  assert.equal(updated?.content, '新的筆記');
  assert.deepEqual(updated?.images, [], 'text only: the note images stay on the device');
  assert.equal(updated?.deleted, false);
  assert.equal(updated?.createdAt.toMillis(), START - 2_000, 'it keeps its place');
  assert.equal((await stored('discussionPosts/e-old'))?.content, 'e-old 的內容');
  assert.equal((await posts().get()).size, 6, 'no new post');
  assert.deepEqual(invalidated, [['cloud-paper-law-114', 'cloud-question-law-114-01']]);

  // The same note again (a second click): nothing to write or count.
  const again = await share('u1', '新的筆記');
  assert.equal(again.statusCode, 200);
  assert.equal(again.headers['x-cloud-cost'], 'reads=4;writes=0');
  assert.equal((await limitsOf('u1'))?.posts, 1);
  assert.equal(invalidated.length, 1);

  // No explanation yet: one is created.
  const first = await share('u3', '第一份詳解');
  assert.equal(first.body.created, true);
  assert.deepEqual(
    Object.keys((await stored(`discussionPosts/${first.body.post.id}`))!).sort(),
    [
      'authorId',
      'authorName',
      'content',
      'createdAt',
      'deleted',
      'images',
      'questionId',
      'type',
    ],
  );

  // Two shares at once from one account cannot make two posts.
  const both = await Promise.all([share('u4', '甲'), share('u4', '乙')]);
  assert.deepEqual(both.map((result) => result.statusCode).sort(), [200, 429]);
  const own = await posts().where('authorId', '==', 'u4').get();
  assert.equal(own.size, 1);
});

test("an edit changes only the author's post, as the old client's edit did", async () => {
  const https = {
    id: 'i1',
    name: 'a.png',
    type: 'image/png',
    dataUrl: 'https://x.test/a.png',
  };
  // Written before the field existed, with an image only an old upload could have made.
  await posts()
    .doc('legacy')
    .set({
      questionId: 'law-114-01',
      type: 'explanation',
      content: '舊內容',
      images: [https, { ...https, id: 'i2', dataUrl: 'data:image/png;base64,eA==' }],
      authorId: 'u1',
      authorName: ANONYMOUS,
      createdAt: at(START - 9_000),
    });
  await seedPost('gone', { authorId: 'u1', content: '', deleted: true });
  const edit = (id: string, uid: string, content: unknown) =>
    call('PATCH', `/discussions/posts/${id}`, { uid, body: { content } });

  const theirs = await edit('legacy', 'u2', '別人改的');
  assert.equal(theirs.statusCode, 403);
  assert.equal(theirs.body.error.message, '只能修改自己的投稿。');

  const sent = await edit('legacy', 'u1', '修改後的詳解');
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body.post, {
    id: 'legacy',
    questionId: 'law-114-01',
    type: 'explanation',
    content: '修改後的詳解',
    images: [https],
    createdAt: iso(START - 9_000),
    authorId: 'u1',
    authorName: ANONYMOUS,
  });
  const data = await stored('discussionPosts/legacy');
  assert.equal(data?.content, '修改後的詳解');
  assert.deepEqual(data?.images, [https]);
  assert.equal(data?.deleted, false, 'a legacy post gets the field');
  assert.equal(data?.createdAt.toMillis(), START - 9_000);
  assert.equal((await limitsOf('u1'))?.edits, 1);

  const deleted = await edit('gone', 'u1', '復活');
  assert.equal(deleted.statusCode, 409);
  assert.equal(deleted.body.error.message, '這則投稿已刪除。');
  assert.equal((await edit('missing', 'u1', '內容')).statusCode, 404);
  assert.equal((await edit('legacy', 'u1', ' ')).statusCode, 400);
});

test("a delete is soft, only the author's, and deleting again is done", async () => {
  await seedPost('p1', { authorId: 'u1', questionId: 'law-114-05' });
  const remove = (uid: string) => call('DELETE', '/discussions/posts/p1', { uid });

  assert.equal((await remove('u2')).statusCode, 403);
  const sent = await remove('u1');
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, { ok: true });
  const data = await stored('discussionPosts/p1');
  assert.equal(data?.content, '');
  assert.equal(data?.deleted, true);
  assert.ok(data?.deletedAt instanceof Timestamp);
  assert.equal(
    data?.authorId,
    'u1',
    'the post stays, so its subcollections never show orphaned',
  );
  assert.deepEqual(invalidated, [['cloud-paper-law-114', 'cloud-question-law-114-05']]);

  assert.equal((await remove('u1')).statusCode, 200);
  assert.equal((await limitsOf('u1'))?.edits, 1, 'deleting again writes nothing');
  assert.equal(
    (
      await call('PATCH', '/discussions/posts/p1', {
        uid: 'u1',
        body: { content: '改回' },
      })
    ).statusCode,
    409,
  );
  const paper = await call('GET', PAPER);
  assert.deepEqual(paper.body.posts, []);
  assert.deepEqual(paper.body.questionIds, []);
});

test('a reply needs an active post, and replies go at most one each 10 seconds', async () => {
  await seedPost('p1', {});
  await seedPost('gone', { content: '', deleted: true });
  await posts()
    .doc('legacy')
    .set({ questionId: 'law-114-01', type: 'explanation', content: '舊', authorId: 'a' });
  const reply = (postId: string, content = '我的回覆', uid = 'u1') =>
    call('POST', `/discussions/posts/${postId}/replies`, { uid, body: { content } });

  const sent = await reply('p1');
  assert.equal(sent.statusCode, 200);
  const { reply: answered } = sent.body;
  assert.deepEqual(answered, {
    id: answered.id,
    content: '我的回覆',
    createdAt: iso(START),
    authorId: 'u1',
  });
  const data = await stored(`discussionPosts/p1/replies/${answered.id}`);
  assert.deepEqual(Object.keys(data!).sort(), [
    'authorId',
    'authorName',
    'content',
    'createdAt',
  ]);
  assert.equal(data?.authorName, ANONYMOUS);
  // A reply purges no CDN copy (reactionTags): every region would read the question again.
  assert.deepEqual(invalidated, []);

  const tooSoon = await reply('p1', '又一則', 'u1');
  assert.equal(tooSoon.statusCode, 429);
  assert.equal(tooSoon.body.error.message, '回覆太頻繁，請稍候幾秒再試。');
  clock += 10_000;
  const deleted = await reply('gone');
  assert.equal(deleted.statusCode, 409);
  assert.equal(deleted.body.error.reason, 'post-deleted');
  const legacy = await reply('legacy');
  assert.equal(
    legacy.statusCode,
    409,
    'as the rules refused a parent without deleted: false',
  );
  assert.equal(legacy.body.error.reason, 'post-inactive');
  assert.equal((await reply('missing')).statusCode, 404);
  assert.equal((await reply('p1', 'x'.repeat(2001))).statusCode, 400);
  assert.equal((await reply('p1', 'x'.repeat(2000))).statusCode, 200);
});

test('a reply is deleted by its author alone, for good, and deleting it again is done', async () => {
  await seedPost('p1', {});
  await posts()
    .doc('p1')
    .collection('replies')
    .doc('r1')
    .set({
      content: '回覆',
      authorId: 'u1',
      authorName: ANONYMOUS,
      createdAt: at(START),
    });
  const remove = (uid: string) =>
    call('DELETE', '/discussions/posts/p1/replies/r1', { uid });

  const theirs = await remove('u2');
  assert.equal(theirs.statusCode, 403);
  assert.equal(theirs.body.error.message, '只能刪除自己的回覆。');
  assert.equal((await remove('u1')).statusCode, 200);
  assert.equal((await db.doc('discussionPosts/p1/replies/r1').get()).exists, false);
  assert.equal((await remove('u1')).statusCode, 200);
  assert.deepEqual(invalidated, [], 'replies purge no CDN copy');
});

test('likes and unlikes end as asked, whatever the button thought', async () => {
  await seedPost('p1', {});
  await seedPost('gone', { content: '', deleted: true });
  const like = (method: 'PUT' | 'DELETE', postId = 'p1') =>
    call(method, `/discussions/posts/${postId}/like`, { uid: 'u1' });

  assert.deepEqual((await like('PUT')).body, { liked: true });
  const data = await stored('discussionPosts/p1/likes/u1');
  assert.deepEqual(Object.keys(data!).sort(), ['createdAt', 'userId']);
  assert.equal(data?.userId, 'u1');
  assert.ok(data?.createdAt instanceof Timestamp);
  assert.deepEqual((await like('PUT')).body, { liked: true });
  assert.equal((await limitsOf('u1'))?.likes, 1, 'liking again writes nothing');

  assert.deepEqual((await like('DELETE')).body, { liked: false });
  assert.equal((await db.doc('discussionPosts/p1/likes/u1').get()).exists, false);
  assert.deepEqual((await like('DELETE')).body, { liked: false });
  assert.deepEqual(invalidated, [], 'likes purge no CDN copy');

  assert.equal((await like('PUT', 'gone')).statusCode, 409);
  // A like can always be taken back, even from a deleted post.
  await posts()
    .doc('gone')
    .collection('likes')
    .doc('u1')
    .set({ userId: 'u1', createdAt: at(START) });
  assert.deepEqual((await like('DELETE', 'gone')).body, { liked: false });
});

test('a report is made once per account, privately, and only for an active post', async () => {
  await seedPost('p1', {});
  await seedPost('gone', { content: '', deleted: true });
  const report = (postId = 'p1', uid = 'u1') =>
    call('PUT', `/discussions/posts/${postId}/report`, { uid });

  assert.deepEqual((await report()).body, { reported: true });
  const data = await stored('discussionPosts/p1/reports/u1');
  assert.deepEqual(Object.keys(data!).sort(), ['createdAt', 'reporterId']);
  assert.equal(data?.reporterId, 'u1');
  assert.deepEqual((await report()).body, { reported: true });
  assert.equal((await limitsOf('u1'))?.reports, 1, 'reporting again writes nothing');
  assert.deepEqual(invalidated, [], 'reports are in no public answer');

  assert.equal((await report('gone')).statusCode, 409);
  await discussionLimitsRef(db, 'u2').set({ day: '2026-11-28', reports: 20 });
  const capped = await report('p1', 'u2');
  assert.equal(capped.statusCode, 429);
  assert.equal(capped.body.error.message, '今天的檢舉次數已達上限。');
  assert.equal(capped.body.error.reason, 'daily-content-limit');
});
