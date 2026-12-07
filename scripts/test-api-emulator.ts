/**
 * Run only against the local emulator: npm run test:api-emulator (Java 21+). Checks the
 * /api/cloud foundation with the real Admin SDK and no credentials: the usage ledger's
 * transactions, metered access and a route through the real router. Later steps append their
 * route tests here.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { deleteApp, getApps } from 'firebase-admin/app';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse } from '../src/test/cloud-route';
import {
  forgetCloudAdmin,
  getCloudAdmin,
  type CloudAdmin,
} from '../src/server/cloud/admin.server';
import { CloudError } from '../src/server/cloud/errors.server';
import type { CloudDeps } from '../src/server/cloud/handler.server';
import { AccountMeter, IpRateLimiter } from '../src/server/cloud/limits.server';
import { Metered } from '../src/server/cloud/metered.server';
import { createCloudRouter } from '../src/server/cloud/router.server';
import { bumpSyncMarker, syncRoutes } from '../src/server/cloud/sync.server';
import {
  firestoreLedgerStore,
  LEDGER_COLLECTION,
  LEDGER_CONTROL_ID,
  UsageLedger,
  type LedgerStore,
  type Usage,
} from '../src/server/cloud/usage-ledger.server';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error('Local FIRESTORE_EMULATOR_HOST is required');
}
const projectId = 'demo-shane-api';
const DAY = '2026-11-28';
/** 04:00 Pacific on DAY. */
const now = () => new Date('2026-11-28T12:00:00Z');

let admin: CloudAdmin;
let db: Firestore;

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
});
after(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

const dayDoc = async (day = DAY) =>
  (await db.collection(LEDGER_COLLECTION).doc(day).get()).data();
const control = (data: Record<string, unknown>) =>
  db.collection(LEDGER_COLLECTION).doc(LEDGER_CONTROL_ID).set(data);

/** Counts what the store grants, across every ledger that shares it. */
function countingStore(store: LedgerStore) {
  const granted: Usage = { reads: 0, writes: 0 };
  return {
    granted,
    store: {
      async lease(day, want, defaults) {
        const result = await store.lease(day, want, defaults);
        granted.reads += result.granted.reads;
        granted.writes += result.granted.writes;
        return result;
      },
    } satisfies LedgerStore,
  };
}

test('a lease records its grant and its own cost in the day document', async () => {
  const store = firestoreLedgerStore(db);
  const result = await store.lease(
    DAY,
    { reads: 500, writes: 100 },
    { reads: 10_000, writes: 1_000 },
  );
  assert.deepEqual(result, {
    granted: { reads: 500, writes: 100 },
    limits: { reads: 10_000, writes: 1_000 },
    paused: false,
  });
  const day = await dayDoc();
  assert.equal(day?.reads, 502);
  assert.equal(day?.writes, 101);
  assert.equal(day?.leases, 1);
  assert.equal(day?.readLimit, 10_000);
  assert.ok(day?.updatedAt instanceof Timestamp, 'updatedAt is the server time');
});

test('reads still lease once operations used up the writes, from the reserve leases keep', async () => {
  const store = firestoreLedgerStore(db);
  const limits = { reads: 10_000, writes: 1_000 };
  // 989 recorded: with a lease's own write the day reaches 990, the limit less its 1% reserve.
  await db
    .collection(LEDGER_COLLECTION)
    .doc(DAY)
    .set({ reads: 0, writes: 989, leases: 1 });
  let result = await store.lease(DAY, { reads: 0, writes: 20 }, limits);
  assert.deepEqual(
    result.granted,
    { reads: 0, writes: 0 },
    'no writes left for operations',
  );
  result = await store.lease(DAY, { reads: 500, writes: 20 }, limits);
  assert.deepEqual(result.granted, { reads: 500, writes: 0 });
  const day = await dayDoc();
  assert.equal(day?.writes, 990, 'that lease recorded its own write, from the reserve');
  // Its own 2 reads, and the 2 of the lease before, which granted nothing to record them.
  assert.equal(day?.reads, 504);
  assert.equal(day?.leases, 2);
});

test('several ledgers leasing at once from one day never get more than the limit in total', async () => {
  const limit: Usage = { reads: 3_000, writes: 300 };
  const { store, granted } = countingStore(firestoreLedgerStore(db));
  const ledgers = Array.from(
    { length: 6 },
    () =>
      new UsageLedger(store, {
        defaults: limit,
        now,
        baseLease: { reads: 120, writes: 15 },
        maxLease: { reads: 960, writes: 120 },
        // A freshly started emulator can take over 10 s to sort out six leases at once; this
        // test is about the total granted, not about how fast a lease answers.
        leaseTimeoutMs: 60_000,
      }),
  );
  let seed = 7;
  const random = (max: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % max;
  };
  const spent: Usage = { reads: 0, writes: 0 };
  const outcomes: Record<string, number> = {};
  await Promise.all(
    Array.from({ length: 600 }, async (_, index) => {
      const cost = { reads: 1 + random(30), writes: random(3) };
      // A lease that contention failed fails every request waiting on it (ledger), as a
      // browser would see it; like the browser, each request tries again a few times, so the
      // run still reaches the end of the day.
      for (let tries = 1; ; tries += 1) {
        try {
          const reservation = await ledgers[index % ledgers.length].reserve(cost);
          const actual = {
            reads: random(cost.reads + 1),
            writes: random(cost.writes + 1),
          };
          reservation.settle(actual);
          spent.reads += actual.reads;
          spent.writes += actual.writes;
          outcomes.served = (outcomes.served ?? 0) + 1;
          return;
        } catch (error) {
          assert.ok(error instanceof CloudError, String(error));
          // Contention the emulator cannot resolve fails closed (ledger); a spent day is daily-budget.
          assert.ok(
            ['daily-budget', 'ledger'].includes(error.reason ?? ''),
            error.reason,
          );
          if (error.reason === 'ledger' && tries < 4) continue;
          outcomes[error.reason!] = (outcomes[error.reason!] ?? 0) + 1;
          return;
        }
      }
    }),
  );
  const day = await dayDoc();
  assert.ok(day, 'the day was leased from');
  console.log(
    `outcomes ${JSON.stringify(outcomes)}; day ${day.reads}/${limit.reads} reads, ${day.writes}/${limit.writes} writes in ${day.leases} leases; granted ${JSON.stringify(granted)}; spent ${JSON.stringify(spent)}`,
  );
  assert.ok(day.reads <= limit.reads, 'recorded reads stay within the limit');
  assert.ok(day.writes <= limit.writes, 'recorded writes stay within the limit');
  assert.ok(
    granted.reads + 2 * day.leases <= day.reads,
    'every grant and its lease cost are recorded',
  );
  assert.equal(granted.writes + day.leases, day.writes);
  assert.ok(
    spent.reads <= granted.reads && spent.writes <= granted.writes,
    'nothing spent beyond grants',
  );
  assert.ok((outcomes['daily-budget'] ?? 0) > 0, 'the day ran out');
});

test('the control document overrides the limits on the day it names and pauses every grant', async () => {
  const store = firestoreLedgerStore(db);
  await control({ day: DAY, readLimit: 40, writeLimit: 5 });
  let result = await store.lease(
    DAY,
    { reads: 500, writes: 100 },
    { reads: 10_000, writes: 1_000 },
  );
  assert.deepEqual(result.granted, { reads: 38, writes: 4 });
  assert.deepEqual(result.limits, { reads: 40, writes: 5 });
  // Another day keeps the deployment's limits.
  result = await store.lease(
    '2026-11-30',
    { reads: 1, writes: 0 },
    { reads: 10_000, writes: 1_000 },
  );
  assert.deepEqual(result.limits, { reads: 10_000, writes: 1_000 });

  await control({ paused: true });
  result = await store.lease(
    '2026-11-29',
    { reads: 1, writes: 0 },
    { reads: 10_000, writes: 1_000 },
  );
  assert.deepEqual(result, {
    granted: { reads: 0, writes: 0 },
    limits: { reads: 10_000, writes: 1_000 },
    paused: true,
  });
  assert.equal(await dayDoc('2026-11-29'), undefined, 'a paused lease writes nothing');
  const ledger = new UsageLedger(store, {
    defaults: { reads: 10_000, writes: 1_000 },
    now,
  });
  await assert.rejects(ledger.reserve({ reads: 1, writes: 0 }), {
    reason: 'daily-budget',
  });

  await control({ paused: false });
  const resumed = new UsageLedger(store, {
    defaults: { reads: 10_000, writes: 1_000 },
    now,
  });
  await resumed.reserve({ reads: 1, writes: 0 });
});

test('anonymous pools lease a fifth of each limit at most, recorded beside the total', async () => {
  const store = firestoreLedgerStore(db);
  const limits = { reads: 10_000, writes: 1_000 };
  let result = await store.lease(DAY, { reads: 1_500, writes: 150 }, limits, 'anonymous');
  assert.deepEqual(result.granted, { reads: 1_500, writes: 150 });
  result = await store.lease(DAY, { reads: 1_500, writes: 150 }, limits, 'anonymous');
  assert.deepEqual(result.granted, { reads: 500, writes: 50 }, 'the rest of the share');
  result = await store.lease(DAY, { reads: 1, writes: 1 }, limits, 'anonymous');
  assert.deepEqual(result.granted, { reads: 0, writes: 0 }, 'the share is spent');
  result = await store.lease(DAY, { reads: 1_000, writes: 100 }, limits);
  assert.deepEqual(
    result.granted,
    { reads: 1_000, writes: 100 },
    'all else still leases',
  );
  const day = await dayDoc();
  assert.equal(day?.anonymousReads, 2_000);
  assert.equal(day?.anonymousWrites, 200);
  // Three leases recorded, each 2 reads and a write, plus the 2 reads of the one that was not.
  assert.equal(day?.reads, 3_000 + 3 * 2 + 2);
  assert.equal(day?.writes, 300 + 3);
});

test('metered access counts a transaction and every other operation as Firestore bills them', async () => {
  const ledger = new UsageLedger(firestoreLedgerStore(db), {
    defaults: { reads: 10_000, writes: 1_000 },
    now,
  });
  const meter = new AccountMeter({ reads: 1_000, writes: 100 }, { now });
  const fs = new Metered({ db, ledger, account: { meter, uid: 'user-1' } });
  const notes = db.collection('users').doc('user-1').collection('notes');

  await fs.commitBatch(
    (batch) => {
      for (const id of ['a', 'b', 'c']) batch.set(notes.doc(id), { content: id });
    },
    { writes: 3 },
  );
  assert.deepEqual(fs.cost(), { reads: 0, writes: 3 });

  const result = await fs.transaction(
    async (transaction) => {
      const [a, missing] = await transaction.getAll([
        notes.doc('a'),
        notes.doc('missing'),
      ]);
      transaction.update(notes.doc('a'), { content: `${a.get('content')}!` });
      transaction.set(notes.doc('missing'), { content: String(missing.exists) });
      return a.get('content');
    },
    { maxAttempts: 3, maxReads: 2, maxWrites: 2 },
  );
  assert.equal(result, 'a');
  assert.equal((await notes.doc('a').get()).get('content'), 'a!');
  assert.deepEqual(fs.cost(), { reads: 2, writes: 5 });

  const all = await fs.query(notes.orderBy('content'), { limit: 10 });
  assert.equal(all.size, 4);
  const none = await fs.query(notes.where('content', '==', 'nobody'), { limit: 10 });
  assert.equal(none.size, 0);
  assert.equal(await fs.count(notes, { upTo: 3 }), 3, 'the count stops at its bound');
  await fs.getDocs([notes.doc('a'), notes.doc('b')]);
  await fs.getDoc(notes.doc('nothing'));
  await fs.delete(notes.doc('c'));
  // 2 + 4 (query) + 1 (empty query) + 1 (count) + 2 + 1 reads; 5 + 1 writes.
  assert.deepEqual(fs.cost(), { reads: 11, writes: 6 });
  assert.deepEqual(meter.usageOf('user-1'), { reads: 11, writes: 6 });

  // The ledger kept exactly what was not spent: one lease of each kind.
  const snapshot = ledger.ledgerSnapshot();
  assert.equal(snapshot.granted.reads - snapshot.pool.reads, 11);
  assert.equal(snapshot.granted.writes - snapshot.pool.writes, 6);
  const day = await dayDoc();
  assert.equal(day?.reads, snapshot.granted.reads + 2 * day?.leases);
});

test('a transaction refused for going past its bounds writes nothing', async () => {
  const ledger = new UsageLedger(firestoreLedgerStore(db), {
    defaults: { reads: 10_000, writes: 1_000 },
    now,
  });
  const fs = new Metered({ db, ledger });
  const ref = db.collection('discussionPosts').doc('p1');
  await assert.rejects(
    fs.transaction(
      async (transaction) => {
        transaction.set(ref, { content: 'one' });
        transaction.set(ref, { content: 'two' });
      },
      { maxAttempts: 1, maxReads: 0, maxWrites: 1 },
    ),
    { code: 'internal' },
  );
  assert.equal((await ref.get()).exists, false);
  assert.deepEqual(fs.cost(), { reads: 0, writes: 0 });
});

test('GET /sync/marker through the real router, with the marker bumped every way', async () => {
  const verified: string[] = [];
  const ledger = new UsageLedger(firestoreLedgerStore(db), {
    defaults: { reads: 10_000, writes: 1_000 },
    now,
  });
  const deps: CloudDeps = {
    admin: () => ({
      ...admin,
      // A stand-in for Firebase Auth: 'token-<uid>' is that user's verified token.
      async verifyIdToken(token) {
        verified.push(token);
        const uid = /^token-(.+)$/.exec(token)?.[1];
        if (!uid)
          throw new CloudError(
            'unauthenticated',
            'The sign-in token is invalid or has expired',
          );
        return { uid };
      },
    }),
    ledger: () => ledger,
    accounts: new AccountMeter({ reads: 1_000, writes: 100 }, { now }),
    ips: new IpRateLimiter({ anonymous: 100, authenticated: 100 }),
    now,
  };
  const router = createCloudRouter([syncRoutes], { deps: () => deps });
  const get = async (init: Parameters<typeof fakeRequest>[0]) => {
    const { res, sent } = fakeResponse();
    await router(fakeRequest({ path: '/sync/marker', ...init }), res);
    return sent;
  };
  const signedIn = { authorization: 'Bearer token-user-1' };

  let sent = await get({ headers: signedIn });
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(sent.body, {
    marker: {
      attempts: null,
      notes: null,
      difficult: null,
      deletions: null,
      interface: null,
      progress: null,
    },
  });
  assert.equal(sent.headers['x-cloud-cost'], 'reads=1;writes=0');
  assert.equal(sent.headers['cache-control'], 'private, no-store');

  const before = Date.now();
  const fs = new Metered({ db, ledger });
  await bumpSyncMarker(fs, 'user-1', ['notes']);
  await fs.commitBatch((batch) => bumpSyncMarker(batch, 'user-1', ['difficult']), {
    writes: 1,
  });
  await fs.transaction(
    async (transaction) => {
      bumpSyncMarker(transaction, 'user-1', ['attempts', 'deletions']);
    },
    { maxAttempts: 2, maxReads: 0, maxWrites: 1 },
  );
  assert.deepEqual(fs.cost(), { reads: 0, writes: 3 });
  await bumpSyncMarker(fs, 'user-2', ['progress']);

  sent = await get({ headers: signedIn });
  const marker = (sent.body as { marker: Record<string, number | null> }).marker;
  for (const kind of ['notes', 'difficult', 'attempts', 'deletions']) {
    assert.ok(
      typeof marker[kind] === 'number' && marker[kind]! >= before - 5_000,
      `${kind} was bumped`,
    );
    assert.ok(marker[kind]! <= Date.now() + 5_000, `${kind} uses epoch milliseconds`);
  }
  assert.equal(marker.interface, null);
  assert.equal(marker.progress, null, "another account's bump is not this one's");

  sent = await get({ headers: {} });
  assert.equal(sent.statusCode, 401);
  sent = await get({ headers: { authorization: 'Bearer forged' } });
  assert.equal(sent.statusCode, 401);
  sent = await get({ method: 'POST', headers: signedIn });
  assert.equal(sent.statusCode, 405);
  assert.equal(sent.headers.allow, 'GET');
  assert.deepEqual(verified, ['token-user-1', 'token-user-1', 'forged']);
});
