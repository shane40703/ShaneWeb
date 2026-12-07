// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type Firestore,
} from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse, type FakeRequestInit } from '@/test/cloud-route';
import { announcementRoutes, RECEIPT_ATTEMPTS } from './announcements.server';
import { createCloudRouter } from './router.server';
import { fakeCloudDeps } from './testing';

const NOW = new Date('2026-11-28T12:00:00Z');
const HOUR = 3_600_000;
const BROWSER = '12345678-1234-1234-1234-123456789abc';
const OTHER_BROWSER = '00000000-0000-0000-0000-000000000000';
const at = (offset: number) => Timestamp.fromMillis(NOW.getTime() + offset);

type Filter = [field: string, op: string, value: unknown];

const idOf = (path: string) => path.split('/').at(-1)!;
const parentOf = (path: string) => path.split('/').slice(0, -1).join('/');
const isTimestamp = (value: unknown): value is Timestamp => value instanceof Timestamp;

/** FieldValue.increment's operand, or null for anything else. */
function incrementOf(value: unknown) {
  if (!(value instanceof FieldValue)) return null;
  const operand = (value as unknown as { operand?: unknown }).operand;
  return typeof operand === 'number' && value.isEqual(FieldValue.increment(operand))
    ? operand
    : null;
}

/** As Firestore matches: a range filter only matches values of its own type. */
function matches(stored: unknown, op: string, value: unknown) {
  if (op === '==') return stored === value;
  if (op === 'in') return (value as unknown[]).includes(stored);
  if (op === '>')
    return (
      isTimestamp(stored) && isTimestamp(value) && stored.toMillis() > value.toMillis()
    );
  throw new Error(`Unsupported filter ${op}`);
}

/**
 * Firestore as the announcement routes use it: filters, one order, limits, and single-attempt
 * transactions whose commits a test can make fail. It logs every read, write and query.
 */
function announcementsFirestore(initial: Record<string, DocumentData> = {}) {
  const docs = new Map(Object.entries(initial));
  const reads: string[] = [];
  const writes: Array<{ path: string; data: DocumentData; options?: unknown }> = [];
  const queries: Array<{
    collection: string;
    filters: Filter[];
    order: string[];
    fields: string[] | null;
    limit: number | null;
  }> = [];
  /** Errors the next commits throw instead of applying their writes. */
  const failCommits: unknown[] = [];

  function apply(path: string, data: DocumentData, options?: { merge?: boolean }) {
    const next: DocumentData = options?.merge ? { ...docs.get(path) } : {};
    for (const [key, value] of Object.entries(data)) {
      const step = incrementOf(value);
      if (step !== null)
        next[key] = (typeof next[key] === 'number' ? next[key] : 0) + step;
      else if (value instanceof FieldValue)
        throw new Error(`Unsupported transform on ${key}`);
      else next[key] = value;
    }
    docs.set(path, next);
  }

  const snapshot = (path: string) => {
    reads.push(path);
    const data = docs.get(path);
    return {
      id: idOf(path),
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : { ...data }),
    };
  };

  function query(
    path: string, filters: Filter[], order: string[], limit: number | null,
    fields: string[] | null = null,
  ) {
    return {
      where: (field: string, op: string, value: unknown) =>
        query(path, [...filters, [field, op, value]], order, limit, fields),
      orderBy: (field: string, direction = 'asc') =>
        query(path, filters, [...order, `${field} ${direction}`], limit, fields),
      select: (...mask: string[]) => query(path, filters, order, limit, mask),
      limit: (count: number) => query(path, filters, order, count, fields),
      get: async () => {
        queries.push({ collection: path, filters, order, limit, fields });
        let rows = [...docs.entries()]
          .filter(([docPath]) => parentOf(docPath) === path)
          .filter(([, data]) =>
            filters.every(([field, op, value]) => matches(data[field], op, value)),
          );
        for (const term of [...order].reverse()) {
          const [field, direction] = term.split(' ');
          rows = rows.sort(
            ([, a], [, b]) =>
              ((a[field] as Timestamp).toMillis() - (b[field] as Timestamp).toMillis()) *
              (direction === 'desc' ? -1 : 1),
          );
        }
        if (limit !== null) rows = rows.slice(0, limit);
        const found = rows.map(([docPath, data]) => ({
          id: idOf(docPath),
          data: () => fields ? Object.fromEntries(fields.map((key) => [key, data[key]])) : { ...data },
        }));
        return { docs: found, size: found.length };
      },
    };
  }

  function ref(path: string) {
    return {
      path,
      id: idOf(path),
      collection: (name: string) => collection(`${path}/${name}`),
    };
  }
  function collection(path: string) {
    return {
      path,
      doc: (id: string) => ref(`${path}/${id}`),
      ...query(path, [], [], null),
    };
  }

  // The options are kept in the calls for the tests to check; one call is one attempt.
  const runTransaction = vi.fn<
    (
      run: (transaction: unknown) => Promise<unknown>,
      options?: { maxAttempts?: number },
    ) => Promise<unknown>
  >(async (run) => {
    const pending: Array<[string, DocumentData, { merge?: boolean } | undefined]> = [];
    const transaction = {
      get: async (target: { path: string }) => snapshot(target.path),
      getAll: async (...targets: Array<{ path: string }>) =>
        targets.map((target) => snapshot(target.path)),
      set: (
        target: { path: string },
        data: DocumentData,
        options?: { merge?: boolean },
      ) => {
        pending.push([target.path, data, options]);
        return transaction;
      },
    };
    const result = await run(transaction);
    const failure = failCommits.shift();
    if (failure) throw failure;
    for (const [path, data, options] of pending) {
      writes.push({ path, data, options });
      apply(path, data, options);
    }
    return result;
  });

  const db = { collection, doc: ref, runTransaction } as unknown as Firestore;
  return { db, docs, reads, writes, queries, failCommits, runTransaction };
}

function setup(initial: Record<string, DocumentData> = {}) {
  const store = announcementsFirestore(initial);
  const fake = fakeCloudDeps({ db: store.db, now: () => NOW });
  const router = createCloudRouter([announcementRoutes], { deps: () => fake.deps });
  async function send(init: FakeRequestInit) {
    const { res, sent } = fakeResponse();
    await router(fakeRequest(init), res);
    return sent;
  }
  return { ...store, ...fake, send };
}

const report = (body: Record<string, unknown>) => ({
  method: 'POST',
  path: '/announcements/receipt',
  body: {
    messageId: 'notice',
    status: 'test',
    receiptId: `test_${BROWSER}`,
    read: false,
    ...body,
  },
});

beforeEach(() => {
  // No jitter in the retry pauses.
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /announcements', () => {
  const documents = {
    'pushMessages/later': {
      status: 'live',
      message: '第二則',
      expiresAt: at(2 * HOUR),
      // Legacy counters stay on the document and never leave the server.
      delivered: 9,
      read: 3,
      lastReceiptId: `live_${BROWSER}`,
    },
    'pushMessages/sooner': {
      status: 'live',
      message: '  第一則\n第二行  ',
      expiresAt: at(HOUR),
    },
    'pushMessages/preview': { status: 'test', message: '測試', expiresAt: at(HOUR / 2) },
    'pushMessages/draft': { status: 'draft', message: '草稿', expiresAt: at(HOUR) },
    'pushMessages/shouting': { status: 'LIVE', message: '大寫', expiresAt: at(HOUR) },
    'pushMessages/blank': { status: 'live', message: '   ', expiresAt: at(HOUR) },
    'pushMessages/long': {
      status: 'live',
      message: 'x'.repeat(2001),
      expiresAt: at(HOUR),
    },
    'pushMessages/over': { status: 'live', message: '過期', expiresAt: at(-1) },
    'pushMessages/typed': {
      status: 'live',
      message: '字串時間',
      expiresAt: '2099-01-01',
    },
    'pushMessages/sooner/stats/live': { delivered: 1, read: 0 },
  };

  it('lists live announcements only, soonest expiry first, checked as the page checks them', async () => {
    const { send, queries } = setup(documents);
    const sent = await send({ path: '/announcements' });
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({
      messages: [
        {
          id: 'sooner',
          status: 'live',
          message: '第一則\n第二行',
          expiresAt: NOW.getTime() + HOUR,
        },
        {
          id: 'later',
          status: 'live',
          message: '第二則',
          expiresAt: NOW.getTime() + 2 * HOUR,
        },
      ],
    });
    expect(queries).toHaveLength(1);
    const [{ collection, filters, order, limit }] = queries;
    expect(collection).toBe('pushMessages');
    expect(filters.map(([field, op]) => `${field} ${op}`)).toEqual([
      'status ==',
      'expiresAt >',
    ]);
    expect(filters[0][2]).toBe('live');
    expect((filters[1][2] as Timestamp).toMillis()).toBe(NOW.getTime());
    expect(order).toEqual(['expiresAt asc']);
    expect(limit).toBe(20);
    expect(queries[0].fields).toEqual(['status', 'expiresAt', 'message']);
    // Four live documents came back (two of them unreadable): four reads.
    expect(sent.headers['x-cloud-cost']).toBe('reads=4;writes=0');
  });

  it('is one CDN copy for everyone for 5 minutes', async () => {
    const sent = await setup(documents).send({ path: '/announcements' });
    expect(sent.headers['cache-control']).toBe('public, max-age=0, must-revalidate');
    expect(sent.headers['vercel-cdn-cache-control']).toBe(
      'max-age=300, stale-while-revalidate=60',
    );
    expect(sent.headers['vercel-cache-tag']).toBe('cloud-announcements');
  });

  it('answers an empty list for one read', async () => {
    const sent = await setup().send({ path: '/announcements' });
    expect(sent.body).toEqual({ messages: [] });
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
  });

  it('refuses query strings before Firestore, so the CDN copy cannot be bypassed', async () => {
    const { send, queries, lease } = setup(documents);
    for (const path of ['/announcements?x=1', '/announcements/test?stage=test']) {
      const sent = await send({ path });
      expect(sent.statusCode, path).toBe(400);
      expect(sent.body).toMatchObject({ error: { code: 'invalid-argument' } });
      expect(sent.headers['cache-control']).toBe('private, no-store');
    }
    expect(queries).toEqual([]);
    expect(lease).not.toHaveBeenCalled();
  });

  it('cannot be written to', async () => {
    const { send, runTransaction } = setup(documents);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const sent = await send({
        method,
        path: '/announcements',
        body: { status: 'live' },
      });
      expect(sent.statusCode, method).toBe(405);
      expect(sent.headers.allow).toBe('GET');
    }
    expect(runTransaction).not.toHaveBeenCalled();
  });
});

describe('GET /announcements/test', () => {
  it('lists test and live announcements together, on a 30-second CDN copy', async () => {
    const { send, queries } = setup({
      'pushMessages/live': { status: 'live', message: '正式', expiresAt: at(2 * HOUR) },
      'pushMessages/preview': { status: 'test', message: '測試', expiresAt: at(HOUR) },
      'pushMessages/draft': { status: 'draft', message: '草稿', expiresAt: at(HOUR) },
    });
    const sent = await send({ path: '/announcements/test' });
    expect(sent.body).toEqual({
      messages: [
        {
          id: 'preview',
          status: 'test',
          message: '測試',
          expiresAt: NOW.getTime() + HOUR,
        },
        {
          id: 'live',
          status: 'live',
          message: '正式',
          expiresAt: NOW.getTime() + 2 * HOUR,
        },
      ],
    });
    expect(queries[0].filters[0]).toEqual(['status', 'in', ['live', 'test']]);
    expect(queries[0].limit).toBe(20);
    expect(sent.headers['vercel-cdn-cache-control']).toBe(
      'max-age=30, stale-while-revalidate=30',
    );
    expect(sent.headers['vercel-cache-tag']).toBe('cloud-announcements');
  });
});

describe('POST /announcements/receipt', () => {
  const parent = {
    status: 'test',
    message: '公告',
    expiresAt: at(HOUR),
    testDelivered: 4,
  };
  const stats = 'pushMessages/notice/stats/test';
  const receipt = `pushMessages/notice/receipts/test_${BROWSER}`;

  it('counts a delivery and then a read, each once, never touching the announcement or reading the totals', async () => {
    const original = { ...parent };
    const { send, docs, reads, writes } = setup({ 'pushMessages/notice': original });

    let sent = await send(report({ read: false }));
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({ delivered: true, read: false, alreadyRead: false });
    expect(sent.headers['x-cloud-cost']).toBe('reads=2;writes=2');
    expect(sent.headers['cache-control']).toBe('private, no-store');
    expect(docs.get(stats)).toEqual({
      delivered: 1,
      read: 0,
      lastReceiptId: `test_${BROWSER}`,
    });
    expect(docs.get(receipt)).toEqual({ status: 'test', delivered: true, read: false });

    sent = await send(report({ read: true }));
    expect(sent.body).toEqual({ delivered: false, read: true, alreadyRead: true });
    expect(docs.get(stats)).toMatchObject({ delivered: 1, read: 1 });
    expect(docs.get(receipt)).toEqual({ status: 'test', delivered: true, read: true });

    // Repeats count nothing and write nothing; a stale tab's unread report cannot undo a read.
    for (const read of [true, false]) {
      sent = await send(report({ read }));
      expect(sent.body).toEqual({ delivered: false, read: false, alreadyRead: true });
      expect(sent.headers['x-cloud-cost']).toBe('reads=2;writes=0');
    }
    expect(docs.get(stats)).toMatchObject({ delivered: 1, read: 1 });
    expect(docs.get(receipt)).toMatchObject({ read: true });

    expect(docs.get('pushMessages/notice')).toBe(original);
    expect(writes.map(({ path }) => path)).not.toContain('pushMessages/notice');
    expect(reads).not.toContain(stats);
    expect(writes.find(({ path }) => path === stats)?.options).toEqual({ merge: true });
  });

  it('counts a first report that is already read as one delivery and one read', async () => {
    const { send, docs } = setup({ 'pushMessages/notice': parent });
    const sent = await send(report({ read: true }));
    expect(sent.body).toEqual({ delivered: true, read: true, alreadyRead: true });
    expect(docs.get(stats)).toEqual({
      delivered: 1,
      read: 1,
      lastReceiptId: `test_${BROWSER}`,
    });
  });

  it('adds to the totals other browsers left, keeping them integers', async () => {
    const { send, docs } = setup({
      'pushMessages/notice': parent,
      [stats]: { delivered: 7, read: 5, lastReceiptId: `test_${OTHER_BROWSER}` },
      // A receipt an older version created next to the legacy counters on the document.
      [`pushMessages/notice/receipts/test_${OTHER_BROWSER}`]: {
        status: 'test',
        delivered: true,
        read: false,
      },
    });
    await send(report({ read: false }));
    expect(docs.get(stats)).toEqual({
      delivered: 8,
      read: 5,
      lastReceiptId: `test_${BROWSER}`,
    });
    // Its delivery was counted on the document already: only its read is new here.
    const sent = await send(report({ receiptId: `test_${OTHER_BROWSER}`, read: true }));
    expect(sent.body).toEqual({ delivered: false, read: true, alreadyRead: true });
    expect(docs.get(stats)).toEqual({
      delivered: 8,
      read: 6,
      lastReceiptId: `test_${OTHER_BROWSER}`,
    });
    expect(docs.get('pushMessages/notice')).toMatchObject({ testDelivered: 4 });
  });

  it('keeps the receipts and totals of test and live apart when a test notice goes live', async () => {
    const { send, docs } = setup({ 'pushMessages/notice': parent });
    await send(report({ read: true }));
    docs.set('pushMessages/notice', { ...parent, status: 'live' });
    const sent = await send(
      report({ status: 'live', receiptId: `live_${BROWSER}`, read: true }),
    );
    expect(sent.body).toEqual({ delivered: true, read: true, alreadyRead: true });
    expect(docs.get(stats)).toMatchObject({ delivered: 1, read: 1 });
    expect(docs.get('pushMessages/notice/stats/live')).toMatchObject({
      delivered: 1,
      read: 1,
    });
    expect(docs.get(`pushMessages/notice/receipts/live_${BROWSER}`)).toEqual({
      status: 'live',
      delivered: true,
      read: true,
    });
  });

  it('answers 404 for a missing, expired, withdrawn or other-stage announcement, counting nothing', async () => {
    const cases: Array<[string, DocumentData | undefined, Record<string, unknown>?]> = [
      ['missing', undefined],
      ['expired', { ...parent, expiresAt: at(-1) }],
      ['expiring now', { ...parent, expiresAt: at(0) }],
      ['promoted to live', { ...parent, status: 'live' }],
      [
        'reported for live while still a test',
        parent,
        {
          status: 'live',
          receiptId: `live_${BROWSER}`,
        },
      ],
      ['a draft', { ...parent, status: 'draft' }],
      ['blank', { ...parent, message: '  ' }],
      ['a string expiry', { ...parent, expiresAt: '2099-01-01' }],
    ];
    for (const [name, data, body] of cases) {
      const { send, writes, runTransaction } = setup(
        data ? { 'pushMessages/notice': data } : {},
      );
      const sent = await send(report({ read: true, ...body }));
      expect(sent.statusCode, name).toBe(404);
      expect(sent.body).toMatchObject({
        error: { code: 'not-found', reason: 'no-announcement' },
      });
      expect(sent.headers['x-cloud-cost']).toBe('reads=2;writes=0');
      expect(writes, name).toEqual([]);
      expect(runTransaction).toHaveBeenCalledOnce();
    }
  });

  it('refuses a malformed report before Firestore', async () => {
    const { send, runTransaction, lease } = setup({ 'pushMessages/notice': parent });
    const bodies: unknown[] = [
      undefined,
      [],
      'messageId=notice',
      {},
      { ...report({}).body, status: 'LIVE' },
      { ...report({}).body, receiptId: `live_${BROWSER}` },
      { ...report({}).body, receiptId: `test_${BROWSER.toUpperCase()}` },
      { ...report({}).body, receiptId: `test_${BROWSER.slice(1)}` },
      { ...report({}).body, receiptId: `test_${'x'.repeat(36)}` },
      { ...report({}).body, receiptId: BROWSER },
      { ...report({}).body, read: 'true' },
      { ...report({}).body, messageId: '' },
      { ...report({}).body, messageId: 'notice/receipts/x' },
      { ...report({}).body, messageId: '..' },
      { ...report({}).body, messageId: '__notice__' },
      { ...report({}).body, messageId: 'é'.repeat(751) },
      { ...report({}).body, messageId: 42 },
    ];
    for (const body of bodies) {
      const sent = await send({ method: 'POST', path: '/announcements/receipt', body });
      expect(sent.statusCode, JSON.stringify(body)).toBe(400);
      expect(sent.body).toMatchObject({
        error: { code: 'invalid-argument', reason: 'bad-receipt' },
      });
      expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
    }
    const huge = await send(report({ padding: 'x'.repeat(5000) }));
    expect(huge.statusCode).toBe(413);
    expect(runTransaction).not.toHaveBeenCalled();
    expect(lease).not.toHaveBeenCalled();
  });

  it('accepts the longest document id Firestore allows', async () => {
    const id = 'é'.repeat(750);
    const { send, docs } = setup({ [`pushMessages/${id}`]: parent });
    const sent = await send(report({ messageId: id }));
    expect(sent.statusCode).toBe(200);
    expect(docs.get(`pushMessages/${id}/stats/test`)).toMatchObject({ delivered: 1 });
  });

  it('counts only what is stored, whatever else a visitor puts in the report', async () => {
    const { send, docs } = setup({ 'pushMessages/notice': parent });
    await send(report({ delivered: 100, testDelivered: 100, lastReceiptId: 'x' }));
    expect(docs.get(stats)).toEqual({
      delivered: 1,
      read: 0,
      lastReceiptId: `test_${BROWSER}`,
    });
    expect(docs.get('pushMessages/notice')).toEqual(parent);
  });

  it('tries again within a second when another transaction got in the way, three attempts in all', async () => {
    const { send, docs, failCommits, runTransaction } = setup({
      'pushMessages/notice': parent,
    });
    // gRPC reports ABORTED as 10; the REST transport as HTTP 409.
    failCommits.push({ code: 10 }, { code: 409 });
    let sent = await send(report({}));
    expect(sent.body).toEqual({ delivered: true, read: false, alreadyRead: false });
    expect(runTransaction).toHaveBeenCalledTimes(RECEIPT_ATTEMPTS);
    for (const [, options] of runTransaction.mock.calls)
      expect(options).toMatchObject({ maxAttempts: 1 });
    expect(docs.get(stats)).toMatchObject({ delivered: 1 });
    // Each attempt read its two documents, and the writes of each attempt that reached its
    // commit count as spent: the ledger cannot tell a refused commit from an applied one.
    expect(sent.headers['x-cloud-cost']).toBe('reads=6;writes=6');

    failCommits.push({ code: 10 }, { code: 10 }, { code: 10 });
    sent = await send(report({ receiptId: `test_${OTHER_BROWSER}` }));
    expect(sent.statusCode).toBe(409);
    expect(sent.body).toMatchObject({ error: { code: 'aborted' } });
    expect(runTransaction).toHaveBeenCalledTimes(2 * RECEIPT_ATTEMPTS);
    expect(docs.get(stats)).toMatchObject({ delivered: 1 });
  });

  it('does not retry other failures', async () => {
    const { send, failCommits, runTransaction, docs } = setup({
      'pushMessages/notice': parent,
    });
    failCommits.push({ code: 14 });
    const sent = await send(report({}));
    expect(sent.statusCode).toBe(503);
    expect(sent.body).toMatchObject({ error: { code: 'unavailable' } });
    expect(runTransaction).toHaveBeenCalledOnce();
    expect(docs.has(stats)).toBe(false);
  });

  it('is a POST only, and never cached', async () => {
    const { send } = setup({ 'pushMessages/notice': parent });
    const sent = await send({ path: '/announcements/receipt' });
    expect(sent.statusCode).toBe(405);
    expect(sent.headers.allow).toBe('POST');
    expect(sent.headers['cache-control']).toBe('private, no-store');
  });
});
