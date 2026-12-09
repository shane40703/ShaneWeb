// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse } from '@/test/cloud-route';
import { createCloudRouter } from './router.server';
import { documentBytes } from './metered.server';
import {
  attemptProblem,
  createSyncRecordRoutes,
  DELETION_LOG_BYTES,
  encodeCursor,
  noteProblem,
  SINCE_READ_OVERLAP_MS,
  storedDeletionLog,
  syncRecordRoutes,
  type SyncRecordRouteOptions,
} from './sync-records.server';
import {
  emptyQueriesFirestore,
  fakeCloudDeps,
  fakeFirestore,
  queryingFirestore,
} from './testing';

/**
 * The record routes with fake Firestore documents: what they validate before any read, and the
 * routes a document read or a plain write serves. Queries, counts and transactions run against
 * the emulator in scripts/test-api-records.ts.
 */

const AUTH = { authorization: 'Bearer token-u1' };

function attempt(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    mode: 'practice',
    subject: 'law',
    year: null,
    questionIds: ['law-114-01'],
    answers: { 'law-114-01': 1 },
    startedAt: '2026-11-12T00:00:00.000Z',
    submittedAt: '2026-11-12T00:01:00.000Z',
    elapsedSeconds: 60,
    correctCount: 1,
    wrongCount: 0,
    unansweredCount: 0,
    ...overrides,
  };
}

async function call(
  method: string,
  path: string,
  {
    body,
    headers = AUTH,
    docs = {},
    options,
    writeLimit,
  }: {
    body?: unknown;
    headers?: Record<string, string>;
    docs?: Record<string, Record<string, unknown>>;
    options?: SyncRecordRouteOptions;
    writeLimit?: number;
  } = {},
) {
  const store = fakeFirestore(docs);
  const { deps, lease } = fakeCloudDeps({
    db: store.db,
    accountLimit:
      writeLimit === undefined ? undefined : { reads: 20_000, writes: writeLimit },
  });
  const router = createCloudRouter([createSyncRecordRoutes(options)], {
    deps: () => deps,
  });
  const { res, sent } = fakeResponse();
  await router(fakeRequest({ method, path, body, headers }), res);
  return { sent, store, lease };
}

describe('sync record routes', () => {
  it('registers the record routes', () => {
    expect(
      syncRecordRoutes.map(({ path, route }) => `${route.methods.join(',')} ${path}`),
    ).toEqual([
      'POST /sync/attempts/pull',
      'POST /sync/attempts/count',
      'POST /sync/attempts/push',
      'POST /sync/attempts/delete',
      'GET /sync/deletions',
      'POST /sync/notes/pull',
      'POST /sync/notes/push',
      'GET /sync/difficult',
      'POST /sync/difficult',
    ]);
    expect(syncRecordRoutes.every(({ route }) => route.auth === 'required')).toBe(true);
  });

  it('needs a signed-in account, and touches nothing without one', async () => {
    const { sent, lease } = await call('GET', '/sync/deletions', { headers: {} });
    expect(sent.statusCode).toBe(401);
    expect(sent.body).toMatchObject({ error: { code: 'unauthenticated' } });
    expect(lease).not.toHaveBeenCalled();
  });

  it('answers 405 with the methods a path allows', async () => {
    const push = await call('GET', '/sync/attempts/push');
    expect(push.sent.statusCode).toBe(405);
    expect(push.sent.headers.allow).toBe('POST');
    const difficult = await call('PUT', '/sync/difficult', { body: {} });
    expect(difficult.sent.statusCode).toBe(405);
    expect(difficult.sent.headers.allow).toBe('GET, POST');
  });

  it('refuses a body over its size before reading anything', async () => {
    const { sent, lease } = await call('POST', '/sync/attempts/pull', {
      body: { mode: 'all' },
      headers: { ...AUTH, 'content-length': String(65 * 1024) },
    });
    expect(sent.statusCode).toBe(413);
    expect(lease).not.toHaveBeenCalled();
  });
});

describe('GET /sync/deletions', () => {
  it('answers an account without a log as empty, for one read', async () => {
    const { sent } = await call('GET', '/sync/deletions');
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({ exists: false, attemptIds: [], syncedAt: null });
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    expect(sent.headers['cache-control']).toBe('private, no-store');
  });

  it("reads the signed-in account's log only, ids only, its time in ms", async () => {
    const { sent } = await call('GET', '/sync/deletions', {
      docs: {
        'users/u1/deletions/attempts': {
          attemptIds: ['a1', 42, 'a2'],
          syncedAt: Timestamp.fromMillis(1_764_000_000_123),
        },
        'users/u2/deletions/attempts': { attemptIds: ['other'] },
      },
    });
    expect(sent.body).toEqual({
      exists: true,
      attemptIds: ['a1', 'a2'],
      syncedAt: 1_764_000_000_123,
    });
  });
});

describe('the deletion log as stored', () => {
  const path = 'users/u1/deletions/attempts';
  const size = (ids: readonly string[]) =>
    documentBytes(path, { attemptIds: ids, syncedAt: FieldValue.serverTimestamp() });

  it("keeps every one of the app's own ids", () => {
    const ids = Array.from({ length: 1000 }, (_, index) => `paper-law-114-${index}`);
    expect(storedDeletionLog(path, ids)).toEqual(ids);
  });

  it('drops the oldest ids when long ones would take it past its size', () => {
    const ids = Array.from(
      { length: 1000 },
      (_, index) => `${index}-${'x'.repeat(1400)}`,
    );
    const kept = storedDeletionLog(path, ids);
    expect(size(kept)).toBeLessThanOrEqual(DELETION_LOG_BYTES);
    expect(kept.length).toBeGreaterThan(50);
    // The newest stay, in order.
    expect(kept).toEqual(ids.slice(-kept.length));
  });
});

describe('GET /sync/difficult', () => {
  it('answers no list as an empty one', async () => {
    const { sent } = await call('GET', '/sync/difficult');
    expect(sent.body).toEqual({
      exists: false,
      questionIds: [],
      updatedAt: null,
      syncedAt: null,
      valid: true,
    });
  });

  it('answers the stored list sorted, each once, strings only', async () => {
    const { sent } = await call('GET', '/sync/difficult', {
      docs: {
        'users/u1/settings/difficult': {
          questionIds: ['law-114-02', 'law-114-01', 'law-114-02', 7],
          updatedAt: '2026-11-28T00:00:00.000Z',
          syncedAt: Timestamp.fromMillis(5_000),
        },
      },
    });
    expect(sent.body).toEqual({
      exists: true,
      questionIds: ['law-114-01', 'law-114-02'],
      updatedAt: '2026-11-28T00:00:00.000Z',
      syncedAt: 5_000,
      valid: true,
    });
  });

  it('says a list this version cannot read is not valid, instead of guessing', async () => {
    const { sent } = await call('GET', '/sync/difficult', {
      docs: { 'users/u1/settings/difficult': { questionIds: 'invalid' } },
    });
    expect(sent.body).toMatchObject({ exists: true, questionIds: null, valid: false });
  });
});

describe('POST /sync/attempts/pull by id', () => {
  const docs = {
    'users/u1/attempts/x1': {
      ...attempt('x1', { subject: 'future' }),
      syncedAt: Timestamp.fromMillis(1_500),
    },
    'users/u1/attempts/x2': { ...attempt('x2'), syncedAt: Timestamp.fromMillis(2_500) },
    'users/u2/attempts/x3': attempt('x3'),
  };

  it('answers the records asked for as stored, missing ones left out, a read for each id', async () => {
    const { sent } = await call('POST', '/sync/attempts/pull', {
      docs,
      body: { mode: 'ids', ids: ['x1', 'missing', 'x3', 'x1'] },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toMatchObject({
      docs: [{ id: 'x1', data: attempt('x1', { subject: 'future' }), syncedAt: 1_500 }],
      nextCursor: null,
    });
    // Each id once; another account's record is never this account's.
    expect(sent.headers['x-cloud-cost']).toBe('reads=3;writes=0');
  });

  it('stops short of the answer budget and goes on from its cursor', async () => {
    const options = { answerBudgetBytes: 8 * 1024 + 300 };
    const first = await call('POST', '/sync/attempts/pull', {
      docs,
      options,
      body: { mode: 'ids', ids: ['x1', 'x2'] },
    });
    const page = first.sent.body as { docs: { id: string }[]; nextCursor: string };
    expect(page.docs.map((doc) => doc.id)).toEqual(['x1']);
    expect(page.nextCursor).toEqual(expect.any(String));
    const rest = await call('POST', '/sync/attempts/pull', {
      docs,
      options,
      body: { mode: 'ids', ids: ['x1', 'x2'], cursor: page.nextCursor },
    });
    expect(rest.sent.body).toMatchObject({ docs: [{ id: 'x2' }], nextCursor: null });
    // Only the ids not answered yet are read again.
    expect(rest.sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
  });

  it.each([
    ['no mode', {}],
    ['an unknown mode', { mode: 'every' }],
    ['a negative time', { mode: 'since', after: -1 }],
    ['a time that is not a whole ms', { mode: 'since', after: 1.5 }],
    ['no ids', { mode: 'ids', ids: [] }],
    [
      '31 ids',
      { mode: 'ids', ids: Array.from({ length: 31 }, (_, index) => `x${index}`) },
    ],
    ['an id with a slash', { mode: 'ids', ids: ['a/b'] }],
    ['a reserved id', { mode: 'ids', ids: ['__name__'] }],
  ])('refuses %s before reading anything', async (_name, body) => {
    const { sent, lease } = await call('POST', '/sync/attempts/pull', { body });
    expect(sent.statusCode).toBe(400);
    expect(sent.body).toMatchObject({
      error: { code: 'invalid-argument', reason: expect.stringMatching(/^invalid-/) },
    });
    expect(lease).not.toHaveBeenCalled();
  });

  it.each([
    ['not base64url JSON', 'not a cursor'],
    ['one of another mode', encodeCursor({ m: 'a', id: 'x1' })],
    ['one past the ids', encodeCursor({ m: 'i', i: 2 })],
  ])('refuses a cursor that is %s', async (_name, cursor) => {
    const { sent, lease } = await call('POST', '/sync/attempts/pull', {
      body: { mode: 'ids', ids: ['x1', 'x2'], cursor },
    });
    expect(sent.statusCode).toBe(400);
    expect(sent.body).toMatchObject({ error: { reason: 'invalid-cursor' } });
    expect(lease).not.toHaveBeenCalled();
  });

  it('reads notes by time or whole, never by id', async () => {
    const { sent } = await call('POST', '/sync/notes/pull', {
      body: { mode: 'ids', ids: ['law-114-01'] },
    });
    expect(sent.statusCode).toBe(400);
  });
});

describe('POST /sync/attempts/push', () => {
  it('writes each record with the server time and moves the marker, skipping what the log lists', async () => {
    const { sent, store } = await call('POST', '/sync/attempts/push', {
      docs: { 'users/u1/deletions/attempts': { attemptIds: ['gone'] } },
      body: { attempts: [attempt('a1'), attempt('gone'), attempt('a2')] },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({
      results: [
        { id: 'a1', status: 'written' },
        { id: 'gone', status: 'deleted' },
        { id: 'a2', status: 'written' },
      ],
    });
    // One read of the log, a write each, and the marker.
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=3');
    const written = store.writes.filter(({ path }) =>
      path.startsWith('users/u1/attempts/'),
    );
    expect(written.map(({ path }) => path)).toEqual([
      'users/u1/attempts/a1',
      'users/u1/attempts/a2',
    ]);
    expect(written[0].data).toEqual({
      ...attempt('a1'),
      syncedAt: expect.any(FieldValue),
    });
    expect(
      (written[0].data.syncedAt as FieldValue).isEqual(FieldValue.serverTimestamp()),
    ).toBe(true);
    // Each field sent replaces the stored one whole: a merge would add answers keys forever.
    expect(written[0].options).toEqual({
      mergeFields: [...Object.keys(attempt('a1')), 'syncedAt'],
    });
    const markers = store.writes.filter(
      ({ path }) => path === 'users/u1/meta/syncMarker',
    );
    expect(markers.map(({ data }) => Object.keys(data))).toEqual([['attempts']]);
    expect(store.commits).toEqual([
      ['users/u1/attempts/a1', 'users/u1/attempts/a2', 'users/u1/meta/syncMarker'],
    ]);
  });

  it('needs no write allowance for deleted records and refuses the entire batch when the marker would exceed it', async () => {
    const docs = { 'users/u1/deletions/attempts': { attemptIds: ['gone'] } };
    const skipped = await call('POST', '/sync/attempts/push', {
      docs,
      writeLimit: 0,
      body: { attempts: [attempt('gone')] },
    });
    expect(skipped.sent.body).toEqual({ results: [{ id: 'gone', status: 'deleted' }] });
    expect(skipped.sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    const refused = await call('POST', '/sync/attempts/push', {
      docs,
      writeLimit: 1,
      body: { attempts: [attempt('new')] },
    });
    expect(refused.sent.statusCode).toBe(429);
    expect(refused.sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    expect(refused.store.writes).toEqual([]);
  });

  it('refuses records the rules refused, each on its own, reading nothing for them', async () => {
    const { sent, lease } = await call('POST', '/sync/attempts/push', {
      body: {
        attempts: [
          attempt('x', { mode: 'random' }),
          attempt('y', { note: 'extra' }),
          attempt('z', { elapsedSeconds: -1 }),
          attempt('w', { questionIds: Array.from({ length: 201 }, () => 'law-114-01') }),
        ],
      },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({
      results: [
        { id: 'x', status: 'rejected', reason: 'invalid-mode' },
        { id: 'y', status: 'rejected', reason: 'unknown-field' },
        { id: 'z', status: 'rejected', reason: 'invalid-count' },
        { id: 'w', status: 'rejected', reason: 'invalid-question-ids' },
      ],
    });
    expect(lease).not.toHaveBeenCalled();
  });

  it('writes a record sent twice in one request once', async () => {
    const { sent } = await call('POST', '/sync/attempts/push', {
      body: { attempts: [attempt('a1'), attempt('a1')] },
    });
    expect(sent.body).toEqual({
      results: [
        { id: 'a1', status: 'written' },
        { id: 'a1', status: 'rejected', reason: 'repeated-id' },
      ],
    });
  });

  it.each([
    ['no list', {}],
    ['an empty list', { attempts: [] }],
    [
      '26 records',
      { attempts: Array.from({ length: 26 }, (_, index) => attempt(`a${index}`)) },
    ],
  ])('refuses %s', async (_name, body) => {
    const { sent } = await call('POST', '/sync/attempts/push', { body });
    expect(sent.statusCode).toBe(400);
    expect(sent.body).toMatchObject({ error: { reason: 'invalid-attempts' } });
  });
});

describe('what the record routes accept', () => {
  it('takes an attempt as firestore.rules did, with limits on its size', () => {
    expect(attemptProblem(attempt('a1'))).toBeNull();
    expect(attemptProblem(attempt('a1', { year: 114, subject: 'mixed' }))).toBeNull();
    // A count-only daily record: no questions, no answers.
    expect(attemptProblem(attempt('a1', { questionIds: [], answers: {} }))).toBeNull();
    // Saved before the year was written: the rules never asked for it.
    const withoutYear: Record<string, unknown> = attempt('a1');
    delete withoutYear.year;
    expect(attemptProblem(withoutYear)).toBeNull();
    expect(attemptProblem(null)).toBe('not-an-object');
    expect(attemptProblem([attempt('a1')])).toBe('not-an-object');
    expect(attemptProblem(attempt('a1', { syncedAt: 1 }))).toBe('unknown-field');
    expect(attemptProblem(attempt('a/1'))).toBe('invalid-id');
    expect(attemptProblem(attempt('..'))).toBe('invalid-id');
    expect(attemptProblem(attempt('x'.repeat(201)))).toBe('invalid-id');
    expect(attemptProblem(attempt('a1', { subject: 7 }))).toBe('invalid-subject');
    expect(attemptProblem(attempt('a1', { subject: 'x'.repeat(41) }))).toBe(
      'invalid-subject',
    );
    expect(attemptProblem(attempt('a1', { year: '114' }))).toBe('invalid-year');
    expect(attemptProblem(attempt('a1', { questionIds: [1] }))).toBe(
      'invalid-question-ids',
    );
    expect(attemptProblem(attempt('a1', { questionIds: ['x'.repeat(81)] }))).toBe(
      'invalid-question-ids',
    );
    expect(attemptProblem(attempt('a1', { answers: [] }))).toBe('invalid-answers');
    expect(attemptProblem(attempt('a1', { answers: { q: 1.5 } }))).toBe(
      'invalid-answers',
    );
    expect(attemptProblem(attempt('a1', { answers: { __name__: 1 } }))).toBe(
      'invalid-answers',
    );
    expect(attemptProblem(attempt('a1', { startedAt: 1 }))).toBe('invalid-time');
    expect(attemptProblem(attempt('a1', { submittedAt: 'x'.repeat(41) }))).toBe(
      'invalid-time',
    );
    expect(attemptProblem(attempt('a1', { correctCount: 1.5 }))).toBe('invalid-count');
    expect(attemptProblem(attempt('a1', { wrongCount: -1 }))).toBe('invalid-count');
    // Within every other limit, but each character takes six bytes as JSON.
    const questionIds = Array.from({ length: 200 }, () => '\u0001'.repeat(80));
    expect(attemptProblem(attempt('a1', { questionIds }))).toBe('too-large');
  });

  it('takes a note version as firestore.rules did', () => {
    const note = {
      questionId: 'law-114-01',
      content: '筆記',
      updatedAt: '2026-11-12T00:00:00.000Z',
    };
    expect(noteProblem(note)).toBeNull();
    // A cleared note is stored as ''.
    expect(noteProblem({ ...note, content: '' })).toBeNull();
    // 20000 characters, however many UTF-16 units they take.
    expect(noteProblem({ ...note, content: '𠀀'.repeat(20_000) })).toBeNull();
    expect(noteProblem({ ...note, content: 'x'.repeat(20_001) })).toBe('invalid-content');
    expect(noteProblem({ ...note, syncedAt: 1 })).toBe('unknown-field');
    expect(noteProblem({ ...note, questionId: 'a/b' })).toBe('invalid-question-id');
    expect(noteProblem({ ...note, questionId: 'x'.repeat(81) })).toBe(
      'invalid-question-id',
    );
    expect(noteProblem({ ...note, content: 5 })).toBe('invalid-content');
    expect(noteProblem({ ...note, updatedAt: '' })).toBe('invalid-updated-at');
    expect(noteProblem({ ...note, updatedAt: 'x'.repeat(41) })).toBe(
      'invalid-updated-at',
    );
  });

  it.each([
    ['/sync/attempts/delete', { ids: [] }],
    [
      '/sync/attempts/delete',
      { ids: Array.from({ length: 101 }, (_, index) => `a${index}`) },
    ],
    ['/sync/attempts/delete', { ids: [7] }],
    ['/sync/notes/push', { notes: [] }],
    ['/sync/notes/push', { notes: Array.from({ length: 21 }, () => ({})) }],
    ['/sync/difficult', { changes: {} }],
    ['/sync/difficult', { changes: { 'law-114-01': 'yes' } }],
    [
      '/sync/difficult',
      {
        changes: Object.fromEntries(
          Array.from({ length: 501 }, (_, index) => [`q${index}`, true]),
        ),
      },
    ],
    ['/sync/difficult', { changes: { ['x'.repeat(81)]: true } }],
  ])(
    'refuses a %s body that does not fit before touching Firestore',
    async (path, body) => {
      const { sent, lease } = await call('POST', path, { body });
      expect(sent.statusCode).toBe(400);
      expect(lease).not.toHaveBeenCalled();
    },
  );
});

describe('the request log of a pull', () => {
  /** The line one pull logged, with every query answering no documents. */
  async function logged(path: string, body: unknown) {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { deps } = fakeCloudDeps({ db: emptyQueriesFirestore() });
    const router = createCloudRouter([createSyncRecordRoutes()], { deps: () => deps });
    const { res, sent } = fakeResponse();
    await router(fakeRequest({ method: 'POST', path, body, headers: AUTH }), res);
    const lines = info.mock.calls.map(([, json]) => JSON.parse(String(json)));
    info.mockRestore();
    expect(lines).toHaveLength(1);
    return { sent, line: lines[0] as Record<string, unknown> };
  }

  it("logs a full read's reason when it is one the browser sends, and ignores any other", async () => {
    let { sent, line } = await logged('/sync/attempts/pull', {
      mode: 'all',
      reason: 'no-checkpoint',
    });
    expect(sent.statusCode).toBe(200);
    expect(line).toMatchObject({
      route: 'POST /sync/attempts/pull',
      mode: 'all',
      page: 'first',
      reason: 'no-checkpoint',
    });
    for (const reason of [
      'users/u1',
      42,
      ['no-checkpoint'],
      { why: 'x' },
      null,
      undefined,
    ]) {
      ({ sent, line } = await logged('/sync/attempts/pull', { mode: 'all', reason }));
      // Never refused: tabs on either side of a deploy send what they know.
      expect(sent.statusCode, JSON.stringify(reason)).toBe(200);
      expect(line.mode).toBe('all');
      expect(line).not.toHaveProperty('reason');
    }
    ({ line } = await logged('/sync/notes/pull', {
      mode: 'all',
      reason: 'note-not-held',
      cursor: encodeCursor({ m: 'a', id: 'law-114-01' }),
    }));
    expect(line).toMatchObject({
      route: 'POST /sync/notes/pull',
      mode: 'all',
      page: 'next',
      reason: 'note-not-held',
    });
    // The cursor and the id in it stay out of the log.
    expect(JSON.stringify(line)).not.toContain('law-114-01');
  });

  it('logs the mode and page of every pull', async () => {
    const pulls: Array<[unknown, Record<string, unknown>]> = [
      [
        { mode: 'since', after: 0 },
        { mode: 'since', page: 'first' },
      ],
      [
        {
          mode: 'since',
          after: 0,
          cursor: encodeCursor({ m: 's', s: 1, n: 0, id: 'a1' }),
        },
        { mode: 'since', page: 'next' },
      ],
      [
        { mode: 'ids', ids: ['a1', 'a2'] },
        { mode: 'ids', page: 'first' },
      ],
      [
        { mode: 'ids', ids: ['a1', 'a2'], cursor: encodeCursor({ m: 'i', i: 1 }) },
        { mode: 'ids', page: 'next' },
      ],
    ];
    for (const [body, fields] of pulls) {
      const { sent, line } = await logged('/sync/attempts/pull', body);
      expect(sent.statusCode, JSON.stringify(body)).toBe(200);
      expect(line).toMatchObject(fields);
      expect(line).not.toHaveProperty('reason');
    }
    // A refused pull has no mode to log.
    const { sent, line } = await logged('/sync/attempts/pull', { mode: 'every' });
    expect(sent.statusCode).toBe(400);
    expect(line).not.toHaveProperty('mode');
  });
});

describe('a since-read of attempts or notes, and when its records became visible', () => {
  const AFTER = Date.parse('2026-12-09T05:00:00Z');
  const note = (questionId: string) => ({
    questionId,
    content: '筆記',
    updatedAt: '2026-12-09T04:00:00.000Z',
  });
  const kinds: Array<[string, (id: string) => Record<string, unknown>]> = [
    ['attempts', (id) => attempt(id)],
    ['notes', note],
  ];
  /** u1's records of `kind`, each synced this long before or after AFTER (ms). */
  const records = (
    kind: string,
    make: (id: string) => Record<string, unknown>,
    synced: Record<string, number>,
  ) =>
    Object.fromEntries(
      Object.entries(synced).map(([id, offset]) => [
        `users/u1/${kind}/${id}`,
        { ...make(id), syncedAt: Timestamp.fromMillis(AFTER + offset) },
      ]),
    );

  /** One pull over `docs`, with the request line and the warnings it logged. */
  async function pulled(
    path: string,
    body: unknown,
    docs: Record<string, Record<string, unknown>>,
    lagMs: Record<string, number> = {},
  ) {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { deps } = fakeCloudDeps({ db: queryingFirestore(docs, { lagMs }) });
      const router = createCloudRouter([createSyncRecordRoutes()], { deps: () => deps });
      const { res, sent } = fakeResponse();
      await router(fakeRequest({ method: 'POST', path, body, headers: AUTH }), res);
      const lines = info.mock.calls.map(([, json]) => JSON.parse(String(json)));
      expect(lines).toHaveLength(1);
      return {
        sent,
        ids: (sent.body as { docs: { id: string }[] }).docs.map(({ id }) => id),
        line: lines[0] as Record<string, unknown>,
        warnings: warn.mock.calls.map((args) => args.join(' ')),
      };
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  }

  it.each(kinds)(
    'reads %s synced up to 30 s before after, and none from earlier',
    async (kind, make) => {
      expect(SINCE_READ_OVERLAP_MS).toBe(30_000);
      const docs = records(kind, make, { old: -40_000, overlap: -20_000, new: 5 });
      const { sent, ids } = await pulled(
        `/sync/${kind}/pull`,
        { mode: 'since', after: AFTER },
        docs,
      );
      expect(sent.statusCode).toBe(200);
      expect(ids).toEqual(['overlap', 'new']);
    },
  );

  it.each(kinds)(
    'logs the largest syncedAt gap of the %s a page returns, in every mode',
    async (kind, make) => {
      const docs = records(kind, make, { old: -40_000, overlap: -20_000, new: 5 });
      const lagMs = {
        [`users/u1/${kind}/old`]: 1_200,
        [`users/u1/${kind}/overlap`]: 250,
        [`users/u1/${kind}/new`]: 3,
      };
      const path = `/sync/${kind}/pull`;
      const since = await pulled(path, { mode: 'since', after: AFTER }, docs, lagMs);
      expect(since.line).toMatchObject({ mode: 'since', syncedAtGapMs: 250 });
      expect(since.warnings).toEqual([]);
      let { line } = await pulled(path, { mode: 'all' }, docs, lagMs);
      expect(line).toMatchObject({ mode: 'all', syncedAtGapMs: 1_200 });
      if (kind === 'attempts') {
        ({ line } = await pulled(
          path,
          { mode: 'ids', ids: ['new', 'gone'] },
          docs,
          lagMs,
        ));
        expect(line).toMatchObject({ mode: 'ids', syncedAtGapMs: 3 });
      }
      // Nothing returned, nothing to measure.
      ({ line } = await pulled(
        path,
        { mode: 'since', after: AFTER + 60_000 },
        docs,
        lagMs,
      ));
      expect(line).not.toHaveProperty('syncedAtGapMs');
    },
  );

  it('warns once, without ids, when a gap reaches the overlap', async () => {
    const docs = records('notes', note, { 'law-114-01': -10_000, 'law-114-02': 0 });
    const lagMs = {
      'users/u1/notes/law-114-01': SINCE_READ_OVERLAP_MS,
      'users/u1/notes/law-114-02': 45_000,
    };
    const { line, warnings } = await pulled(
      '/sync/notes/pull',
      { mode: 'since', after: AFTER },
      docs,
      lagMs,
    );
    expect(line).toMatchObject({ syncedAtGapMs: 45_000 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('notes');
    expect(warnings[0]).toContain('45000');
    expect(warnings[0]).not.toMatch(/law-114|u1/);
    // Just short of it: no warning.
    const short = await pulled(
      '/sync/notes/pull',
      { mode: 'since', after: AFTER },
      docs,
      {
        'users/u1/notes/law-114-01': SINCE_READ_OVERLAP_MS - 1,
      },
    );
    expect(short.line).toMatchObject({ syncedAtGapMs: SINCE_READ_OVERLAP_MS - 1 });
    expect(short.warnings).toEqual([]);
  });
});
