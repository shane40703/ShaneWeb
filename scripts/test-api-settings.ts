/**
 * Run only against the local emulator: npm run test:api-emulator (Java 21+). Checks the
 * /api/cloud/sync 介面偏好 and 未完成作答進度 routes through the real router and Admin SDK: the
 * documents keep exactly the fields the old rules accepted (old tabs still read and write
 * them), progress uploads are a compare-and-set that never overwrites a newer version or a
 * document it cannot read, and every write moves the account's sync marker. Its own project
 * id, so the other test-api-* files, which run at the same time and clear their project
 * before each test, never clear this one.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { deleteApp, getApps } from 'firebase-admin/app';
import { Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse } from '../src/test/cloud-route';
import { DEFAULT_THEME_PALETTES } from '../src/lib/theme';
import { MAX_PROGRESS_BYTES } from '../src/lib/progress-sync';
import {
  forgetCloudAdmin,
  getCloudAdmin,
  type CloudAdmin,
} from '../src/server/cloud/admin.server';
import { CloudError } from '../src/server/cloud/errors.server';
import type { CloudDeps } from '../src/server/cloud/handler.server';
import { documentBytes, sizeUnits } from '../src/server/cloud/metered.server';
import { AccountMeter, IpRateLimiter } from '../src/server/cloud/limits.server';
import { createCloudRouter } from '../src/server/cloud/router.server';
import { syncRoutes } from '../src/server/cloud/sync.server';
import {
  createSyncSettingsRoutes,
  type SyncSettingsRouteOptions,
} from '../src/server/cloud/sync-settings.server';
import {
  firestoreLedgerStore,
  UsageLedger,
} from '../src/server/cloud/usage-ledger.server';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error('Local FIRESTORE_EMULATOR_HOST is required');
}
const projectId = 'demo-shane-api-settings';
/** 04:00 Pacific on 2026-11-28. */
const START = Date.parse('2026-11-28T12:00:00Z');

let admin: CloudAdmin;
let db: Firestore;
let deps: CloudDeps;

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
  const now = () => new Date(START);
  const ledger = new UsageLedger(firestoreLedgerStore(db), {
    defaults: { reads: 1_000_000, writes: 100_000 },
    now,
  });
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
      { now: () => START },
    ),
    now,
  };
});
after(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

interface Sent {
  statusCode: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  headers: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  {
    uid = 'user-1',
    body,
    options,
  }: { uid?: string | null; body?: unknown; options?: SyncSettingsRouteOptions } = {},
): Promise<Sent> {
  const router = createCloudRouter([syncRoutes, createSyncSettingsRoutes(options)], {
    deps: () => deps,
  });
  const { res, sent } = fakeResponse();
  await router(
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

const stored = async (path: string) => (await db.doc(path).get()).data();
const marker = (uid = 'user-1') => stored(`users/${uid}/meta/syncMarker`);
const interfacePath = (uid = 'user-1') => `users/${uid}/settings/interface`;
const progressPath = (id: string, uid = 'user-1') => `users/${uid}/progress/${id}`;

const preferences = {
  mode: 'dark',
  customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
  questionFontSize: 22,
  optionFontSize: 20,
};

const draft = (selected = 2) =>
  JSON.stringify({
    'law-114-01': { selected, elapsedSeconds: 20, startedAt: '2026-11-07' },
  });
const record = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  payload: draft(),
  updatedAt: 1_000,
  writer: 'desktop',
  ...overrides,
});
const upload = (overrides: Record<string, unknown> = {}, id = 'paper-law-114') =>
  call('POST', '/sync/progress', { body: { id, record: record(overrides) } });

test('interface: an account starts without a document, and a PUT stores exactly what the old setDoc stored', async () => {
  let sent = await call('GET', '/sync/interface');
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, { exists: false, data: null, syncedAt: null });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=0');
  assert.equal(sent.headers['cache-control'], 'private, no-store');

  const before = Date.now();
  sent = await call('PUT', '/sync/interface', { body: { preferences } });
  assert.equal(sent.statusCode, 200);
  const updatedAt = new Date(START).toISOString();
  assert.deepEqual(sent.body, { data: { ...preferences, updatedAt }, syncedAt: null });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=0;writes=2');

  const data = await stored(interfacePath());
  assert.deepEqual(Object.keys(data ?? {}).sort(), [
    'customPalettes',
    'mode',
    'optionFontSize',
    'questionFontSize',
    'syncedAt',
    'updatedAt',
  ]);
  assert.ok(data?.syncedAt instanceof Timestamp, 'syncedAt is the server time');
  assert.ok(data.syncedAt.toMillis() >= before - 5_000);
  assert.ok(typeof data.updatedAt === 'string' && data.updatedAt.length <= 40);
  const { syncedAt, ...rest } = data;
  assert.deepEqual(rest, { ...preferences, updatedAt });
  // Moved in the same request, and only the interface kind.
  const moved = await marker();
  assert.deepEqual(Object.keys(moved ?? {}), ['interface']);
  assert.ok(moved?.interface instanceof Timestamp);

  sent = await call('GET', '/sync/interface');
  assert.deepEqual(sent.body, {
    exists: true,
    data: { ...preferences, updatedAt },
    syncedAt: syncedAt.toMillis(),
  });
  sent = await call('GET', '/sync/marker');
  assert.equal(sent.body.marker.interface, moved.interface.seconds * 1000 + moved.interface.nanoseconds / 1e6);
  assert.equal(sent.body.marker.progress, null);
});

test('interface: reads give back what is stored, and a PUT replaces it all or refuses it', async () => {
  // Written by an old tab: any strings passed the old rules, and a field this version lacks.
  const legacy = {
    mode: 'light',
    customPalettes: { light: { ...DEFAULT_THEME_PALETTES.light, text: '#eadfc9' } },
    questionFontSize: 18,
    optionFontSize: 18,
    updatedAt: 'yesterday',
    syncedAt: Timestamp.fromMillis(START - 86_400_000),
  };
  await db.doc(interfacePath()).set(legacy);
  await db.doc(interfacePath('user-2')).set({ ...legacy, mode: 'dark' });
  let sent = await call('GET', '/sync/interface');
  const { syncedAt, ...shown } = legacy;
  assert.deepEqual(sent.body, {
    exists: true,
    data: shown,
    syncedAt: syncedAt.toMillis(),
  });

  const unreadable = {
    ...DEFAULT_THEME_PALETTES.dark,
    text: DEFAULT_THEME_PALETTES.dark.background,
  };
  for (const body of [
    { preferences: { ...preferences, questionFontSize: 15 } },
    { preferences: { ...preferences, mode: 'sepia' } },
    { preferences: { ...preferences, customPalettes: { dark: unreadable } } },
    {
      preferences: {
        ...preferences,
        customPalettes: { sepia: DEFAULT_THEME_PALETTES.dark },
      },
    },
    { preferences: { ...preferences, syncedAt: 'now' } },
    { preferences: null },
    {},
  ]) {
    sent = await call('PUT', '/sync/interface', { body });
    assert.equal(sent.statusCode, 400, JSON.stringify(body));
    assert.equal(sent.body.error.code, 'invalid-argument');
  }
  assert.deepEqual(
    await stored(interfacePath()),
    legacy,
    'a refused PUT changes nothing',
  );
  assert.equal(await marker(), undefined, 'nor moves the marker');

  sent = await call('PUT', '/sync/interface', {
    body: { preferences: { ...preferences, customPalettes: {} } },
  });
  assert.equal(sent.statusCode, 200);
  const replaced = await stored(interfacePath());
  assert.deepEqual(replaced?.customPalettes, {}, 'the old palette went with the rest');
  assert.equal(replaced?.updatedAt, new Date(START).toISOString());
  assert.deepEqual(
    await stored(interfacePath('user-2')),
    { ...legacy, mode: 'dark' },
    "another account's document is out of reach",
  );
  assert.equal(await marker('user-2'), undefined);
});

test('progress: an empty account, then every record in document order across pages', async () => {
  let sent = await call('GET', '/sync/progress');
  assert.equal(sent.statusCode, 200);
  assert.ok(Number.isSafeInteger(sent.body.readTime));
  assert.deepEqual(sent.body, {
    records: [],
    nextCursor: null,
    readTime: sent.body.readTime,
  });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=0');

  const ids = [
    'paper-construction-113',
    'paper-env-112',
    'paper-env-113',
    'paper-law-113',
    'paper-law-114',
    'paper-structure-114',
    'practice',
  ];
  const syncedAt = Timestamp.fromMillis(START - 60_000);
  await Promise.all([
    ...ids.map((id, index) =>
      db.doc(progressPath(id)).set({
        ...record({ updatedAt: index, payload: index % 2 ? null : draft(index) }),
        syncedAt,
      }),
    ),
    db
      .doc(progressPath('practice', 'user-2'))
      .set({ ...record({ payload: null }), syncedAt }),
  ]);

  const read = async (options: SyncSettingsRouteOptions) => {
    const pages: Sent[] = [];
    let cursor: string | null = null;
    do {
      const page: Sent = await call(
        'GET',
        cursor ? `/sync/progress/after/${cursor}` : '/sync/progress',
        { options },
      );
      assert.equal(page.statusCode, 200);
      pages.push(page);
      cursor = page.body.nextCursor;
    } while (cursor);
    return pages;
  };

  // Five a page, about what an answer carries of the largest records.
  let pages = await read({});
  assert.deepEqual(
    pages.map((page) => page.body.records.length),
    [5, 2],
  );
  assert.deepEqual(
    pages.flatMap((page) => page.body.records.map(({ id }: { id: string }) => id)),
    ids,
  );
  assert.deepEqual(pages[0].body.records[0], {
    id: 'paper-construction-113',
    data: record({ updatedAt: 0, payload: draft(0) }),
    syncedAt: syncedAt.toMillis(),
  });
  assert.equal(pages[0].headers['x-cloud-cost'], 'reads=5;writes=0');

  // Full pages of three name where to go on; nothing is lost or repeated.
  pages = await read({ progressPageSize: 3 });
  assert.deepEqual(
    pages.map((page) => page.body.records.length),
    [3, 3, 1],
  );
  assert.deepEqual(
    pages.flatMap((page) => page.body.records.map(({ id }: { id: string }) => id)),
    ids,
  );
  // Past the answer budget, a page stops early and the next starts right after it.
  pages = await read({ answerBudgetBytes: 1 });
  assert.equal(pages.length, ids.length);
  assert.deepEqual(
    pages.flatMap((page) => page.body.records.map(({ id }: { id: string }) => id)),
    ids,
  );

  sent = await call('GET', '/sync/progress', { uid: 'user-2' });
  assert.deepEqual(
    sent.body.records.map(({ id }: { id: string }) => id),
    ['practice'],
  );
  sent = await call('GET', '/sync/progress/after/bm90LWEtY3Vyc29y');
  assert.equal(sent.statusCode, 400);
  assert.equal(sent.body.error.reason, 'invalid-cursor');
});

test('progress: delta pages include timestamp ties and tombstones, skipping older drafts', async () => {
  const syncedAt = Timestamp.fromMillis(START);
  const ids = ['paper-env-112', 'paper-env-113', 'practice'];
  await Promise.all([
    ...ids.map((id) =>
      db.doc(progressPath(id)).set({ ...record({ payload: null }), syncedAt }),
    ),
    db
      .doc(progressPath('paper-law-114'))
      .set({ ...record(), syncedAt: Timestamp.fromMillis(START - 1) }),
    db.doc(progressPath('paper-law-113', 'user-2')).set({ ...record(), syncedAt }),
  ]);
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Sent = await call('POST', '/sync/progress/changes', {
      body: { after: START, cursor },
      options: { progressPageSize: 2 },
    });
    assert.equal(page.statusCode, 200);
    assert.equal(
      page.headers['x-cloud-cost'],
      `reads=${page.body.records.length + 1};writes=0`,
    );
    for (const doc of page.body.records) {
      assert.equal(doc.data.payload, null);
      seen.push(doc.id);
    }
    cursor = page.body.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, ids);
});

test('progress: a POST is a compare-and-set on (updatedAt, then writer) that only moves forward', async () => {
  let sent = await upload();
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, { record: record(), written: true });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=2');
  let data = await stored(progressPath('paper-law-114'));
  assert.deepEqual(Object.keys(data ?? {}).sort(), [
    'payload',
    'syncedAt',
    'updatedAt',
    'version',
    'writer',
  ]);
  assert.ok(data?.syncedAt instanceof Timestamp, 'syncedAt is the server time');
  const firstMark = (await marker())?.progress as Timestamp;
  assert.ok(firstMark instanceof Timestamp, 'the marker moved in the same commit');
  assert.deepEqual(Object.keys((await marker()) ?? {}), ['progress']);

  // Older, equal, or the same time from a writer that sorts first: the server keeps its own.
  for (const overrides of [
    { updatedAt: 999, payload: draft(3) },
    { payload: draft(3) },
    { writer: 'a-phone', payload: draft(3) },
  ]) {
    sent = await upload(overrides);
    assert.equal(sent.statusCode, 200);
    assert.deepEqual(
      sent.body,
      { record: record(), written: false },
      JSON.stringify(overrides),
    );
    assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=0');
  }
  assert.deepEqual((await stored(progressPath('paper-law-114')))?.payload, draft());
  assert.ok(
    ((await marker())?.progress as Timestamp).isEqual(firstMark),
    'nothing written, nothing marked',
  );

  // The same time from a writer that sorts after: deterministic on every device.
  sent = await upload({ writer: 'phone', payload: draft(3) });
  assert.deepEqual(sent.body, {
    record: record({ writer: 'phone', payload: draft(3) }),
    written: true,
  });
  // A newer tombstone wins, and a stale device cannot bring the draft back.
  sent = await upload({ updatedAt: 2_000, payload: null });
  assert.equal(sent.body.written, true);
  sent = await upload({ updatedAt: 1_500, writer: 'zz-stale' });
  assert.deepEqual(sent.body, {
    record: record({ updatedAt: 2_000, payload: null }),
    written: false,
  });
  data = await stored(progressPath('paper-law-114'));
  assert.equal(data?.payload, null);
  assert.equal(data?.updatedAt, 2_000);

  // Each record and account is its own.
  sent = await upload({ updatedAt: 1 }, 'paper-env-113');
  assert.equal(sent.body.written, true);
  sent = await call('POST', '/sync/progress', {
    uid: 'user-2',
    body: { id: 'paper-law-114', record: record({ updatedAt: 1 }) },
  });
  assert.equal(sent.body.written, true);
  assert.equal((await stored(progressPath('paper-law-114')))?.updatedAt, 2_000);
  assert.equal((await stored(progressPath('paper-law-114', 'user-2')))?.updatedAt, 1);
});

test('progress: an upload built on a version the server no longer holds keeps that version, whatever the clocks', async () => {
  const send = (body: Record<string, unknown>) =>
    call('POST', '/sync/progress', { body: { id: 'paper-law-114', ...body } });
  // The phone's draft, stored after the desktop last took its own 1 000.
  const phone = record({ updatedAt: 2_000, writer: 'phone', payload: draft(3) });
  let sent = await send({ record: phone });
  assert.equal(sent.body.written, true);
  const mark = (await marker())?.progress as Timestamp;

  // A clock far ahead, built on an older version or on none: the phone's stays, nothing marked.
  for (const base of [{ updatedAt: 1_000, writer: 'desktop' }, null]) {
    sent = await send({ record: record({ updatedAt: 9_000 }), base });
    assert.equal(sent.statusCode, 200, JSON.stringify(sent.body));
    assert.deepEqual(sent.body, { record: phone, written: false }, JSON.stringify(base));
    assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=0');
  }
  assert.deepEqual(
    { ...(await stored(progressPath('paper-law-114'))), syncedAt: null },
    { ...phone, syncedAt: null },
  );
  assert.ok(
    ((await marker())?.progress as Timestamp).isEqual(mark),
    'nothing written, nothing marked',
  );

  // Built on the phone's version (a re-sent or merged copy goes up this way): the newer one goes in.
  sent = await send({
    record: record({ updatedAt: 9_000 }),
    base: { updatedAt: 2_000, writer: 'phone' },
  });
  assert.deepEqual(sent.body, { record: record({ updatedAt: 9_000 }), written: true });
  // The same writer, naming a base older than its own stored version (its answer was lost).
  sent = await send({
    record: record({ updatedAt: 9_500, payload: draft(4) }),
    base: { updatedAt: 1_000, writer: 'desktop' },
  });
  assert.equal(sent.body.written, true);
  // A tab that sends no base: the versions alone decide, as before.
  sent = await send({ record: record({ updatedAt: 9_900, writer: 'phone', payload: draft(1) }) });
  assert.equal(sent.body.written, true);
  assert.equal((await stored(progressPath('paper-law-114')))?.updatedAt, 9_900);

  // A base that is neither null nor exactly { updatedAt, writer }: refused before Firestore.
  for (const base of ['phone', [], { updatedAt: 1 }, { updatedAt: -1, writer: 'w' }, { updatedAt: 1, writer: 'w', payload: null }]) {
    sent = await send({ record: record({ updatedAt: 20_000 }), base });
    assert.equal(sent.statusCode, 400, JSON.stringify(base));
    assert.equal(sent.body.error.reason, 'invalid-progress');
    assert.equal(sent.headers['x-cloud-cost'], 'reads=0;writes=0');
  }
  assert.equal((await stored(progressPath('paper-law-114')))?.updatedAt, 9_900);
});

test('progress: rewriting a large record costs one write for what it adds, not its whole size', async () => {
  // About 80 KB: twenty units the first time it is stored.
  const big = (selected: number) =>
    JSON.stringify(
      Object.fromEntries(
        Array.from({ length: 80 }, (_, index) => [
          `law-114-${String(index + 1).padStart(2, '0')}`,
          { selected, elapsedSeconds: 20, startedAt: 'x'.repeat(1_000) },
        ]),
      ),
    );
  const units = sizeUnits(
    documentBytes(progressPath('paper-law-113'), {
      ...record({ payload: big(1) }),
      syncedAt: Timestamp.now(),
    }),
  );
  assert.ok(units >= 20, `${units} units`);
  let sent = await upload({ payload: big(1) }, 'paper-law-113');
  assert.equal(sent.body.written, true);
  // The record and the marker.
  assert.equal(sent.headers['x-cloud-cost'], `reads=1;writes=${units + 1}`);
  // The same size again, as every upload of a draft in progress: one write and the marker.
  sent = await upload({ payload: big(2), updatedAt: 2_000 }, 'paper-law-113');
  assert.equal(sent.body.written, true);
  assert.equal(sent.headers['x-cloud-cost'], `reads=${units};writes=2`);
  assert.equal((await stored(progressPath('paper-law-113')))?.payload, big(2));
});

test('progress: a stored document this version cannot read is refused, never overwritten', async () => {
  const broken = { version: 1, payload: 'garbage', updatedAt: 5, writer: 'old-tab' };
  await db.doc(progressPath('practice')).set(broken);
  await db.doc(progressPath('paper-law-114')).set({ ...record(), updatedAt: 'soon' });
  for (const id of ['practice', 'paper-law-114']) {
    const sent = await call('POST', '/sync/progress', {
      body: { id, record: record({ updatedAt: 10_000, payload: null }) },
    });
    assert.equal(sent.statusCode, 409, id);
    assert.equal(sent.body.error.code, 'failed-precondition');
    assert.equal(sent.body.error.reason, 'invalid-stored-progress');
  }
  assert.deepEqual(await stored(progressPath('practice')), broken);
  assert.equal(await marker(), undefined);
  // Still listed as stored: the browser decides.
  const sent = await call('GET', '/sync/progress');
  assert.deepEqual(
    sent.body.records.map(({ id, data }: { id: string; data: DocumentData }) => [
      id,
      data.payload,
    ]),
    [
      ['paper-law-114', draft()],
      ['practice', 'garbage'],
    ],
  );
});

test('progress: ids, shapes and payload sizes the rules and the browser refused', async () => {
  const shell = (startedAt: string) =>
    JSON.stringify({ 'law-114-01': { elapsedSeconds: 1, startedAt } });
  const room = MAX_PROGRESS_BYTES - shell('').length;
  let sent = await upload({ payload: shell('x'.repeat(room)) });
  assert.equal(sent.statusCode, 200);
  assert.equal(sent.body.written, true);
  assert.equal(
    Buffer.byteLength((await stored(progressPath('paper-law-114')))?.payload),
    MAX_PROGRESS_BYTES,
  );
  assert.equal(
    Buffer.byteLength(JSON.stringify(sent.body)) < 2 * MAX_PROGRESS_BYTES,
    true,
    'the answer carries the record once',
  );

  for (const [body, reason] of [
    [
      {
        id: 'paper-law-114',
        record: record({ updatedAt: 9_000, payload: shell('x'.repeat(room + 1)) }),
      },
      'progress-too-large',
    ],
    [
      {
        id: 'paper-law-114',
        record: record({
          updatedAt: 9_000,
          payload: shell('漢'.repeat(Math.ceil(room / 3) + 1)),
        }),
      },
      'progress-too-large',
    ],
    [{ id: 'paper-law-1145', record: record() }, 'invalid-progress-id'],
    [{ id: '../../settings/interface', record: record() }, 'invalid-progress-id'],
    [{ id: 'paper-law-113', record: { ...record(), syncedAt: 1 } }, 'invalid-progress'],
    [{ id: 'paper-law-113', record: record({ version: 2 }) }, 'invalid-progress'],
    [{ id: 'paper-law-113', record: record({ updatedAt: -1 }) }, 'invalid-progress'],
    [{ id: 'paper-law-113', record: record({ writer: '' }) }, 'invalid-progress'],
    [
      { id: 'paper-law-113', record: record({ writer: 'w'.repeat(81) }) },
      'invalid-progress',
    ],
    [{ id: 'practice', record: record() }, 'invalid-progress'],
    [{ id: 'paper-law-113' }, 'invalid-progress'],
  ] as const) {
    sent = await call('POST', '/sync/progress', { body });
    assert.equal(sent.statusCode, 400, JSON.stringify(body).slice(0, 120));
    assert.equal(sent.body.error.reason, reason);
  }
  sent = await call('POST', '/sync/progress', {
    body: { id: 'paper-law-113', record: record(), padding: 'x'.repeat(2 * 1024 * 1024) },
  });
  assert.equal(sent.statusCode, 413);
  assert.deepEqual(
    (await db.collection('users/user-1/progress').listDocuments()).map(({ id }) => id),
    ['paper-law-114'],
    'nothing refused was stored',
  );
});

test('progress: uploads of one record at once keep the newest, each answered with what the server keeps', async () => {
  const results = await Promise.all(
    [1, 2, 3].map((updatedAt) => upload({ updatedAt, writer: `tab-${updatedAt}` })),
  );
  for (const [index, sent] of results.entries()) {
    assert.equal(sent.statusCode, 200, JSON.stringify(sent.body));
    assert.ok(
      sent.body.record.updatedAt >= index + 1,
      'never an older version than its own',
    );
  }
  assert.equal((await stored(progressPath('paper-law-114')))?.updatedAt, 3);
  assert.ok(results.some((sent) => sent.body.written));
});

test('every route needs a signed-in account; other methods are refused', async () => {
  for (const [method, path] of [
    ['GET', '/sync/interface'],
    ['PUT', '/sync/interface'],
    ['GET', '/sync/progress'],
    ['POST', '/sync/progress'],
    ['GET', '/sync/progress/after/x'],
    ['POST', '/sync/progress/changes'],
  ]) {
    const sent = await call(method, path, { uid: null, body: {} });
    assert.equal(sent.statusCode, 401, `${method} ${path}`);
  }
  let sent = await call('DELETE', '/sync/interface');
  assert.equal(sent.statusCode, 405);
  assert.equal(sent.headers.allow, 'GET, PUT');
  sent = await call('PUT', '/sync/progress', { body: { id: 'practice' } });
  assert.equal(sent.statusCode, 405);
  assert.equal(sent.headers.allow, 'GET, POST');
  assert.deepEqual(
    (await db.listCollections()).map(({ id }) => id),
    [],
    'nothing was written, not even the ledger',
  );
});
