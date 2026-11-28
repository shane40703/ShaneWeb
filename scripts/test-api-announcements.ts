/**
 * Run only against the local emulator: npm run test:api-emulator (Java 21+). The announcement
 * routes through the real router and Admin SDK, with no credentials: the eight scenarios the
 * old scripts/test-push-rules.ts checked against firestore.rules, now checked against the
 * server that makes the same checks in their place. The rules refuse every client now (npm
 * run test:rules).
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { deleteApp, getApps } from 'firebase-admin/app';
import { Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse, type FakeRequestInit } from '../src/test/cloud-route';
import {
  forgetCloudAdmin,
  getCloudAdmin,
  type CloudAdmin,
} from '../src/server/cloud/admin.server';
import { announcementRoutes } from '../src/server/cloud/announcements.server';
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
/** Its own project: the scripts/test-api-*.ts files run at once, and each clears its data. */
const projectId = 'demo-shane-api-announcements';
const MINUTE = 60_000;
const browserId = '12345678-1234-1234-1234-123456789abc';
const otherBrowser = '00000000-0000-0000-0000-000000000000';

interface Counted {
  delivered: boolean;
  read: boolean;
  alreadyRead: boolean;
}

let admin: CloudAdmin;
let db: Firestore;
let router: ReturnType<typeof createCloudRouter>;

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
  // Every test starts with a fresh ledger pool and fresh rate limits.
  const ledger = new UsageLedger(firestoreLedgerStore(db), {
    defaults: { reads: 100_000, writes: 10_000 },
  });
  const deps: CloudDeps = {
    admin: () => admin,
    ledger: () => ledger,
    accounts: new AccountMeter({ reads: 10_000, writes: 1_000 }),
    ips: new IpRateLimiter({ anonymous: 1_000, authenticated: 1_000 }),
    now: () => new Date(),
  };
  router = createCloudRouter([announcementRoutes], { deps: () => deps });
  await author({ message: '測試文字', status: 'test', expiresAt: future(10) });
});
after(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

const future = (minutes: number) => Timestamp.fromMillis(Date.now() + minutes * MINUTE);
const announcement = (id = 'announcement') => db.collection('pushMessages').doc(id);
const receiptDoc = (receiptId = `test_${browserId}`, id = 'announcement') =>
  announcement(id).collection('receipts').doc(receiptId);
/** What the owner reads in the Console for a stage. */
const stats = async (stage = 'test', id = 'announcement') =>
  (await announcement(id).collection('stats').doc(stage).get()).data();

/** The owner editing in the Console (Admin access, as the Console has). */
async function author(data: DocumentData, id = 'announcement') {
  await announcement(id).set(data, { merge: true });
}

async function send(init: FakeRequestInit) {
  const { res, sent } = fakeResponse();
  await router(fakeRequest(init), res);
  return sent;
}

/** A visitor's receipt report, without signing in. */
function report(overrides: Record<string, unknown> = {}) {
  return send({
    method: 'POST',
    path: '/announcements/receipt',
    body: {
      messageId: 'announcement',
      status: 'test',
      receiptId: `test_${browserId}`,
      read: false,
      ...overrides,
    },
  });
}

test('the normal list has only live; the preview list has test and live; other stages never leave the server', async () => {
  const published = future(20);
  await author(
    {
      message: '正式公告',
      status: 'live',
      expiresAt: published,
      // Legacy counters on the document are the owner's, not the visitors'.
      delivered: 3,
      read: 1,
      lastReceiptId: `live_${otherBrowser}`,
    },
    'published',
  );
  await author({ message: '草稿', status: 'draft', expiresAt: future(10) }, 'draft');
  await author({ message: '大寫', status: 'LIVE', expiresAt: future(10) }, 'shouting');
  await author({ message: '過期', status: 'live', expiresAt: future(-1) }, 'over');

  let sent = await send({ path: '/announcements' });
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, {
    messages: [
      {
        id: 'published',
        status: 'live',
        message: '正式公告',
        expiresAt: published.toMillis(),
      },
    ],
  });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=0');
  assert.equal(sent.headers['vercel-cache-tag'], 'cloud-announcements');

  sent = await send({ path: '/announcements/test' });
  const preview = (sent.body as { messages: Array<Record<string, unknown>> }).messages;
  assert.deepEqual(
    preview.map(({ id, status }) => `${id} ${status}`),
    ['announcement test', 'published live'],
    'soonest expiry first',
  );
  for (const message of preview) {
    assert.deepEqual(Object.keys(message).sort(), [
      'expiresAt',
      'id',
      'message',
      'status',
    ]);
  }

  // No other address or spelling reaches Firestore: there is no list without the stage filter.
  for (const path of [
    '/announcements?status=draft',
    '/announcements/test?x=1',
    '/announcements/draft',
    '/announcements/stats',
  ]) {
    sent = await send({ path });
    assert.ok([400, 404].includes(sent.statusCode), path);
    assert.equal(sent.headers['x-cloud-cost'], 'reads=0;writes=0', path);
  }
});

test('visitors cannot create, edit or remove announcements, or set the counters', async () => {
  const before = (await announcement().get()).data();
  for (const [method, path] of [
    ['POST', '/announcements'],
    ['PUT', '/announcements'],
    ['PATCH', '/announcements/test'],
    ['DELETE', '/announcements'],
    ['PUT', '/announcements/receipt'],
    ['DELETE', '/announcements/receipt'],
  ]) {
    const sent = await send({
      method,
      path,
      body: { status: 'live', message: 'injected' },
    });
    assert.equal(sent.statusCode, 405, `${method} ${path}`);
  }
  // Counts a report brings along are ignored: only the stored receipt decides.
  let sent = await report({
    delivered: 100,
    testDelivered: 100,
    lastReceiptId: `test_${otherBrowser}`,
  });
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(await stats(), {
    delivered: 1,
    read: 0,
    lastReceiptId: `test_${browserId}`,
  });
  for (const overrides of [
    { receiptId: `live_${browserId}` },
    { status: 'live' },
    { receiptId: 'test_owner' },
    { messageId: 'announcement/stats/test' },
    { read: 'true' },
  ]) {
    sent = await report(overrides);
    assert.equal(sent.statusCode, 400, JSON.stringify(overrides));
  }
  // The right shape for the wrong stage finds nothing to count.
  sent = await report({ status: 'live', receiptId: `live_${browserId}` });
  assert.equal(sent.statusCode, 404);
  assert.deepEqual((await announcement().get()).data(), before);
  assert.deepEqual(await stats(), {
    delivered: 1,
    read: 0,
    lastReceiptId: `test_${browserId}`,
  });
  assert.equal(await stats('live'), undefined);
  assert.equal((await db.collection('pushMessages').get()).size, 1, 'nothing injected');
});

test('delivery and read are idempotent under parallel requests, without signing in', async () => {
  // Also exercise the delivery-only path before racing two fresh receipt creations.
  await report({ receiptId: `test_${otherBrowser}` });
  const results = await Promise.all([report(), report()]);
  assert.deepEqual(
    results.map(({ statusCode }) => statusCode),
    [200, 200],
  );
  assert.equal(results.filter(({ body }) => (body as Counted).delivered).length, 1);
  const reads = await Promise.all([report({ read: true }), report({ read: true })]);
  assert.equal(reads.filter(({ body }) => (body as Counted).read).length, 1);
  const data = await stats();
  assert.equal(data?.delivered, 2);
  assert.equal(data?.read, 1);
  assert.equal((await announcement().get()).data()?.testDelivered, undefined);
  // No route lists, removes or downgrades receipts.
  assert.equal((await send({ path: '/announcements/receipt' })).statusCode, 405);
  assert.equal(
    (await send({ method: 'DELETE', path: '/announcements/receipt' })).statusCode,
    405,
  );
  const downgrade = await report({ read: false });
  assert.deepEqual(downgrade.body, { delivered: false, read: false, alreadyRead: true });
  assert.equal((await receiptDoc().get()).data()?.read, true);
  assert.deepEqual([(await stats())?.delivered, (await stats())?.read], [2, 1]);
});

test('promotion to live has independent receipts and counters', async () => {
  await report({ read: true });
  await author({ status: 'live' });
  const sent = await report({
    status: 'live',
    receiptId: `live_${browserId}`,
    read: true,
  });
  assert.deepEqual(sent.body, { delivered: true, read: true, alreadyRead: true });
  const testStats = await stats('test');
  const liveStats = await stats('live');
  assert.deepEqual(
    [testStats?.delivered, testStats?.read, liveStats?.delivered, liveStats?.read],
    [1, 1, 1, 1],
  );
  assert.deepEqual((await receiptDoc(`live_${browserId}`).get()).data(), {
    status: 'live',
    delivered: true,
    read: true,
  });
});

test('legacy counters on the announcement stay as they are, and nothing is counted twice', async () => {
  // What a version before the stats documents left: counts on the announcement and a receipt
  // whose delivery was counted there.
  await author({ testDelivered: 8, testRead: 5, lastReceiptId: `test_${otherBrowser}` });
  await receiptDoc(`test_${otherBrowser}`).set({
    status: 'test',
    delivered: true,
    read: false,
  });
  await report({ read: true });
  // That old receipt's first read is new; its delivery is not.
  const sent = await report({ receiptId: `test_${otherBrowser}`, read: true });
  assert.deepEqual(sent.body, { delivered: false, read: true, alreadyRead: true });
  const parent = (await announcement().get()).data();
  assert.deepEqual([parent?.testDelivered, parent?.testRead], [8, 5]);
  const totals = await stats();
  assert.deepEqual([totals?.delivered, totals?.read], [1, 2]);
});

test('every receipt change comes with exactly one matching increment', async () => {
  const counts = async () => {
    const data = await stats();
    return [data?.delivered, data?.read, data?.lastReceiptId];
  };
  let sent = await report();
  assert.deepEqual(sent.body, { delivered: true, read: false, alreadyRead: false });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=2;writes=2');
  assert.deepEqual(await counts(), [1, 0, `test_${browserId}`]);
  assert.deepEqual((await receiptDoc().get()).data(), {
    status: 'test',
    delivered: true,
    read: false,
  });

  sent = await report();
  assert.deepEqual(sent.body, { delivered: false, read: false, alreadyRead: false });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=2;writes=0');
  assert.deepEqual(await counts(), [1, 0, `test_${browserId}`]);

  sent = await report({ read: true });
  assert.deepEqual(sent.body, { delivered: false, read: true, alreadyRead: true });
  assert.deepEqual(await counts(), [1, 1, `test_${browserId}`]);

  // A first report that is already read counts one of each in the same commit.
  sent = await report({ receiptId: `test_${otherBrowser}`, read: true });
  assert.deepEqual(sent.body, { delivered: true, read: true, alreadyRead: true });
  assert.deepEqual(await counts(), [2, 2, `test_${otherBrowser}`]);
  assert.deepEqual(Object.keys((await stats()) ?? {}).sort(), [
    'delivered',
    'lastReceiptId',
    'read',
  ]);
  assert.ok(Number.isInteger((await stats())?.delivered), 'counters stay integers');
});

test('cannot count expired announcements, replay a read, or reuse a receipt on another document', async () => {
  await report({ read: true });
  let sent = await report({ read: true });
  assert.deepEqual(sent.body, { delivered: false, read: false, alreadyRead: true });

  await author({ expiresAt: future(-1) });
  const lateBrowser = `test_${'a'.repeat(36)}`;
  sent = await report({ receiptId: lateBrowser });
  assert.equal(sent.statusCode, 404);
  assert.deepEqual(
    (sent.body as { error: { code: string; reason: string } }).error.reason,
    'no-announcement',
  );
  assert.equal((await receiptDoc(lateBrowser).get()).exists, false);
  assert.deepEqual([(await stats())?.delivered, (await stats())?.read], [1, 1]);

  // The same browser on another announcement counts there only.
  await author({ message: '另一則', status: 'test', expiresAt: future(10) }, 'other');
  sent = await report({ messageId: 'other', read: true });
  assert.deepEqual(sent.body, { delivered: true, read: true, alreadyRead: true });
  const other = await stats('test', 'other');
  assert.deepEqual([other?.delivered, other?.read], [1, 1]);
  assert.deepEqual([(await stats())?.delivered, (await stats())?.read], [1, 1]);

  // Withdrawn by deleting the document: nothing more is counted on it.
  await announcement('other').delete();
  sent = await report({ messageId: 'other', receiptId: `test_${otherBrowser}` });
  assert.equal(sent.statusCode, 404);
  assert.equal((await receiptDoc(`test_${otherBrowser}`, 'other').get()).exists, false);
});

test('private per-user data stays out of reach of the anonymous announcement routes', async () => {
  // Signing in is checked by the /sync routes (scripts/test-api-emulator.ts); here the
  // announcement routes must not reach users/* by any id a visitor sends.
  const progress = db.doc('users/owner/progress/practice');
  const note = db.doc('users/owner/notes/question');
  const progressData = { version: 1, payload: null, updatedAt: 1, writer: 'device' };
  const noteData = { questionId: 'question', content: '私人筆記', updatedAt: 'x' };
  await progress.set(progressData);
  await note.set(noteData);
  for (const overrides of [
    { messageId: '../users/owner/notes/question' },
    { messageId: 'x/../../users/owner' },
    { messageId: '..' },
    { receiptId: 'test_../../../users/owner/notes/question' },
    { messageId: 'users' },
  ]) {
    const sent = await report({ ...overrides, read: true });
    assert.ok([400, 404].includes(sent.statusCode), JSON.stringify(overrides));
  }
  assert.deepEqual((await progress.get()).data(), progressData);
  assert.deepEqual((await note.get()).data(), noteData);
  assert.deepEqual(
    (await db.listCollections()).map(({ id }) => id).sort(),
    ['pushMessages', 'usageLedger', 'users'],
    'nothing written outside the announcements and the ledger',
  );
  assert.deepEqual(
    (await db.collection('pushMessages').listDocuments()).map(({ id }) => id),
    ['announcement'],
  );
});
