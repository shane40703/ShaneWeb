/**
 * 公告: the page's transport (src/lib/push-messages-api.ts apiPushTransport) against the real
 * /api/cloud/announcements routes. The lists are read through the transport's own poll and
 * parser; each receipt is read back from the emulator, counters included.
 */
import { randomUUID } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiPushTransport } from '@/lib/push-messages-api';
import { pushBrowserId, type PushMessage, type PushReceipt } from '@/lib/push-messages';
import { callsTo } from './browser';
import { adminDb } from './environment';

const MINUTE = 60_000;
const run = randomUUID().slice(0, 8);
const LIVE = `contract-live-${run}`;
const TEST = `contract-test-${run}`;
const EXPIRED = `contract-expired-${run}`;
const now = Date.now();
const seeded = {
  [LIVE]: {
    // Spaces around it, as an owner may type in the console: the page shows it trimmed.
    message: '  契約測試：正式公告  ',
    status: 'live',
    expiresAt: Timestamp.fromMillis(now + 40 * MINUTE),
    // A counter some old documents still carry: never sent to the browser.
    deliveredCount: 3,
  },
  [TEST]: {
    message: '契約測試：測試公告',
    status: 'test',
    expiresAt: Timestamp.fromMillis(now + 30 * MINUTE),
  },
  [EXPIRED]: {
    message: '契約測試：過期公告',
    status: 'live',
    expiresAt: Timestamp.fromMillis(now - MINUTE),
  },
};
const ids = Object.keys(seeded);

beforeAll(async () => {
  const db = adminDb();
  await Promise.all(ids.map((id) => db.doc(`pushMessages/${id}`).set(seeded[id])));
});

// The smoke script's later checks count announcements of their own.
afterAll(async () => {
  await Promise.all(
    ids.map((id) => adminDb().recursiveDelete(adminDb().doc(`pushMessages/${id}`))),
  );
});

/** One answer of the transport's poll, then unsubscribed. */
async function firstAnswer(test: boolean) {
  const answers: PushMessage[][] = [];
  const errors: unknown[] = [];
  const unsubscribe = apiPushTransport().subscribe(
    test,
    (messages) => answers.push(messages),
    (reason) => errors.push(reason),
  );
  try {
    await vi.waitFor(() => expect(answers.length + errors.length).toBeGreaterThan(0), {
      timeout: 15_000,
    });
  } finally {
    unsubscribe();
  }
  expect(errors).toEqual([]);
  return answers[0];
}

const ours = (messages: PushMessage[]) =>
  messages.filter((message) => ids.includes(message.id));

function receipt(message: PushMessage, read: boolean): PushReceipt {
  return { ...message, read, pending: true };
}

describe('公告 (push-messages-api.ts → /announcements*)', () => {
  it('the live list holds the live announcement only, as the page shows it', async () => {
    const messages = await firstAnswer(false);
    expect(ours(messages)).toEqual([
      {
        id: LIVE,
        status: 'live',
        message: '契約測試：正式公告',
        expiresAt: seeded[LIVE].expiresAt.toMillis(),
      },
    ]);
    const [call] = callsTo('GET', '/announcements');
    expect(call).toMatchObject({ status: 200, authorization: null });
  });

  it('test mode lists the test stage as well', async () => {
    const messages = await firstAnswer(true);
    expect(ours(messages)).toEqual([
      {
        id: TEST,
        status: 'test',
        message: '契約測試：測試公告',
        expiresAt: seeded[TEST].expiresAt.toMillis(),
      },
      {
        id: LIVE,
        status: 'live',
        message: '契約測試：正式公告',
        expiresAt: seeded[LIVE].expiresAt.toMillis(),
      },
    ]);
    expect(callsTo('GET', '/announcements/test')).toHaveLength(1);
  });

  it('receipts count a delivery once and a read once, per browser and stage', async () => {
    const [live] = ours(await firstAnswer(false));
    const [test] = ours(await firstAnswer(true));
    const transport = apiPushTransport();
    const browserId = pushBrowserId();
    const db = adminDb();
    const receiptOf = (id: string, status: string) =>
      db.doc(`pushMessages/${id}/receipts/${status}_${browserId}`).get();
    const statsOf = async (id: string, status: string) =>
      (await db.doc(`pushMessages/${id}/stats/${status}`).get()).data();

    await expect(transport.record(receipt(live, false), browserId)).resolves.toEqual({
      delivered: true,
      read: false,
      alreadyRead: false,
    });
    expect(callsTo('POST', '/announcements/receipt')[0]).toMatchObject({
      authorization: null,
      body: {
        messageId: LIVE,
        status: 'live',
        receiptId: `live_${browserId}`,
        read: false,
      },
    });
    expect((await receiptOf(LIVE, 'live')).data()).toEqual({
      status: 'live',
      delivered: true,
      read: false,
    });
    expect(await statsOf(LIVE, 'live')).toEqual({
      delivered: 1,
      read: 0,
      lastReceiptId: `live_${browserId}`,
    });

    await expect(transport.record(receipt(live, true), browserId)).resolves.toEqual({
      delivered: false,
      read: true,
      alreadyRead: true,
    });
    await expect(transport.record(receipt(live, true), browserId)).resolves.toEqual({
      delivered: false,
      read: false,
      alreadyRead: true,
    });
    expect((await receiptOf(LIVE, 'live')).data()).toEqual({
      status: 'live',
      delivered: true,
      read: true,
    });
    expect(await statsOf(LIVE, 'live')).toEqual({
      delivered: 1,
      read: 1,
      lastReceiptId: `live_${browserId}`,
    });
    // The parent is never written: every visitor's list includes it.
    expect((await db.doc(`pushMessages/${LIVE}`).get()).data()).toEqual(seeded[LIVE]);

    // The test stage counts apart, under its own receipt id.
    await expect(transport.record(receipt(test, true), browserId)).resolves.toEqual({
      delivered: true,
      read: true,
      alreadyRead: true,
    });
    expect(await statsOf(TEST, 'test')).toEqual({
      delivered: 1,
      read: 1,
      lastReceiptId: `test_${browserId}`,
    });
  });

  it('a receipt for an expired, missing or moved announcement counts nothing, and is done', async () => {
    const transport = apiPushTransport();
    const browserId = pushBrowserId();
    const nothing = { delivered: false, read: false, alreadyRead: false };
    const gone: PushMessage = {
      id: EXPIRED,
      status: 'live',
      message: '契約測試：過期公告',
      expiresAt: now + MINUTE,
    };
    await expect(transport.record(receipt(gone, false), browserId)).resolves.toEqual(
      nothing,
    );
    await expect(
      transport.record(
        receipt({ ...gone, id: `contract-missing-${run}` }, false),
        browserId,
      ),
    ).resolves.toEqual(nothing);
    // Shown in test mode as live, moved to the test stage since.
    await expect(
      transport.record(receipt({ ...gone, id: TEST, status: 'live' }, true), browserId),
    ).resolves.toEqual(nothing);
    expect(callsTo('POST', '/announcements/receipt').map((call) => call.status)).toEqual([
      404, 404, 404,
    ]);
    const db = adminDb();
    expect(
      (await db.doc(`pushMessages/${EXPIRED}/receipts/live_${browserId}`).get()).exists,
    ).toBe(false);
    expect(
      (await db.doc(`pushMessages/${TEST}/receipts/live_${browserId}`).get()).exists,
    ).toBe(false);
  });
});
