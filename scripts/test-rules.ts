/**
 * Run only against the local emulator: npm run test:rules (Java 21+). firestore.rules must
 * refuse every client: each read, list query and write the app ever made with the client SDK,
 * signed out or signed in as the owner of the data, on every collection it used. Each request
 * is first sent where the rules allow everything, so a refusal below is the rules' doing, not
 * a malformed request. Both rules files are also compared as text with the deny-all body,
 * which covers every other path and storage.rules (no Storage emulator here). Only the
 * server, with firebase-admin, reads and writes; its behaviour is in scripts/test-api-*.ts.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  increment,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  setLogLevel,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error('Local FIRESTORE_EMULATOR_HOST is required');
}
// Every refusal below would otherwise also print the SDK's own stream warning.
setLogLevel('error');
const [hostname, port] = host.split(':');
/** Owns every users/{uid} document below and wrote the discussion documents. */
const OWNER = 'alice';
const BROWSER = '12345678-1234-1234-1234-123456789abc';
const QUESTION = 'law-114-01';
const DAY = '2026-11-28';
const OPEN_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if true;
    }
  }
}`;

let denied: RulesTestEnvironment;
let open: RulesTestEnvironment;

before(async () => {
  const firestore = (rules: string) => ({ host: hostname, port: Number(port), rules });
  denied = await initializeTestEnvironment({
    projectId: 'demo-shane-rules',
    firestore: firestore(await readFile('firestore.rules', 'utf8')),
  });
  open = await initializeTestEnvironment({
    projectId: 'demo-shane-rules-open',
    firestore: firestore(OPEN_RULES),
  });
});
after(async () => {
  await denied?.cleanup();
  await open?.cleanup();
});

const future = () => Timestamp.fromMillis(Date.now() + 60 * 60_000);
const user = (...path: string[]) => ['users', OWNER, ...path].join('/');

function attempt(id: string) {
  return {
    id,
    mode: 'practice',
    subject: 'law',
    year: null,
    questionIds: [QUESTION],
    answers: { [QUESTION]: 1 },
    startedAt: '2026-11-28T00:00:00.000Z',
    submittedAt: '2026-11-28T00:01:00.000Z',
    elapsedSeconds: 60,
    correctCount: 1,
    wrongCount: 0,
    unansweredCount: 0,
  };
}

function post(authorId: string, content = '投稿') {
  return {
    questionId: QUESTION,
    type: 'explanation',
    content,
    images: [],
    authorId,
    authorName: '匿名使用者',
    createdAt: Timestamp.now(),
    deleted: false,
  };
}

/** One of everything the app stored, in the shapes the old rules accepted. */
function seedData(): Record<string, Record<string, unknown>> {
  const now = Timestamp.now();
  return {
    'pushMessages/announcement': { status: 'live', message: '公告', expiresAt: future() },
    [`pushMessages/announcement/receipts/live_${BROWSER}`]: {
      status: 'live',
      delivered: true,
      read: false,
    },
    'pushMessages/announcement/stats/live': {
      delivered: 1,
      read: 0,
      lastReceiptId: `live_${BROWSER}`,
    },
    [user('attempts', 'attempt-1')]: { ...attempt('attempt-1'), syncedAt: now },
    [user('notes', QUESTION)]: {
      questionId: QUESTION,
      content: '筆記',
      updatedAt: '2026-11-28T00:00:00.000Z',
      syncedAt: now,
    },
    [user('settings', 'difficult')]: {
      questionIds: [QUESTION],
      updatedAt: '2026-11-28T00:00:00.000Z',
      syncedAt: now,
    },
    [user('settings', 'interface')]: {
      mode: 'dark',
      customPalettes: {},
      questionFontSize: 18,
      optionFontSize: 16,
      updatedAt: '2026-11-28T00:00:00.000Z',
      syncedAt: now,
    },
    [user('progress', 'practice')]: {
      version: 1,
      payload: null,
      updatedAt: 1,
      writer: 'device',
      syncedAt: now,
    },
    [user('deletions', 'attempts')]: { attemptIds: ['gone'], syncedAt: now },
    [user('meta', 'syncMarker')]: { attempts: now, notes: now },
    [user('meta', 'discussionLimits')]: { day: DAY, posts: 1, lastPostAt: now },
    'discussionPosts/post-1': post(OWNER),
    'discussionPosts/post-1/replies/reply-1': {
      content: '回覆',
      authorId: OWNER,
      authorName: '匿名使用者',
      createdAt: now,
    },
    [`discussionPosts/post-1/likes/${OWNER}`]: { userId: OWNER, createdAt: now },
    [`discussionPosts/post-1/reports/${OWNER}`]: { reporterId: OWNER, createdAt: now },
    'contentReports/report-1': {
      pageUrl: '/exams/law/114/1',
      questionId: QUESTION,
      category: '答案',
      description: '舊的問題回報',
      reporterId: OWNER,
      status: 'open',
      createdAt: now,
    },
    [`usageLedger/${DAY}`]: {
      reads: 102,
      writes: 21,
      readLimit: 500_000,
      writeLimit: 100_000,
      leases: 1,
      updatedAt: now,
    },
    'usageLedger/control': { paused: false },
  };
}

async function seed(environment: RulesTestEnvironment) {
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore() as unknown as Firestore;
    const batch = writeBatch(db);
    for (const [path, data] of Object.entries(seedData())) batch.set(doc(db, path), data);
    await batch.commit();
  });
}

type Request = (db: Firestore, uid: string | null) => Promise<unknown>;

/** Reads and queries first, then writes, deletes last: the open project keeps what they do. */
const REQUESTS: Array<[string, Request]> = [
  // 網站公告 and its receipts, as the old pages listened and counted.
  ['get an announcement', (db) => getDoc(doc(db, 'pushMessages/announcement'))],
  [
    'list live announcements',
    (db) =>
      getDocs(
        query(
          collection(db, 'pushMessages'),
          where('status', '==', 'live'),
          where('expiresAt', '>', Timestamp.now()),
          orderBy('expiresAt', 'asc'),
        ),
      ),
  ],
  [
    'list test and live announcements',
    (db) =>
      getDocs(
        query(collection(db, 'pushMessages'), where('status', 'in', ['test', 'live'])),
      ),
  ],
  ['list every announcement', (db) => getDocs(collection(db, 'pushMessages'))],
  [
    'get a receipt',
    (db) => getDoc(doc(db, `pushMessages/announcement/receipts/live_${BROWSER}`)),
  ],
  [
    'list receipts',
    (db) => getDocs(collection(db, 'pushMessages/announcement/receipts')),
  ],
  ['get stats', (db) => getDoc(doc(db, 'pushMessages/announcement/stats/live'))],
  ['list stats', (db) => getDocs(collection(db, 'pushMessages/announcement/stats'))],
  // Personal data, by its owner.
  ['get an attempt', (db) => getDoc(doc(db, user('attempts', 'attempt-1')))],
  [
    'list attempts synced since a time',
    (db) =>
      getDocs(
        query(
          collection(db, user('attempts')),
          where('syncedAt', '>=', Timestamp.fromMillis(0)),
        ),
      ),
  ],
  [
    'list attempts by id',
    (db) =>
      getDocs(
        query(
          collection(db, user('attempts')),
          where(documentId(), 'in', ['attempt-1', 'missing']),
        ),
      ),
  ],
  ['count attempts', (db) => getCountFromServer(collection(db, user('attempts')))],
  ['get a note', (db) => getDoc(doc(db, user('notes', QUESTION)))],
  ['list notes', (db) => getDocs(collection(db, user('notes')))],
  ['get 難題標記', (db) => getDoc(doc(db, user('settings', 'difficult')))],
  ['get 介面偏好', (db) => getDoc(doc(db, user('settings', 'interface')))],
  ['list settings', (db) => getDocs(collection(db, user('settings')))],
  ['get progress', (db) => getDoc(doc(db, user('progress', 'practice')))],
  ['list progress', (db) => getDocs(collection(db, user('progress')))],
  ['get the deletion log', (db) => getDoc(doc(db, user('deletions', 'attempts')))],
  ['get the sync marker', (db) => getDoc(doc(db, user('meta', 'syncMarker')))],
  ['get the content limits', (db) => getDoc(doc(db, user('meta', 'discussionLimits')))],
  ['list meta', (db) => getDocs(collection(db, user('meta')))],
  [
    'list every collection group of attempts',
    (db) => getDocs(collectionGroup(db, 'attempts')),
  ],
  // 討論區, as the old paper and question listeners read it.
  ['get a post', (db) => getDoc(doc(db, 'discussionPosts/post-1'))],
  [
    "list a paper's posts",
    (db) =>
      getDocs(
        query(
          collection(db, 'discussionPosts'),
          where('questionId', '>=', 'law-114-'),
          where('questionId', '<', 'law-114-'),
          orderBy('questionId'),
        ),
      ),
  ],
  [
    "list a question's posts",
    (db) =>
      getDocs(
        query(collection(db, 'discussionPosts'), where('questionId', '==', QUESTION)),
      ),
  ],
  [
    'list replies',
    (db) =>
      getDocs(
        query(
          collection(db, 'discussionPosts/post-1/replies'),
          orderBy('createdAt', 'asc'),
        ),
      ),
  ],
  ['list every reply', (db) => getDocs(collectionGroup(db, 'replies'))],
  ['list likes', (db) => getDocs(collection(db, 'discussionPosts/post-1/likes'))],
  ['get own report', (db) => getDoc(doc(db, `discussionPosts/post-1/reports/${OWNER}`))],
  ['list reports', (db) => getDocs(collection(db, 'discussionPosts/post-1/reports'))],
  ['get a 問題回報', (db) => getDoc(doc(db, 'contentReports/report-1'))],
  ['list 問題回報', (db) => getDocs(collection(db, 'contentReports'))],
  // The server's own records.
  ['get the usage ledger', (db) => getDoc(doc(db, `usageLedger/${DAY}`))],
  ['get the ledger control', (db) => getDoc(doc(db, 'usageLedger/control'))],
  ['list the usage ledger', (db) => getDocs(collection(db, 'usageLedger'))],
  // Writes the old rules allowed (or that only the Console made).
  [
    'publish an announcement',
    (db) =>
      setDoc(doc(db, 'pushMessages/injected'), {
        status: 'live',
        message: '假公告',
        expiresAt: future(),
      }),
  ],
  [
    'edit an announcement',
    (db) => updateDoc(doc(db, 'pushMessages/announcement'), { message: '改過' }),
  ],
  [
    'count a receipt, as the old pages did',
    (db) =>
      runTransaction(db, async (transaction) => {
        const parent = doc(db, 'pushMessages/announcement');
        const stats = doc(db, 'pushMessages/announcement/stats/live');
        const receipt = doc(db, `pushMessages/announcement/receipts/live_${BROWSER}`);
        await transaction.get(parent);
        await transaction.get(stats);
        await transaction.get(receipt);
        transaction.set(stats, {
          delivered: 1,
          read: 1,
          lastReceiptId: `live_${BROWSER}`,
        });
        transaction.set(receipt, { status: 'live', delivered: true, read: true });
      }),
  ],
  [
    'raise the counters',
    (db) =>
      setDoc(
        doc(db, 'pushMessages/announcement/stats/live'),
        { delivered: increment(100) },
        { merge: true },
      ),
  ],
  [
    'upload an attempt',
    (db) =>
      setDoc(doc(db, user('attempts', 'attempt-2')), {
        ...attempt('attempt-2'),
        syncedAt: serverTimestamp(),
      }),
  ],
  [
    'change an attempt',
    (db) => updateDoc(doc(db, user('attempts', 'attempt-1')), { elapsedSeconds: 61 }),
  ],
  [
    'save a note',
    (db) =>
      setDoc(doc(db, user('notes', QUESTION)), {
        questionId: QUESTION,
        content: '新的筆記',
        updatedAt: '2026-11-28T01:00:00.000Z',
        syncedAt: serverTimestamp(),
      }),
  ],
  [
    'save 難題標記',
    (db) =>
      setDoc(doc(db, user('settings', 'difficult')), {
        questionIds: [QUESTION, 'law-114-02'],
        updatedAt: '2026-11-28T01:00:00.000Z',
        syncedAt: serverTimestamp(),
      }),
  ],
  [
    'save 介面偏好',
    (db) =>
      setDoc(doc(db, user('settings', 'interface')), {
        mode: 'light',
        customPalettes: {},
        questionFontSize: 20,
        optionFontSize: 18,
        updatedAt: '2026-11-28T01:00:00.000Z',
        syncedAt: serverTimestamp(),
      }),
  ],
  [
    'save progress',
    (db) =>
      setDoc(doc(db, user('progress', 'practice')), {
        version: 1,
        payload: null,
        updatedAt: 2,
        writer: 'device',
        syncedAt: serverTimestamp(),
      }),
  ],
  [
    'write the deletion log',
    (db) =>
      setDoc(doc(db, user('deletions', 'attempts')), {
        attemptIds: ['gone', 'attempt-1'],
        syncedAt: serverTimestamp(),
      }),
  ],
  [
    'move the sync marker',
    (db) =>
      setDoc(
        doc(db, user('meta', 'syncMarker')),
        { notes: serverTimestamp() },
        { merge: true },
      ),
  ],
  [
    'reset the content limits',
    (db) => setDoc(doc(db, user('meta', 'discussionLimits')), { day: DAY, posts: 0 }),
  ],
  [
    'post',
    (db, uid) =>
      setDoc(doc(collection(db, 'discussionPosts')), {
        ...post(uid ?? OWNER, '新的投稿'),
        createdAt: serverTimestamp(),
      }),
  ],
  [
    'edit a post',
    (db) =>
      updateDoc(doc(db, 'discussionPosts/post-1'), {
        content: '改過的投稿',
        images: [],
        deleted: false,
      }),
  ],
  [
    'reply',
    (db, uid) =>
      setDoc(doc(collection(db, 'discussionPosts/post-1/replies')), {
        content: '新的回覆',
        authorId: uid ?? OWNER,
        authorName: '匿名使用者',
        createdAt: serverTimestamp(),
      }),
  ],
  [
    'like',
    (db, uid) =>
      setDoc(doc(db, `discussionPosts/post-1/likes/${uid ?? 'visitor'}`), {
        userId: uid ?? 'visitor',
        createdAt: serverTimestamp(),
      }),
  ],
  [
    'report',
    (db, uid) =>
      setDoc(doc(db, `discussionPosts/post-1/reports/${uid ?? 'visitor'}`), {
        reporterId: uid ?? 'visitor',
        createdAt: serverTimestamp(),
      }),
  ],
  [
    'send a 問題回報',
    (db, uid) =>
      setDoc(doc(collection(db, 'contentReports')), {
        pageUrl: '/exams/law/114/1',
        questionId: QUESTION,
        category: '答案',
        description: '新的問題回報',
        reporterId: uid ?? OWNER,
        status: 'open',
        createdAt: serverTimestamp(),
      }),
  ],
  [
    'grant itself budget',
    (db) =>
      setDoc(doc(db, `usageLedger/${DAY}`), { reads: 0, writes: 0 }, { merge: true }),
  ],
  [
    'lift a pause',
    (db) => setDoc(doc(db, 'usageLedger/control'), { paused: false, readLimit: 1e9 }),
  ],
  // Deletes.
  [
    'delete an attempt and log it, as the old pages did',
    (db) =>
      runTransaction(db, async (transaction) => {
        const log = doc(db, user('deletions', 'attempts'));
        await transaction.get(log);
        transaction.delete(doc(db, user('attempts', 'attempt-1')));
        transaction.set(log, {
          attemptIds: ['gone', 'attempt-1'],
          syncedAt: serverTimestamp(),
        });
      }),
  ],
  ['unlike', (db) => deleteDoc(doc(db, `discussionPosts/post-1/likes/${OWNER}`))],
  [
    'delete a reply',
    (db) => deleteDoc(doc(db, 'discussionPosts/post-1/replies/reply-1')),
  ],
  [
    'soft-delete a post',
    (db) =>
      updateDoc(doc(db, 'discussionPosts/post-1'), {
        content: '',
        deleted: true,
        deletedAt: serverTimestamp(),
      }),
  ],
  [
    'delete a receipt',
    (db) => deleteDoc(doc(db, `pushMessages/announcement/receipts/live_${BROWSER}`)),
  ],
  ['delete a note', (db) => deleteDoc(doc(db, user('notes', QUESTION)))],
  ['delete the ledger day', (db) => deleteDoc(doc(db, `usageLedger/${DAY}`))],
  ['delete an announcement', (db) => deleteDoc(doc(db, 'pushMessages/announcement'))],
];

for (const uid of [null, OWNER]) {
  const who = uid ? 'signed in as the owner' : 'signed out';
  test(`${who}: every read, list query and write is refused`, async (t) => {
    await Promise.all([seed(open), seed(denied)]);
    const as = (environment: RulesTestEnvironment) =>
      (uid
        ? environment.authenticatedContext(uid)
        : environment.unauthenticatedContext()
      ).firestore() as unknown as Firestore;
    const allowed = as(open);
    const refused = as(denied);
    for (const [name, request] of REQUESTS) {
      await t.test(name, async () => {
        await assertSucceeds(request(allowed, uid)).catch((error: unknown) => {
          throw new Error(`${name} is not a request Firestore takes: ${String(error)}`);
        });
        await assertFails(request(refused, uid));
      });
    }
  });
}

/** Each rules file, comments aside, is this and nothing more. */
const DENY_ALL: Record<string, string> = {
  'firestore.rules':
    "rules_version = '2'; service cloud.firestore { match /databases/{database}/documents { match /{document=**} { allow read, write: if false; } } }",
  'storage.rules':
    "rules_version = '2'; service firebase.storage { match /b/{bucket}/o { match /{allPaths=**} { allow read, write: if false; } } }",
};

/**
 * The code the rules compiler reads: comments dropped, scanned left to right so a comment
 * marker inside another comment is not taken for one, then whitespace collapsed.
 */
function rulesCode(text: string) {
  let code = '';
  for (let i = 0; i < text.length;) {
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      assert.notEqual(end, -1, 'a block comment that never ends');
      i = end + 2;
      code += ' ';
    } else {
      code += text[i];
      i += 1;
    }
  }
  return code.replace(/\s+/g, ' ').trim();
}

test('the deployed rules files are a deny-all match and nothing else', async () => {
  const config = JSON.parse(await readFile('firebase.json', 'utf8')) as {
    firestore?: { rules?: string; indexes?: string };
    storage?: { rules?: string };
  };
  // What `firebase deploy --only firestore:rules` and `--only storage` publish.
  assert.equal(config.firestore?.rules, 'firestore.rules');
  assert.equal(config.storage?.rules, 'storage.rules');
  // The server's announcement query still needs its index.
  assert.equal(config.firestore?.indexes, 'firestore.indexes.json');
  // The whole file, not its allow statements: the rules language takes an allow without its
  // semicolon, and the requests above reach only the paths they name.
  for (const [file, expected] of Object.entries(DENY_ALL)) {
    assert.equal(rulesCode(await readFile(file, 'utf8')), expected, file);
  }
});
