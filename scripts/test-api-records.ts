/**
 * Run only against the local emulator: npm run test:api-emulator (Java 21+). Checks the
 * /api/cloud/sync record routes (作答紀錄, 筆記, 難題標記, the deletion log) through the real
 * router and Admin SDK: what the incremental sync relied on from the client SDK while the
 * browser used it (the old scripts/test-cloud-sync-incremental.ts, removed with the deny-all
 * rules), now on the server, plus paging, cursors, costs and the version checks the server
 * makes. Its own project id, so the other test-api-* files, which run at the same time and
 * clear their project before each test, never clear this one.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { deleteApp, getApps } from 'firebase-admin/app';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse } from '../src/test/cloud-route';
import { deleteDocuments, findOversizedDocuments } from './find-oversized-documents';
import {
  forgetCloudAdmin,
  getCloudAdmin,
  type CloudAdmin,
} from '../src/server/cloud/admin.server';
import { CloudError } from '../src/server/cloud/errors.server';
import type { CloudDeps } from '../src/server/cloud/handler.server';
import { AccountMeter, IpRateLimiter } from '../src/server/cloud/limits.server';
import { createCloudRouter } from '../src/server/cloud/router.server';
import {
  createSyncRecordRoutes,
  SINCE_READ_OVERLAP_MS,
  type SyncRecordRouteOptions,
} from '../src/server/cloud/sync-records.server';
import { syncRoutes } from '../src/server/cloud/sync.server';
import {
  firestoreLedgerStore,
  UsageLedger,
  type LedgerStore,
} from '../src/server/cloud/usage-ledger.server';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error('Local FIRESTORE_EMULATOR_HOST is required');
}
const projectId = 'demo-shane-api-records';
/** 04:00 Pacific on 2026-11-28. */
const now = () => new Date('2026-11-28T12:00:00Z');

let admin: CloudAdmin;
let db: Firestore;
let deps: CloudDeps;
let ledger: UsageLedger;

function depsWith(
  store: LedgerStore | null = null,
  defaults = { reads: 1_000_000, writes: 100_000 },
) {
  ledger = new UsageLedger(store ?? firestoreLedgerStore(db), { defaults, now });
  return {
    admin: () => ({
      ...admin,
      // A stand-in for Firebase Auth: 'token-<uid>' is that user's verified token.
      async verifyIdToken(token: string) {
        const uid = /^token-(.+)$/.exec(token)?.[1];
        if (!uid) throw new CloudError('unauthenticated', 'Invalid token');
        return { uid };
      },
    }),
    ledger: () => ledger,
    accounts: new AccountMeter({ reads: 1_000_000, writes: 100_000 }, { now }),
    ips: new IpRateLimiter(
      { anonymous: 100_000, authenticated: 100_000 },
      { now: () => 0 },
    ),
    now,
  } satisfies CloudDeps;
}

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
  deps = depsWith();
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
    uid = 'u1',
    body,
    options,
  }: { uid?: string | null; body?: unknown; options?: SyncRecordRouteOptions } = {},
): Promise<Sent> {
  const router = createCloudRouter([syncRoutes, createSyncRecordRoutes(options)], {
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cost = (sent: Sent) => sent.headers['x-cloud-cost'];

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

const note = (updatedAt: string, content = `筆記 ${updatedAt}`) => ({
  questionId: 'law-114-01',
  content,
  updatedAt,
});

async function push(ids: string[], uid = 'u1') {
  const sent = await call('POST', '/sync/attempts/push', {
    uid,
    body: { attempts: ids.map((id) => attempt(id)) },
  });
  assert.equal(sent.statusCode, 200, JSON.stringify(sent.body));
  return sent;
}

const stored = async (path: string) => (await db.doc(path).get()).data();

async function syncedAt(path: string) {
  const value = (await stored(path))?.syncedAt;
  assert.ok(value instanceof Timestamp, `${path} has a server syncedAt`);
  return value;
}

/** Every page of a read, by its cursors. */
async function pullAll(
  kind: 'attempts' | 'notes',
  request: Record<string, unknown>,
  options?: SyncRecordRouteOptions,
) {
  const docs: { id: string; data: Record<string, unknown>; syncedAt: number | null }[] =
    [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const sent = await call('POST', `/sync/${kind}/pull`, {
      body: cursor === null ? request : { ...request, cursor },
      options,
    });
    assert.equal(sent.statusCode, 200, JSON.stringify(sent.body));
    docs.push(...sent.body.docs);
    cursor = sent.body.nextCursor;
    pages += 1;
    assert.ok(pages < 100, 'the read ends');
  } while (cursor !== null);
  return { docs, pages };
}

const ids = (docs: { id: string }[]) => docs.map((doc) => doc.id);

async function marker(uid = 'u1') {
  const sent = await call('GET', '/sync/marker', { uid });
  assert.equal(sent.statusCode, 200);
  return sent.body.marker as Record<string, number | null>;
}

const logIds = async (uid = 'u1') =>
  (await stored(`users/${uid}/deletions/attempts`))?.attemptIds;

test('a since-read from the rounded-down syncedAt returns that record and later ones only', async () => {
  for (const id of ['before', 'boundary', 'later']) {
    await push([id]);
    await wait(20);
  }
  const boundary = await syncedAt('users/u1/attempts/boundary');
  const floor = Math.floor(boundary.toMillis());
  const earlier = (await syncedAt('users/u1/attempts/before')).toMillis();
  assert.ok(earlier < floor, 'the earlier record is before the bound');
  assert.ok(Timestamp.fromMillis(floor) <= boundary, 'rounding down keeps the record in');
  console.log(
    `boundary syncedAt ${boundary.seconds}s ${boundary.nanoseconds}ns, bound ${floor} ms`,
  );
  const sent = await call('POST', '/sync/attempts/pull', {
    // A since-read starts SINCE_READ_OVERLAP_MS before after: this one starts at the bound.
    body: { mode: 'since', after: floor + SINCE_READ_OVERLAP_MS },
  });
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(ids(sent.body.docs), ['boundary', 'later']);
  assert.equal(sent.body.nextCursor, null);
  // Records cross as stored, syncedAt apart and in whole ms.
  assert.deepEqual(sent.body.docs[0], {
    id: 'boundary',
    data: attempt('boundary'),
    syncedAt: floor,
  });
  assert.equal(cost(sent), 'reads=3;writes=0'); // Two documents and one index batch.
  assert.equal(sent.headers['cache-control'], 'private, no-store');
});

/** What `run`'s requests logged: their request lines' fields, and any warnings. */
async function logged<T>(run: () => Promise<T>) {
  const { info, warn } = console;
  const lines: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  console.info = (...args: unknown[]) => {
    if (args[0] === '[cloud] request') lines.push(JSON.parse(String(args[1])));
    else info(...args);
  };
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(' '));
  };
  try {
    return { result: await run(), lines, warnings };
  } finally {
    console.info = info;
    console.warn = warn;
  }
}

test('a since-read of attempts or notes reads 30 s back, and logs how long after its syncedAt each record became visible', async () => {
  const after = Date.parse('2026-11-28T12:00:00Z');
  const at = (offset: number) => Timestamp.fromMillis(after + offset);
  // Stored with old syncedAt values: as if each commit became visible long after its time.
  await Promise.all([
    db
      .doc('users/u1/attempts/h1-old')
      .set({ ...attempt('h1-old'), syncedAt: at(-40_000) }),
    db
      .doc('users/u1/attempts/h1-recent')
      .set({ ...attempt('h1-recent'), syncedAt: at(-20_000) }),
    db
      .doc('users/u1/notes/law-114-01')
      .set({ ...note('2026-11-12T10:00:00.000Z'), syncedAt: at(-40_000) }),
    db.doc('users/u1/notes/law-114-02').set({
      ...note('2026-11-12T10:00:00.000Z'),
      questionId: 'law-114-02',
      syncedAt: at(-20_000),
    }),
  ]);
  const since = (kind: 'attempts' | 'notes') =>
    logged(() => call('POST', `/sync/${kind}/pull`, { body: { mode: 'since', after } }));
  let { result, lines, warnings } = await since('attempts');
  assert.deepEqual(ids(result.body.docs), ['h1-recent']);
  // Visible now, days after that syncedAt: logged, and warned about without ids.
  assert.ok(
    Number(lines[0].syncedAtGapMs) > SINCE_READ_OVERLAP_MS,
    JSON.stringify(lines[0]),
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^\[cloud\] attempts: /);
  assert.doesNotMatch(warnings[0], /h1-|u1/);
  ({ result, warnings } = await since('notes'));
  assert.deepEqual(ids(result.body.docs), ['law-114-02']);
  assert.doesNotMatch(warnings[0], /law-114|u1/);

  // Written through the route, syncedAt is the commit's own time.
  await push(['h1-pushed']);
  ({ lines, warnings } = await logged(() =>
    call('POST', '/sync/attempts/pull', { body: { mode: 'ids', ids: ['h1-pushed'] } }),
  ));
  const gap = Number(lines[0].syncedAtGapMs);
  console.log(`a pushed attempt became visible ${gap} ms after its syncedAt`);
  assert.ok(gap >= 0 && gap < SINCE_READ_OVERLAP_MS, String(gap));
  assert.deepEqual(warnings, []);
});

test('the owner counts its attempts, for a read per thousand; another account counts only its own', async () => {
  await push(['c1', 'c2', 'c3']);
  const count = await call('POST', '/sync/attempts/count', { body: {} });
  assert.deepEqual(count.body, { count: 3 });
  assert.equal(cost(count), 'reads=1;writes=0');
  const other = await call('POST', '/sync/attempts/count', { uid: 'u2', body: {} });
  assert.deepEqual(other.body, { count: 0 });
  const otherRead = await call('POST', '/sync/attempts/pull', {
    uid: 'u2',
    body: { mode: 'since', after: 0 },
  });
  assert.deepEqual(otherRead.body.docs, []);
  // At its bound a count is unknown: the browser then removes nothing that load.
  const bounded = await call('POST', '/sync/attempts/count', {
    body: {},
    options: { countUpTo: 3 },
  });
  assert.deepEqual(bounded.body, { count: null });
  assert.equal(cost(bounded), 'reads=1;writes=0');
});

test('the owner reads chosen attempts by id, 30 to a request; another account reads none of them', async () => {
  await push(['before', 'later']);
  const found = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'ids', ids: ['before', 'later', 'never-written'] },
  });
  assert.deepEqual(ids(found.body.docs), ['before', 'later']);
  // A read for each id asked, found or not.
  assert.equal(cost(found), 'reads=3;writes=0');
  const thirty = Array.from({ length: 30 }, (_, index) => `missing-${index}`);
  const none = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'ids', ids: thirty },
  });
  assert.deepEqual(none.body.docs, []);
  const tooMany = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'ids', ids: [...thirty, 'one-more'] },
  });
  assert.equal(tooMany.statusCode, 400);
  assert.equal(tooMany.body.error.code, 'invalid-argument');
  assert.equal(cost(tooMany), 'reads=0;writes=0');
  const other = await call('POST', '/sync/attempts/pull', {
    uid: 'u2',
    body: { mode: 'ids', ids: ['before'] },
  });
  assert.deepEqual(other.body.docs, []);
});

test('a deletion leaves the since-read, is listed in the log, and moves the marker', async () => {
  await push(['to-delete']);
  const floor = Math.floor((await syncedAt('users/u1/attempts/to-delete')).toMillis());
  const before = await marker();
  await wait(5);
  const deleted = await call('POST', '/sync/attempts/delete', {
    body: { ids: ['to-delete'] },
  });
  assert.deepEqual(deleted.body, { deleted: ['to-delete'] });
  // The log, the record and the marker in one transaction.
  assert.equal(cost(deleted), 'reads=1;writes=3');
  const since = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'since', after: floor },
  });
  assert.deepEqual(since.body.docs, []);
  const log = await call('GET', '/sync/deletions');
  assert.deepEqual(log.body.attemptIds, ['to-delete']);
  assert.equal(typeof log.body.syncedAt, 'number');
  const afterwards = await marker();
  assert.ok(
    afterwards.deletions !== null && afterwards.deletions > (before.deletions ?? 0),
  );
  assert.ok(afterwards.attempts !== null && afterwards.attempts > (before.attempts ?? 0));
  assert.equal(afterwards.notes, null);
});

test('a note written again comes back once in a read from the earlier watermark', async () => {
  const first = await call('POST', '/sync/notes/push', {
    body: { notes: [note('2026-11-12T10:00:00.000Z')] },
  });
  assert.deepEqual(first.body.results, [{ questionId: 'law-114-01', status: 'written' }]);
  const floor = Math.floor((await syncedAt('users/u1/notes/law-114-01')).toMillis());
  await wait(5);
  await call('POST', '/sync/notes/push', {
    body: { notes: [note('2026-11-12T10:30:00.000Z')] },
  });
  const later = Math.floor((await syncedAt('users/u1/notes/law-114-01')).toMillis());
  assert.ok(later > floor, 'a new version gets a later syncedAt');
  const since = await call('POST', '/sync/notes/pull', {
    body: { mode: 'since', after: floor },
  });
  assert.deepEqual(since.body.docs, [
    {
      id: 'law-114-01',
      data: note('2026-11-12T10:30:00.000Z'),
      syncedAt: later,
    },
  ]);
});

test('deletes attempts and logs them in one transaction; another device adds to the same log', async () => {
  await push(['log-a', 'log-b', 'log-c']);
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-a'] } });
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-b', 'log-c'] } });
  assert.deepEqual(await logIds(), ['log-a', 'log-b', 'log-c']);
  const log = await stored('users/u1/deletions/attempts');
  assert.deepEqual(Object.keys(log ?? {}).sort(), ['attemptIds', 'syncedAt']);
  assert.ok(log?.syncedAt instanceof Timestamp, 'the log has a server syncedAt');
  const left = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'ids', ids: ['log-a', 'log-b', 'log-c'] },
  });
  assert.deepEqual(left.body.docs, [], 'the attempts are gone');
  // Logged again, one moves to the end, once.
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-a'] } });
  assert.deepEqual(await logIds(), ['log-b', 'log-c', 'log-a']);
});

test('deletions sent at the same moment by several devices all reach the log', async () => {
  await push(['p1', 'p2', 'p3', 'p4']);
  const sent = await Promise.all(
    ['p1', 'p2', 'p3', 'p4'].map((id) =>
      call('POST', '/sync/attempts/delete', { body: { ids: [id] } }),
    ),
  );
  assert.deepEqual(
    sent.map((item) => item.statusCode),
    [200, 200, 200, 200],
    JSON.stringify(sent.map((item) => item.body)),
  );
  assert.deepEqual([...((await logIds()) as string[])].sort(), ['p1', 'p2', 'p3', 'p4']);
});

test("another device's page hears each deletion through the marker and the log", async () => {
  await push(['log-d']);
  const seen = await marker();
  await wait(5);
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-d'] } });
  const moved = await marker();
  assert.notEqual(moved.deletions, seen.deletions);
  const log = await call('GET', '/sync/deletions');
  assert.deepEqual(log.body, {
    exists: true,
    attemptIds: ['log-d'],
    syncedAt: Math.floor((await syncedAt('users/u1/deletions/attempts')).toMillis()),
  });
  assert.equal(cost(log), 'reads=1;writes=0');
});

test('another account may neither read nor write the log', async () => {
  await push(['log-x']);
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-x'] } });
  const other = await call('GET', '/sync/deletions', { uid: 'u2' });
  assert.deepEqual(other.body, { exists: false, attemptIds: [], syncedAt: null });
  // The same id from another account deletes and logs that account's record only.
  await push(['log-y']);
  const otherDelete = await call('POST', '/sync/attempts/delete', {
    uid: 'u2',
    body: { ids: ['log-y'] },
  });
  assert.equal(otherDelete.statusCode, 200);
  assert.deepEqual(await logIds(), ['log-x']);
  assert.deepEqual(await logIds('u2'), ['log-y']);
  assert.ok(await stored('users/u1/attempts/log-y'), "u1's record is still there");
  const signedOut = await call('GET', '/sync/deletions', { uid: null });
  assert.equal(signedOut.statusCode, 401);
});

test('the log holds only its ids and time, at most 1000, oldest first, and is never removed', async () => {
  const thousand = Array.from({ length: 1000 }, (_, index) => `id-${index}`);
  await db.doc('users/u1/deletions/attempts').set({
    attemptIds: thousand,
    syncedAt: FieldValue.serverTimestamp(),
  });
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-z'] } });
  const full = (await logIds()) as string[];
  assert.equal(full.length, 1000);
  assert.equal(full[0], 'id-1');
  assert.equal(full.at(-1), 'log-z');
  for (const body of [
    { ids: [] },
    { ids: Array.from({ length: 101 }, (_, index) => `x-${index}`) },
    { ids: [42] },
    { ids: ['a/b'] },
    { ids: 'log-z' },
  ]) {
    const refused = await call('POST', '/sync/attempts/delete', { body });
    assert.equal(refused.statusCode, 400, JSON.stringify(body));
    assert.equal(cost(refused), 'reads=0;writes=0');
  }
  assert.ok(await stored('users/u1/deletions/attempts'), 'the log is still there');
  // A log this version cannot read is replaced by a readable one, not added to.
  await db
    .doc('users/u1/deletions/attempts')
    .set({ attemptIds: 'broken', note: 'extra' });
  await call('POST', '/sync/attempts/delete', { body: { ids: ['log-q'] } });
  const repaired = await stored('users/u1/deletions/attempts');
  assert.deepEqual(repaired?.attemptIds, ['log-q']);
  assert.deepEqual(Object.keys(repaired ?? {}).sort(), ['attemptIds', 'syncedAt']);
});

test('a deletion the day budget cannot cover fails to wait, and deletes nothing', async () => {
  await push(['keep']);
  // Fails closed: a ledger Firestore cannot reach answers that the cloud is unavailable.
  deps = depsWith({
    async lease() {
      throw new Error('ledger unreachable');
    },
  });
  const unreachable = await call('POST', '/sync/attempts/delete', {
    body: { ids: ['keep'] },
  });
  assert.equal(unreachable.statusCode, 503);
  assert.deepEqual(
    { code: unreachable.body.error.code, reason: unreachable.body.error.reason },
    { code: 'unavailable', reason: 'ledger' },
  );
  // A spent budget says when it comes back, which the browser waits for.
  deps = depsWith(null, { reads: 0, writes: 0 });
  const spent = await call('POST', '/sync/attempts/delete', { body: { ids: ['keep'] } });
  assert.equal(spent.statusCode, 503);
  assert.equal(spent.body.error.code, 'resource-exhausted');
  assert.equal(spent.body.error.reason, 'daily-budget');
  assert.equal(typeof spent.body.error.retryAt, 'number');
  assert.ok(await stored('users/u1/attempts/keep'), 'nothing was deleted');
  assert.equal(await logIds(), undefined);
});

test('a deletion that cannot reach Firestore fails as unavailable, and deletes nothing', async () => {
  // The browser keeps a deletion pending on 'unavailable', as it did on the client SDK's.
  await push(['offline']);
  // What the Admin SDK reports for a Firestore it cannot reach (measured against a closed
  // port, after about 45 s of its own retries): injected, so the test takes no 45 s.
  const unreachable = Object.assign(
    new Error(
      '14 UNAVAILABLE: No connection established. Last error: Error: connect ECONNREFUSED 127.0.0.1:1.',
    ),
    { code: 14 },
  );
  const offline = new Proxy(db, {
    get(target, key) {
      if (key === 'runTransaction') return () => Promise.reject(unreachable);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const reachable = deps;
  // The ledger still leases from the emulator; only the deletion's own transaction fails.
  deps = { ...reachable, admin: () => ({ ...reachable.admin()!, db: offline }) };
  const sent = await call('POST', '/sync/attempts/delete', {
    body: { ids: ['offline'] },
  });
  assert.equal(sent.statusCode, 503);
  assert.equal(sent.body.error.code, 'unavailable');
  assert.equal(sent.body.error.reason, undefined, 'Firestore, not the ledger, failed');
  assert.equal(cost(sent), 'reads=0;writes=0');
  assert.ok(await stored('users/u1/attempts/offline'), 'nothing was deleted');
  assert.equal(await logIds(), undefined);
});

test('a since-read pages across a group synced at the same instant, losing and repeating nothing', async () => {
  await push(['first']);
  const group = ['g1', 'g2', 'g3', 'g4', 'g5'];
  await push(group);
  const commit = await syncedAt('users/u1/attempts/g1');
  for (const id of group) {
    assert.ok(commit.isEqual(await syncedAt(`users/u1/attempts/${id}`)));
  }
  assert.ok(commit.isEqual((await stored('users/u1/meta/syncMarker'))?.attempts));
  await push(['last']);
  const paged = await pullAll(
    'attempts',
    { mode: 'since', after: 0 },
    { attemptsPageSize: 2 },
  );
  assert.deepEqual(ids(paged.docs), ['first', ...group, 'last']);
  assert.equal(paged.pages, 4);
  const whole = await pullAll('attempts', { mode: 'all' }, { attemptsPageSize: 3 });
  assert.deepEqual(ids(whole.docs).sort(), ['first', ...group, 'last'].sort());
  // From inside the group, the next page starts right after the cursor's record.
  const page = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'since', after: 0 },
    options: { attemptsPageSize: 3 },
  });
  assert.deepEqual(ids(page.body.docs), ['first', 'g1', 'g2']);
  const next = await call('POST', '/sync/attempts/pull', {
    body: { mode: 'since', after: 0, cursor: page.body.nextCursor },
    options: { attemptsPageSize: 3 },
  });
  assert.deepEqual(ids(next.body.docs), ['g3', 'g4', 'g5']);
  // A cursor of another mode, or one that is no cursor, is refused before any read.
  for (const cursor of [page.body.nextCursor, 'garbage']) {
    const refused = await call('POST', '/sync/attempts/pull', {
      body: { mode: 'all', cursor },
    });
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.body.error.reason, 'invalid-cursor');
    assert.equal(cost(refused), 'reads=0;writes=0');
  }
});

test('a read whose records do not fit one answer goes on in the next, every record once', async () => {
  // About 60 KB each as UTF-8 JSON.
  const notes = ['law-114-01', 'law-114-02', 'law-114-03'].map((questionId, index) => ({
    questionId,
    content: `${index}`.repeat(1) + '筆'.repeat(19_999),
    updatedAt: `2026-11-12T10:0${index}:00.000Z`,
  }));
  const pushed = await call('POST', '/sync/notes/push', { body: { notes } });
  assert.equal(pushed.statusCode, 200);
  const options = { answerBudgetBytes: 140_000 };
  const first = await call('POST', '/sync/notes/pull', {
    body: { mode: 'all' },
    options,
  });
  assert.equal(first.body.docs.length, 2);
  assert.equal(typeof first.body.nextCursor, 'string');
  const read = await pullAll('notes', { mode: 'all' }, options);
  assert.deepEqual(ids(read.docs), ['law-114-01', 'law-114-02', 'law-114-03']);
  assert.equal(read.pages, 2);
  assert.deepEqual(
    read.docs.map((doc) => doc.data.content),
    notes.map((item) => item.content),
  );
});

test('a record written after a read has a later syncedAt than the time the read says it was read', async () => {
  await push(['early']);
  const read = await call('POST', '/sync/attempts/pull', { body: { mode: 'all' } });
  assert.equal(typeof read.body.readTime, 'number');
  await wait(5);
  await push(['written-after']);
  const written = (await syncedAt('users/u1/attempts/written-after')).toMillis();
  assert.ok(written > read.body.readTime);
});

test('an upload stores exactly the record, refuses what the log lists, and moves the marker', async () => {
  await push(['gone']);
  await call('POST', '/sync/attempts/delete', { body: { ids: ['gone'] } });
  const before = await marker();
  await wait(5);
  const sent = await call('POST', '/sync/attempts/push', {
    body: { attempts: [attempt('gone'), attempt('kept', { year: 114 })] },
  });
  assert.deepEqual(sent.body.results, [
    { id: 'gone', status: 'deleted' },
    { id: 'kept', status: 'written' },
  ]);
  // The log, one record and the marker.
  assert.equal(cost(sent), 'reads=1;writes=2');
  assert.equal(await stored('users/u1/attempts/gone'), undefined);
  const kept = await stored('users/u1/attempts/kept');
  assert.ok(kept?.syncedAt instanceof Timestamp);
  assert.deepEqual(
    { ...kept, syncedAt: null },
    { ...attempt('kept', { year: 114 }), syncedAt: null },
  );
  assert.ok(((await marker()).attempts ?? 0) > (before.attempts ?? 0));
});

test('a concurrent upload and deletion cannot leave a logged attempt in the collection', async () => {
  const [upload, remove] = await Promise.all([
    call('POST', '/sync/attempts/push', {
      body: { attempts: [attempt('racing'), attempt('other')] },
    }),
    call('POST', '/sync/attempts/delete', { body: { ids: ['racing'] } }),
  ]);
  assert.equal(upload.statusCode, 200);
  assert.equal(remove.statusCode, 200);
  assert.deepEqual(await logIds(), ['racing']);
  assert.equal(await stored('users/u1/attempts/racing'), undefined);
  assert.ok(await stored('users/u1/attempts/other'));
});

test('the same record sent again replaces each field it sends whole, so it never grows', async () => {
  const keys = (round: number) =>
    Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [
        `r${round}-q${index}`.padEnd(80, 'x'),
        0,
      ]),
    );
  await db.doc('users/u1/attempts/again').set({ ...attempt('again'), year: 113 });
  for (let round = 0; round < 3; round += 1) {
    const withoutYear: Record<string, unknown> = attempt('again', {
      answers: keys(round),
    });
    delete withoutYear.year;
    const sent = await call('POST', '/sync/attempts/push', {
      body: { attempts: [withoutYear] },
    });
    assert.deepEqual(sent.body.results, [{ id: 'again', status: 'written' }]);
  }
  const again = await stored('users/u1/attempts/again');
  // Only the last answers: a merge would have kept all 600 keys.
  assert.deepEqual(Object.keys(again?.answers ?? {}).sort(), Object.keys(keys(2)).sort());
  // A field the upload left out stays, as the old tabs' merge kept it.
  assert.equal(again?.year, 113);
  assert.ok(again?.syncedAt instanceof Timestamp);
});

test('the check before Blaze lists the documents past their read bound, and deletes them only when asked', async () => {
  // What the old rules let a tab write directly: fields of any size.
  await db
    .doc('users/u1/attempts/huge')
    .set({ ...attempt('huge'), subject: 'x'.repeat(80_000) });
  await db.doc('users/u1/attempts/fine').set(attempt('fine'));
  const post = db.doc('discussionPosts/huge');
  await post.set({
    questionId: 'law-114-01',
    content: '',
    images: ['x'.repeat(30_000)],
    deleted: false,
  });
  await post.collection('replies').doc('r1').set({ content: '回覆' });
  await db.doc('discussionPosts/fine/replies/long').set({ content: '😀'.repeat(2_000) });
  // Each one is reported as the scan meets it, so a scan stopped part-way still shows it.
  const found: string[] = [];
  let read = 0;
  const { scanned, oversized } = await findOversizedDocuments(db, {
    found: ({ path }) => found.push(path),
    read: (count) => {
      read = count;
    },
  });
  assert.equal(scanned, 5);
  assert.equal(read, 5);
  assert.deepEqual(found.sort(), ['discussionPosts/huge', 'users/u1/attempts/huge']);
  assert.deepEqual(oversized.map(({ path }) => path).sort(), [
    'discussionPosts/huge',
    'users/u1/attempts/huge',
  ]);
  assert.ok(oversized.every(({ bytes, maxBytes }) => bytes > maxBytes));
  // Listing deletes nothing.
  assert.ok((await post.get()).exists);
  await deleteDocuments(db, oversized);
  assert.equal((await db.doc('users/u1/attempts/huge').get()).exists, false);
  assert.equal((await post.get()).exists, false);
  assert.equal((await post.collection('replies').get()).size, 0);
  assert.ok((await db.doc('users/u1/attempts/fine').get()).exists);
  assert.ok((await db.doc('discussionPosts/fine/replies/long').get()).exists);
});

test('an upload refuses each record the rules refused, on its own, and writes the others', async () => {
  const sent = await call('POST', '/sync/attempts/push', {
    body: {
      attempts: [
        attempt('ok'),
        attempt('random', { mode: 'random' }),
        attempt('extra', { note: 'x' }),
        attempt('negative', { elapsedSeconds: -5 }),
      ],
    },
  });
  assert.deepEqual(sent.body.results, [
    { id: 'ok', status: 'written' },
    { id: 'random', status: 'rejected', reason: 'invalid-mode' },
    { id: 'extra', status: 'rejected', reason: 'unknown-field' },
    { id: 'negative', status: 'rejected', reason: 'invalid-count' },
  ]);
  assert.ok(await stored('users/u1/attempts/ok'));
  assert.equal(await stored('users/u1/attempts/random'), undefined);
  // Nothing valid: neither the log nor the marker is touched.
  const none = await call('POST', '/sync/attempts/push', {
    body: { attempts: [attempt('random', { mode: 'random' })] },
  });
  assert.equal(cost(none), 'reads=0;writes=0');
});

test('a note keeps its newest version, whichever device sends last, and sends that one back', async () => {
  const v1 = '2026-11-12T10:00:00.000Z';
  const v2 = '2026-11-12T10:30:00.000Z';
  const v3 = '2026-11-12T11:00:00.000Z';
  const newer = await call('POST', '/sync/notes/push', {
    body: { notes: [note(v2, '桌機')] },
  });
  assert.deepEqual(newer.body.results, [{ questionId: 'law-114-01', status: 'written' }]);
  assert.equal(cost(newer), 'reads=1;writes=2');
  const late = await call('POST', '/sync/notes/push', {
    body: { notes: [note(v1, '手機')] },
  });
  assert.deepEqual(late.body.results, [
    {
      questionId: 'law-114-01',
      status: 'kept-newer',
      server: {
        id: 'law-114-01',
        data: note(v2, '桌機'),
        syncedAt: Math.floor((await syncedAt('users/u1/notes/law-114-01')).toMillis()),
      },
    },
  ]);
  // Nothing written, so nothing for other pages to read.
  assert.equal(cost(late), 'reads=1;writes=0');
  assert.deepEqual(
    { ...(await stored('users/u1/notes/law-114-01')), syncedAt: null },
    {
      ...note(v2, '桌機'),
      syncedAt: null,
    },
  );
  // The same version again, as when an answer was lost: stored already.
  const again = await call('POST', '/sync/notes/push', {
    body: { notes: [note(v2, '桌機')] },
  });
  assert.deepEqual(again.body.results, [{ questionId: 'law-114-01', status: 'written' }]);
  assert.equal(cost(again), 'reads=1;writes=0');
  const latest = await call('POST', '/sync/notes/push', {
    body: {
      notes: [note(v3, '平板'), { ...note(v3), questionId: 'law-114-02', content: '' }],
    },
  });
  assert.deepEqual(
    latest.body.results.map((result: { status: string }) => result.status),
    ['written', 'written'],
  );
  assert.equal(cost(latest), 'reads=2;writes=3');
  const changedAt = await syncedAt('users/u1/notes/law-114-01');
  assert.ok(changedAt.isEqual(await syncedAt('users/u1/notes/law-114-02')));
  assert.ok(changedAt.isEqual((await stored('users/u1/meta/syncMarker'))?.notes));
  // A replay needs no write allowance, and an edit needs enough for both note and marker.
  deps = { ...deps, accounts: new AccountMeter({ reads: 1_000, writes: 1 }, { now }) };
  // Keep input order, skip rejected and duplicate refs, and leave the marker untouched on a replay.
  const mixed = await call('POST', '/sync/notes/push', {
    body: {
      notes: [
        { ...note(v3), questionId: 'a/b' },
        note(v1, '手機'),
        note(v3, '平板'),
        { ...note(v3), questionId: 'law-114-02', content: '' },
      ],
    },
  });
  assert.deepEqual(
    mixed.body.results.map(
      (result: { status: string; reason?: string }) => result.reason ?? result.status,
    ),
    ['invalid-question-id', 'kept-newer', 'repeated-question', 'written'],
  );
  assert.equal(cost(mixed), 'reads=2;writes=0');
  assert.ok(changedAt.isEqual((await stored('users/u1/meta/syncMarker'))?.notes));
  const blocked = await call('POST', '/sync/notes/push', {
    body: { notes: [note(v3, '寫入額度不足')] },
  });
  assert.equal(blocked.body.error.reason, 'account-daily-limit');
  assert.equal(cost(blocked), 'reads=1;writes=0');
  assert.equal((await stored('users/u1/notes/law-114-01'))?.content, '平板');
  assert.ok(changedAt.isEqual((await stored('users/u1/meta/syncMarker'))?.notes));
  // A cleared note is stored as '', exactly as the rules took notes.
  const cleared = await stored('users/u1/notes/law-114-02');
  assert.deepEqual(Object.keys(cleared ?? {}).sort(), [
    'content',
    'questionId',
    'syncedAt',
    'updatedAt',
  ]);
  assert.equal(cleared?.content, '');
  const refused = await call('POST', '/sync/notes/push', {
    body: {
      notes: [
        { ...note(v3), content: 'x'.repeat(20_001) },
        { ...note(v3), questionId: 'a/b' },
      ],
    },
  });
  assert.deepEqual(
    refused.body.results.map((result: { reason?: string }) => result.reason),
    ['invalid-content', 'invalid-question-id'],
  );
  assert.equal(cost(refused), 'reads=0;writes=0');
});

test('難題標記 changes apply to the latest list in one transaction, and a list this version cannot read is never written over', async () => {
  const first = await call('POST', '/sync/difficult', {
    body: { changes: { 'law-114-01': true } },
  });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.body.questionIds, ['law-114-01']);
  assert.equal(first.body.updatedAt, now().toISOString());
  assert.equal(cost(first), 'reads=1;writes=2');
  const kept = await stored('users/u1/settings/difficult');
  assert.deepEqual(Object.keys(kept ?? {}).sort(), [
    'questionIds',
    'syncedAt',
    'updatedAt',
  ]);
  assert.ok(kept?.syncedAt instanceof Timestamp);
  // Marked on another device meanwhile: only the changes are applied, over that list.
  await db.doc('users/u1/settings/difficult').update({
    questionIds: ['env-113-02', 'law-114-01'],
  });
  const second = await call('POST', '/sync/difficult', {
    body: { changes: { 'law-114-01': false, 'law-114-02': true } },
  });
  assert.deepEqual(second.body.questionIds, ['env-113-02', 'law-114-02']);
  // Already so: nothing written, the marker unmoved.
  const same = await call('POST', '/sync/difficult', {
    body: { changes: { 'law-114-02': true } },
  });
  assert.deepEqual(same.body.questionIds, ['env-113-02', 'law-114-02']);
  assert.equal(cost(same), 'reads=1;writes=0');
  const read = await call('GET', '/sync/difficult');
  assert.deepEqual(read.body, {
    exists: true,
    questionIds: ['env-113-02', 'law-114-02'],
    updatedAt: now().toISOString(),
    syncedAt: Math.floor((await syncedAt('users/u1/settings/difficult')).toMillis()),
    valid: true,
  });
  const many = Object.fromEntries(
    Array.from({ length: 500 }, (_, index) => [`q-${index}`, true]),
  );
  await db.doc('users/u1/settings/difficult').set({
    questionIds: Array.from({ length: 4_600 }, (_, index) => `old-${index}`),
    updatedAt: 'x',
    syncedAt: FieldValue.serverTimestamp(),
  });
  const tooMany = await call('POST', '/sync/difficult', { body: { changes: many } });
  assert.equal(tooMany.statusCode, 400);
  assert.equal(tooMany.body.error.reason, 'too-many-difficult');
  // Fewer than 5000, but ids long enough to take the list past its size: refused as well,
  // and the stored list stays as it was.
  const long = (prefix: string, index: number) => `${prefix}-${index}-`.padEnd(80, 'x');
  await db.doc('users/u1/settings/difficult').set({
    questionIds: Array.from({ length: 1_900 }, (_, index) => long('old', index)),
    updatedAt: 'x',
    syncedAt: FieldValue.serverTimestamp(),
  });
  const tooBig = await call('POST', '/sync/difficult', {
    body: {
      changes: Object.fromEntries(
        Array.from({ length: 500 }, (_, index) => [long('new', index), true]),
      ),
    },
  });
  assert.equal(tooBig.statusCode, 400);
  assert.equal(tooBig.body.error.reason, 'too-many-difficult');
  assert.equal(
    ((await stored('users/u1/settings/difficult'))?.questionIds as string[]).length,
    1_900,
  );
  await db.doc('users/u1/settings/difficult').set({ questionIds: 'invalid' });
  const malformed = await call('POST', '/sync/difficult', {
    body: { changes: { 'law-114-03': true } },
  });
  assert.equal(malformed.statusCode, 409);
  assert.equal(malformed.body.error.code, 'failed-precondition');
  assert.equal(malformed.body.error.reason, 'invalid-stored-difficult');
  assert.deepEqual(await stored('users/u1/settings/difficult'), {
    questionIds: 'invalid',
  });
  const malformedRead = await call('GET', '/sync/difficult');
  assert.equal(malformedRead.body.valid, false);
  assert.equal(malformedRead.body.questionIds, null);
});

test('every record write moves its own kinds in the marker, and only those', async () => {
  const start = await marker();
  assert.deepEqual(start, {
    attempts: null,
    notes: null,
    difficult: null,
    deletions: null,
    interface: null,
    progress: null,
  });
  await push(['m1']);
  const afterAttempts = await marker();
  assert.equal(typeof afterAttempts.attempts, 'number');
  assert.equal(afterAttempts.notes, null);
  await call('POST', '/sync/notes/push', {
    body: { notes: [note('2026-11-12T10:00:00.000Z')] },
  });
  await call('POST', '/sync/difficult', { body: { changes: { 'law-114-01': true } } });
  const afterAll = await marker();
  assert.equal(afterAll.attempts, afterAttempts.attempts);
  assert.equal(typeof afterAll.notes, 'number');
  assert.equal(typeof afterAll.difficult, 'number');
  assert.equal(afterAll.deletions, null);
  assert.equal(afterAll.interface, null);
  assert.equal(afterAll.progress, null);
});
