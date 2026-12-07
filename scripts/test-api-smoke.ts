/**
 * Run only against the local emulators: npm run test:api-smoke (Java 21+), with SMOKE_MODE=dev
 * (`next dev`, the default) or SMOKE_MODE=start (`next start`, after npm run build). Starts
 * this tree's Next server on port 3300 against the Firestore and Auth emulators, with low
 * daily limits and no service-account key, signs two users in through the Auth emulator and
 * checks /api/cloud over real HTTP: sign-in, personal sync, 討論區, announcements, the cache
 * headers, the one-spelling guard of cached GETs, the cost header on every answer and, last,
 * a spent daily budget. Before that budget is spent, and once more after, it runs the contract
 * test (scripts/contract, vitest.contract.config.ts): the browser's own request code against
 * this same server. It stops the server it started (its process group, by PID) on every way
 * out, and never touches a process it did not start.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { nextUsageReset, usageDay } from '../src/server/cloud/day.server';
import { LEASE_COST } from '../src/server/cloud/usage-ledger.server';

const LOCAL = /^(127\.0\.0\.1|localhost):\d+$/;
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
if (!LOCAL.test(firestoreHost) || !LOCAL.test(authHost)) {
  throw new Error(
    'Run through npm run test:api-smoke: local FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST are required',
  );
}
const PROJECT = process.env.GCLOUD_PROJECT?.trim() || 'demo-shane-smoke';
if (!PROJECT.startsWith('demo-')) throw new Error(`Not a demo project: ${PROJECT}`);
const MODE = process.env.SMOKE_MODE?.trim() || 'dev';
if (MODE !== 'dev' && MODE !== 'start') {
  throw new Error(`SMOKE_MODE is 'dev' or 'start', not '${MODE}'`);
}
const PORT = 3300;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/**
 * Room for every check before the last one; the writes run out in the last one. Reads and
 * writes count by size (4 KB each), the contract test stores a progress draft of about 680 KB,
 * and requests without an account get a fifth of each limit: their reads go a page at a time,
 * at most about 600 reads reserved at once.
 */
const READ_LIMIT = 100_000;
const WRITE_LIMIT = 2_000;
const MINUTE = 60_000;
const QUESTION = 'law-114-01';
const PAPER = '/discussions/paper/law/114';
const QUESTION_POSTS = `/discussions/question/${QUESTION}/posts`;

// ---------------------------------------------------------------------------------------------
// The server this script starts, and nothing else.

let server: ChildProcess | null = null;
/** The contract test's vitest, while it runs, in its own process group too. */
let contract: ChildProcess | null = null;
let exited: string | null = null;
const output: string[] = [];

function logTail(lines = 40) {
  return output.join('').split('\n').slice(-lines).join('\n');
}

/** Free means nothing answers there: this script never stops what it did not start. */
function assertPortFree() {
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: PORT });
    socket.once('connect', () => {
      socket.destroy();
      reject(
        new Error(
          `Port ${PORT} is in use. This test starts its own server there and stops nothing it did not start: free the port first.`,
        ),
      );
    });
    socket.once('error', () => resolve());
  });
}

function startServer() {
  if (MODE === 'start' && !existsSync('.next/BUILD_ID')) {
    throw new Error(
      'SMOKE_MODE=start serves the last production build: run npm run build first',
    );
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    FIRESTORE_EMULATOR_HOST: firestoreHost,
    FIREBASE_AUTH_EMULATOR_HOST: authHost,
    FIREBASE_PROJECT_ID: PROJECT,
    // Empty, not absent: Next would otherwise take a key from .env.local. The emulator settings
    // come first anyway (src/server/cloud/admin.server.ts).
    FIREBASE_SERVICE_ACCOUNT_KEY: '',
    CLOUD_DAILY_READ_LIMIT: String(READ_LIMIT),
    CLOUD_DAILY_WRITE_LIMIT: String(WRITE_LIMIT),
    // Every request comes from 127.0.0.1; the per-IP brakes are not what this checks.
    CLOUD_IP_ANON_PER_MINUTE: '100000',
    CLOUD_IP_AUTH_PER_MINUTE: '100000',
    CLOUD_IP_DAILY_READ_LIMIT: '1000000',
    CLOUD_IP_DAILY_WRITE_LIMIT: '1000000',
    NEXT_TELEMETRY_DISABLED: '1',
  };
  // Next sets it for the mode it runs in.
  delete env.NODE_ENV;
  const command = MODE === 'dev' ? 'dev' : 'start';
  const child = spawn('npx', ['next', command, '-p', String(PORT), '-H', '127.0.0.1'], {
    cwd: process.cwd(),
    env: env as NodeJS.ProcessEnv,
    // Its own process group: npx, Next and Next's workers stop together.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server = child;
  const keep = (chunk: Buffer) => {
    output.push(chunk.toString());
    if (output.length > 2000) output.splice(0, output.length - 2000);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  child.once('exit', (code, signal) => {
    exited = signal ? `signal ${signal}` : `exit code ${code}`;
  });
  console.log(
    `[smoke] started next ${command} on ${ORIGIN} (process group ${child.pid})`,
  );
}

function groupAlive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Synchronous, for signal and exit handlers. */
function killGroupNow(child: ChildProcess | null, signal: NodeJS.Signals) {
  const pid = child?.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone already.
  }
}

function killServerNow(signal: NodeJS.Signals) {
  killGroupNow(server, signal);
}

async function stopServer() {
  const pid = server?.pid;
  if (pid === undefined) return;
  killServerNow('SIGTERM');
  for (let waited = 0; groupAlive(pid) && waited < 10_000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (groupAlive(pid)) killServerNow('SIGKILL');
  server = null;
  console.log(`[smoke] stopped the server (process group ${pid})`);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(signal, () => {
    killGroupNow(contract, 'SIGTERM');
    killServerNow('SIGTERM');
    process.exit(1);
  });
}
process.once('exit', () => {
  killGroupNow(contract, 'SIGKILL');
  killServerNow('SIGKILL');
});

/** Ready once the route answers a request without a token as it should: 401. */
async function waitForServer() {
  const deadline = Date.now() + 4 * MINUTE;
  while (Date.now() < deadline) {
    if (exited) {
      // Next allows one `next dev` per project folder, so an open `npm run dev` stops this one.
      const hint =
        MODE === 'dev'
          ? '\nWith npm run dev open, run npm run build, then SMOKE_MODE=start npm run test:api-smoke.'
          : '';
      throw new Error(
        `The Next server stopped before answering (${exited}):\n${logTail()}${hint}`,
      );
    }
    let response: Response;
    try {
      response = await fetch(`${ORIGIN}/api/cloud/sync/marker`, {
        signal: AbortSignal.timeout(2 * MINUTE),
      });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    const text = await response.text();
    if (response.status === 401) return;
    throw new Error(
      `The first answer was ${response.status}, not 401: ${text.slice(0, 300)}\n${logTail()}`,
    );
  }
  throw new Error(`The Next server did not answer within 4 minutes:\n${logTail()}`);
}

// ---------------------------------------------------------------------------------------------
// HTTP.

interface Answer {
  status: number;
  headers: Headers;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const spent = { reads: 0, writes: 0, requests: 0 };

async function call(
  method: string,
  path: string,
  { token, body }: { token?: string; body?: unknown } = {},
): Promise<Answer> {
  const url = `${ORIGIN}${path.startsWith('/api/') ? path : `/api/cloud${path}`}`;
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(MINUTE),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  // Every /api/cloud answer, error or not, says what it cost.
  const cost = /^reads=(\d+);writes=(\d+)$/.exec(
    response.headers.get('x-cloud-cost') ?? '',
  );
  assert.ok(cost, `${method} ${path} (${response.status}) carries X-Cloud-Cost`);
  spent.reads += Number(cost[1]);
  spent.writes += Number(cost[2]);
  spent.requests += 1;
  return { status: response.status, headers: response.headers, body: parsed };
}

function expectStatus(answer: Answer, status: number, what: string) {
  assert.equal(answer.status, status, `${what}: ${JSON.stringify(answer.body)}`);
}

function expectError(answer: Answer, status: number, code: string, what: string) {
  expectStatus(answer, status, what);
  assert.equal(answer.body?.error?.code, code, what);
}

const costOf = (answer: Answer) => answer.headers.get('x-cloud-cost');

function expectPrivate(answer: Answer, what: string) {
  assert.equal(answer.headers.get('cache-control'), 'private, no-store', what);
  assert.equal(answer.headers.get('vercel-cdn-cache-control'), null, what);
  assert.equal(answer.headers.get('vercel-cache-tag'), null, what);
}

function expectPublic(answer: Answer, cdn: string, tags: string, what: string) {
  assert.equal(
    answer.headers.get('cache-control'),
    'public, max-age=0, must-revalidate',
    what,
  );
  assert.equal(answer.headers.get('vercel-cdn-cache-control'), cdn, what);
  assert.equal(answer.headers.get('vercel-cache-tag'), tags, what);
}

async function check(name: string, run: () => Promise<void>) {
  await run();
  console.log(`[smoke] ✓ ${name}`);
}

/**
 * The contract test: the browser's own /api/cloud code (src/lib, the hooks and components that
 * call it), in vitest's jsdom, against this server. Its calls spend the same day's budget, so
 * what they cost joins this script's sums. 'budget-spent' runs the file that needs the day's
 * writes spent.
 */
async function runContract(phase: 'contract' | 'budget-spent') {
  const folder = mkdtempSync(join(tmpdir(), 'shaneweb-contract-'));
  const costFile = join(folder, 'cost.jsonl');
  try {
    const child = spawn(
      'npx',
      ['vitest', 'run', '--config', 'vitest.contract.config.ts'],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CONTRACT_ORIGIN: ORIGIN,
          CONTRACT_PHASE: phase,
          CONTRACT_COST_FILE: costFile,
          GCLOUD_PROJECT: PROJECT,
          FIRESTORE_EMULATOR_HOST: firestoreHost,
          FIREBASE_AUTH_EMULATOR_HOST: authHost,
        },
        // Its own group, which this script's signal and exit handlers stop with the server.
        detached: true,
        stdio: 'inherit',
      },
    );
    contract = child;
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (exitCode, signal) => resolve(signal ? -1 : exitCode));
    }).finally(() => {
      contract = null;
    });
    assert.equal(code, 0, `the contract test (${phase}) passes`);
    const lines = existsSync(costFile) ? readFileSync(costFile, 'utf8').split('\n') : [];
    for (const line of lines.filter((text) => text.trim())) {
      const cost = JSON.parse(line) as typeof spent;
      spent.requests += cost.requests;
      spent.reads += cost.reads;
      spent.writes += cost.writes;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Fixtures.

interface Account {
  uid: string;
  token: string;
}

/** An account in the Auth emulator; its ID token is what the browser would send. */
async function signUp(email: string): Promise<Account> {
  const response = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'smoke-password',
        returnSecureToken: true,
      }),
    },
  );
  const body = (await response.json()) as { idToken?: unknown; localId?: unknown };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(typeof body.idToken === 'string' && typeof body.localId === 'string');
  return { uid: body.localId, token: body.idToken };
}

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

const note = (updatedAt: string, content: string) => ({
  questionId: QUESTION,
  content,
  updatedAt,
});

const progress = (updatedAt: number, writer: string) => ({
  version: 1,
  payload: null,
  updatedAt,
  writer,
});

const ids = (docs: Array<{ id: string }>) => docs.map((doc) => doc.id);

// ---------------------------------------------------------------------------------------------
// The checks, in order: each builds on what the one before stored.

async function run(db: Firestore) {
  const a = await signUp('smoke-a@example.com');
  const b = await signUp('smoke-b@example.com');

  await check('the change marker needs a sign-in token', async () => {
    let answer = await call('GET', '/sync/marker');
    expectError(answer, 401, 'unauthenticated', 'no token');
    expectPrivate(answer, 'no token');
    answer = await call('GET', '/sync/marker', { token: 'not-a-token' });
    expectError(answer, 401, 'unauthenticated', 'a forged token');
    answer = await call('GET', '/sync/marker', { token: a.token });
    expectStatus(answer, 200, 'signed in');
    expectPrivate(answer, 'signed in');
    assert.deepEqual(answer.body, {
      marker: {
        attempts: null,
        notes: null,
        difficult: null,
        deletions: null,
        interface: null,
        progress: null,
      },
    });
    assert.equal(costOf(answer), 'reads=1;writes=0');
  });

  await check('作答紀錄 go up and come back, to their own account only', async () => {
    let answer = await call('POST', '/sync/attempts/push', {
      token: a.token,
      body: { attempts: [attempt('smoke-1'), attempt('smoke-2')] },
    });
    expectStatus(answer, 200, 'push');
    assert.deepEqual(answer.body.results, [
      { id: 'smoke-1', status: 'written' },
      { id: 'smoke-2', status: 'written' },
    ]);
    // The deletion log, two records and the marker.
    assert.equal(costOf(answer), 'reads=1;writes=3');
    answer = await call('POST', '/sync/attempts/pull', {
      token: a.token,
      body: { mode: 'since', after: 0 },
    });
    expectStatus(answer, 200, 'since pull');
    assert.deepEqual(ids(answer.body.docs), ['smoke-1', 'smoke-2']);
    assert.deepEqual(answer.body.docs[0].data, attempt('smoke-1'));
    assert.equal(typeof answer.body.docs[0].syncedAt, 'number');
    assert.equal(answer.body.nextCursor, null);
    answer = await call('POST', '/sync/attempts/pull', {
      token: a.token,
      body: { mode: 'all' },
    });
    assert.deepEqual(ids(answer.body.docs), ['smoke-1', 'smoke-2']);
    answer = await call('POST', '/sync/attempts/count', { token: a.token, body: {} });
    assert.deepEqual(answer.body, { count: 2 });
    answer = await call('POST', '/sync/attempts/pull', {
      token: b.token,
      body: { mode: 'since', after: 0 },
    });
    assert.deepEqual(answer.body.docs, [], 'the other account sees none of them');
    answer = await call('GET', '/sync/marker', { token: a.token });
    assert.equal(typeof answer.body.marker.attempts, 'number');
  });

  await check('筆記 keep their newest version, whoever sends last', async () => {
    const newer = note('2026-11-28T10:30:00.000Z', '煙霧測試：較新的筆記');
    let answer = await call('POST', '/sync/notes/push', {
      token: a.token,
      body: { notes: [newer] },
    });
    assert.deepEqual(answer.body.results, [{ questionId: QUESTION, status: 'written' }]);
    answer = await call('POST', '/sync/notes/push', {
      token: a.token,
      body: { notes: [note('2026-11-28T10:00:00.000Z', '煙霧測試：較舊的筆記')] },
    });
    assert.equal(answer.body.results[0].status, 'kept-newer');
    assert.deepEqual(answer.body.results[0].server.data, newer);
    assert.equal(costOf(answer), 'reads=1;writes=0');
    answer = await call('POST', '/sync/notes/push', {
      token: a.token,
      body: { notes: [newer] },
    });
    assert.deepEqual(answer.body.results, [{ questionId: QUESTION, status: 'written' }]);
    answer = await call('POST', '/sync/notes/pull', {
      token: a.token,
      body: { mode: 'since', after: 0 },
    });
    assert.deepEqual(
      answer.body.docs.map((doc: { data: unknown }) => doc.data),
      [newer],
    );
  });

  await check('難題標記 changes apply to the stored list', async () => {
    let answer = await call('POST', '/sync/difficult', {
      token: a.token,
      body: { changes: { [QUESTION]: true } },
    });
    expectStatus(answer, 200, 'apply');
    assert.deepEqual(answer.body.questionIds, [QUESTION]);
    answer = await call('GET', '/sync/difficult', { token: a.token });
    assert.equal(answer.body.exists, true);
    assert.equal(answer.body.valid, true);
    assert.deepEqual(answer.body.questionIds, [QUESTION]);
  });

  await check('a deletion is logged, and a copy sent again is refused', async () => {
    let answer = await call('POST', '/sync/attempts/delete', {
      token: a.token,
      body: { ids: ['smoke-1'] },
    });
    assert.deepEqual(answer.body, { deleted: ['smoke-1'] });
    assert.equal(costOf(answer), 'reads=1;writes=3');
    answer = await call('GET', '/sync/deletions', { token: a.token });
    assert.equal(answer.body.exists, true);
    assert.deepEqual(answer.body.attemptIds, ['smoke-1']);
    answer = await call('POST', '/sync/attempts/push', {
      token: a.token,
      body: { attempts: [attempt('smoke-1')] },
    });
    assert.deepEqual(answer.body.results, [{ id: 'smoke-1', status: 'deleted' }]);
    answer = await call('POST', '/sync/attempts/pull', {
      token: a.token,
      body: { mode: 'ids', ids: ['smoke-1', 'smoke-2'] },
    });
    assert.deepEqual(ids(answer.body.docs), ['smoke-2']);
  });

  await check('未完成作答進度 only moves forward (compare-and-set)', async () => {
    const kept = progress(2_000, 'smoke-phone');
    let answer = await call('POST', '/sync/progress', {
      token: a.token,
      body: { id: 'practice', record: kept },
    });
    assert.deepEqual(answer.body, { record: kept, written: true });
    answer = await call('POST', '/sync/progress', {
      token: a.token,
      body: { id: 'practice', record: progress(1_000, 'smoke-laptop') },
    });
    assert.deepEqual(answer.body, { record: kept, written: false });
    answer = await call('GET', '/sync/progress', { token: a.token });
    assert.deepEqual(ids(answer.body.records), ['practice']);
    assert.deepEqual(answer.body.records[0].data, kept);
    assert.equal(answer.body.nextCursor, null);
  });

  await check('介面偏好 are stored whole and read back', async () => {
    const preferences = {
      mode: 'dark',
      customPalettes: {},
      questionFontSize: 18,
      optionFontSize: 16,
    };
    let answer = await call('PUT', '/sync/interface', {
      token: a.token,
      body: { preferences },
    });
    expectStatus(answer, 200, 'put');
    assert.equal(costOf(answer), 'reads=0;writes=2');
    answer = await call('GET', '/sync/interface', { token: a.token });
    assert.equal(answer.body.exists, true);
    assert.deepEqual(
      { ...answer.body.data, updatedAt: null },
      { ...preferences, updatedAt: null },
    );
    answer = await call('GET', '/sync/marker', { token: a.token });
    for (const [kind, at] of Object.entries(answer.body.marker)) {
      assert.equal(typeof at, 'number', `the marker moved for ${kind}`);
    }
  });

  let postId = '';
  let sharedId = '';
  let replyId = '';
  await check(
    '討論區: post, share, edit, reply, like, report, each by its own author',
    async () => {
      let answer = await call('POST', '/discussions/posts', {
        token: a.token,
        body: { questionId: QUESTION, type: 'question', content: '煙霧測試：A 的提問' },
      });
      expectStatus(answer, 200, 'post');
      postId = answer.body.post.id;
      assert.equal(answer.body.post.authorId, a.uid);
      expectPrivate(answer, 'a write');

      answer = await call('POST', '/discussions/share', {
        token: b.token,
        body: { questionId: QUESTION, content: '煙霧測試：B 的詳解' },
      });
      expectStatus(answer, 200, 'share');
      assert.equal(answer.body.created, true);
      assert.equal(answer.body.post.type, 'explanation');
      sharedId = answer.body.post.id;

      answer = await call('PATCH', `/discussions/posts/${postId}`, {
        token: b.token,
        body: { content: '煙霧測試：B 改 A 的投稿' },
      });
      expectError(answer, 403, 'permission-denied', "B edits A's post");
      assert.equal(answer.body.error.message, '只能修改自己的投稿。');
      answer = await call('DELETE', `/discussions/posts/${postId}`, { token: b.token });
      expectError(answer, 403, 'permission-denied', "B deletes A's post");
      answer = await call('PATCH', `/discussions/posts/${postId}`, {
        token: a.token,
        body: { content: '煙霧測試：A 改過的提問' },
      });
      expectStatus(answer, 200, 'A edits');
      assert.equal(answer.body.post.content, '煙霧測試：A 改過的提問');

      answer = await call('POST', `/discussions/posts/${postId}/replies`, {
        token: b.token,
        body: { content: '煙霧測試：B 的回覆' },
      });
      expectStatus(answer, 200, 'reply');
      replyId = answer.body.reply.id;
      answer = await call('DELETE', `/discussions/posts/${postId}/replies/${replyId}`, {
        token: a.token,
      });
      expectError(answer, 403, 'permission-denied', "A deletes B's reply");
      answer = await call('PUT', `/discussions/posts/${postId}/like`, { token: a.token });
      assert.deepEqual(answer.body, { liked: true });
      answer = await call('PUT', `/discussions/posts/${postId}/report`, {
        token: b.token,
      });
      assert.deepEqual(answer.body, { reported: true });
      answer = await call('POST', '/discussions/my-reports', {
        token: b.token,
        body: { postIds: [postId, sharedId] },
      });
      assert.deepEqual(answer.body, { reportedPostIds: [postId] });
      answer = await call('POST', '/discussions/my-reports', {
        token: a.token,
        body: { postIds: [postId], includeLikes: true },
      });
      assert.deepEqual(answer.body, { reportedPostIds: [], likedPostIds: [postId] });
    },
  );

  await check('討論區 reads are public CDN copies, one spelling each', async () => {
    let answer = await call('GET', PAPER);
    expectStatus(answer, 200, 'paper');
    expectPublic(
      answer,
      'max-age=60, stale-while-revalidate=300',
      'cloud-paper-law-114',
      'paper',
    );
    const contents = Object.fromEntries(
      answer.body.posts.map((post: { id: string; content: string }) => [
        post.id,
        post.content,
      ]),
    );
    assert.equal(contents[postId], '煙霧測試：A 改過的提問');
    assert.equal(answer.body.posts.length, 2);
    assert.deepEqual(answer.body.questionIds, [QUESTION]);

    answer = await call('GET', QUESTION_POSTS);
    expectStatus(answer, 200, 'question posts');
    assert.deepEqual(ids(answer.body.posts).sort(), [postId, sharedId].sort());
    const reactions = `${QUESTION_POSTS}/${postId}/reactions`;
    answer = await call('GET', reactions);
    expectStatus(answer, 200, 'reactions');
    // The question's tag alone: a post elsewhere in the paper changes nothing here.
    expectPublic(
      answer,
      'max-age=60, stale-while-revalidate=300',
      `cloud-question-${QUESTION}`,
      'reactions',
    );
    assert.deepEqual(ids(answer.body.replies), [replyId]);
    assert.equal(answer.body.likes, 1);
    assert.equal(answer.body.likedBy, undefined);
    assert.equal(answer.body.nextCursor, null);

    for (const path of [`${PAPER}?fresh=1`, `${reactions}?x=1`]) {
      answer = await call('GET', path);
      expectError(answer, 400, 'invalid-argument', path);
      assert.equal(answer.body.error.reason, 'query-string', path);
      assert.equal(costOf(answer), 'reads=0;writes=0', `${path} reads nothing`);
      expectPrivate(answer, path);
    }
  });

  await check('公告: lists cached per stage, receipts counted once', async () => {
    const now = Date.now();
    await db.doc('pushMessages/smoke-live').set({
      message: '煙霧測試：正式公告',
      status: 'live',
      expiresAt: Timestamp.fromMillis(now + 20 * MINUTE),
    });
    await db.doc('pushMessages/smoke-test').set({
      message: '煙霧測試：測試公告',
      status: 'test',
      expiresAt: Timestamp.fromMillis(now + 10 * MINUTE),
    });
    let answer = await call('GET', '/announcements');
    expectStatus(answer, 200, 'live list');
    expectPublic(
      answer,
      'max-age=300, stale-while-revalidate=60',
      'cloud-announcements',
      'live',
    );
    assert.deepEqual(answer.body.messages, [
      {
        id: 'smoke-live',
        status: 'live',
        message: '煙霧測試：正式公告',
        expiresAt: now + 20 * MINUTE,
      },
    ]);
    answer = await call('GET', '/announcements/test');
    expectPublic(
      answer,
      'max-age=30, stale-while-revalidate=30',
      'cloud-announcements',
      'test',
    );
    assert.deepEqual(ids(answer.body.messages), ['smoke-test', 'smoke-live']);

    const receiptId = `live_${randomUUID()}`;
    const report = (read: boolean, status = 'live', id = receiptId) =>
      call('POST', '/announcements/receipt', {
        body: { messageId: 'smoke-live', status, receiptId: id, read },
      });
    answer = await report(false);
    expectStatus(answer, 200, 'delivered');
    expectPrivate(answer, 'receipt');
    assert.deepEqual(answer.body, { delivered: true, read: false, alreadyRead: false });
    assert.equal(costOf(answer), 'reads=2;writes=2');
    answer = await report(true);
    assert.deepEqual(answer.body, { delivered: false, read: true, alreadyRead: true });
    answer = await report(true);
    assert.deepEqual(answer.body, { delivered: false, read: false, alreadyRead: true });
    answer = await report(false, 'test', `test_${randomUUID()}`);
    expectError(answer, 404, 'not-found', 'a receipt for another stage');
    const stats = (await db.doc('pushMessages/smoke-live/stats/live').get()).data();
    assert.deepEqual(stats, { delivered: 1, read: 1, lastReceiptId: receiptId });
  });

  await check('cached GETs answer one spelling only, before any read', async () => {
    const cases: Array<[string, number]> = [
      ['/api/cloud/announcements?nxtPbust=1', 400],
      ['/api/cloud/announcements?nxtPpath=x', 400],
      ['/api/cloud/%61nnouncements', 400],
      ['/api/cloud/announcements', 200],
    ];
    const seen: string[] = [];
    for (const [path, expected] of cases) {
      const answer = await call('GET', path);
      const reason = answer.body?.error?.reason;
      console.log(
        `[smoke]   GET ${path} → ${answer.status}${reason ? ` (${reason})` : ''}, ${costOf(answer)}`,
      );
      if (path.includes('nxtPpath') && answer.status === 200) {
        throw new Error(
          `GET ${path} answered 200 on next ${MODE}: a query string reached the cached announcements. ` +
            'The owner needs the Vercel WAF rule that denies every query string on /api/cloud/* before this goes live.',
        );
      }
      if (answer.status !== expected) {
        seen.push(`${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
        continue;
      }
      if (expected === 400) {
        assert.equal(answer.body.error.code, 'invalid-argument', path);
        assert.equal(costOf(answer), 'reads=0;writes=0', `${path} reads nothing`);
        expectPrivate(answer, path);
      }
    }
    assert.deepEqual(seen, [], 'every spelling answered as expected');
  });

  // After the checks above, which count announcements and posts of their own.
  await check(
    "the browser's own request code agrees with every route (contract test)",
    () => runContract('contract'),
  );

  const flow = { ...spent };
  console.log(
    `[smoke]   the checks so far: ${flow.requests} requests, ${flow.reads} reads, ${flow.writes} writes counted`,
  );

  await check(
    'a spent daily budget answers 503 daily-budget with Retry-After',
    async () => {
      // The next Pacific midnight, read on both sides of the requests in case one passes.
      const resets = [nextUsageReset(new Date()).getTime()];
      let refused: Answer | null = null;
      // Each atomic upload needs 25 document writes plus one marker write.
      for (let round = 0; round < 150 && !refused; round += 1) {
        const answer = await call('POST', '/sync/attempts/push', {
          token: a.token,
          body: {
            attempts: Array.from({ length: 25 }, (_, index) =>
              attempt(`budget-${round}-${index}`),
            ),
          },
        });
        if (answer.status === 503) refused = answer;
        else expectStatus(answer, 200, `budget round ${round}`);
      }
      assert.ok(refused, 'the remaining daily budget cannot cover another 26-write transaction');
      assert.equal(refused.body.error.reason, 'daily-budget');
      // Requests without an account lease a pool of their own, a fifth of each limit
      // (anonymousLimits), which may still hold writes it leased: 公告回條 spend it too.
      let receiptRefused: Answer | null = null;
      for (let round = 0; round < 400 && !receiptRefused; round += 1) {
        const answer = await call('POST', '/announcements/receipt', {
          body: {
            messageId: 'smoke-live',
            status: 'live',
            receiptId: `live_${randomUUID()}`,
            read: false,
          },
        });
        if (answer.status === 503) receiptRefused = answer;
        else expectStatus(answer, 200, `receipt round ${round}`);
      }
      assert.ok(receiptRefused, 'the anonymous share of the writes ran out');
      expectError(receiptRefused, 503, 'resource-exhausted', 'receipts spent');
      // Its own reason, so a refused public request never pauses the signed-in ones.
      assert.equal(receiptRefused.body.error.reason, 'anonymous-budget');
      // A refused 26-write transaction can leave up to 25 already-leased units in
      // this instance. A two-write operation should use those units until it too is refused.
      let smallRefused: Answer | null = null;
      for (let round = 0; round < 13 && !smallRefused; round++) {
        const answer = await call('PUT', '/sync/interface', {
          token: a.token,
          body: {
            preferences: {
              mode: 'light',
              customPalettes: {},
              questionFontSize: 16,
              optionFontSize: 16,
            },
          },
        });
        if (answer.status === 503) smallRefused = answer;
        else {
          expectStatus(answer, 200, 'spend the remaining writes');
          assert.equal(costOf(answer), 'reads=0;writes=2');
        }
      }
      assert.ok(smallRefused, 'the remaining daily budget cannot cover two writes');
      for (const answer of [refused, smallRefused]) {
        expectError(answer, 503, 'resource-exhausted', 'spent');
        assert.equal(answer.body.error.reason, 'daily-budget');
        const { retryAt } = answer.body.error;
        resets.push(nextUsageReset(new Date()).getTime());
        assert.ok(
          resets.includes(retryAt),
          `retryAt ${retryAt} is the next Pacific midnight (${resets.join(' or ')})`,
        );
        const retryAfter = Number(answer.headers.get('retry-after'));
        assert.ok(
          Number.isInteger(retryAfter) && retryAfter > 0,
          'Retry-After in seconds',
        );
        assert.ok(
          Math.abs(retryAfter - (retryAt - Date.now()) / 1000) < 120,
          'Retry-After says the same time as retryAt',
        );
        expectPrivate(answer, 'spent');
      }
      console.log(
        `[smoke]   refused with Retry-After ${refused.headers.get('retry-after')} s (${new Date(refused.body.error.retryAt).toISOString()})`,
      );
      // The writes are spent for operations, but the last 1% stays for leases to record their
      // own cost (leaseReserve): what only reads keeps working, with or without leased reads.
      const marker = await call('GET', '/sync/marker', { token: a.token });
      expectStatus(marker, 200, 'a read after the writes ran out');
      // The hard cap itself: use ≤ granted ≤ limit. Each lease also recorded its own cost
      // (LEASE_COST; reads once per attempt), which no request could spend.
      const day = (await db.doc(`usageLedger/${usageDay(new Date())}`).get()).data();
      assert.ok(day, "the day's ledger exists");
      console.log(
        `[smoke]   ledger: ${day.reads}/${READ_LIMIT} reads, ${day.writes}/${WRITE_LIMIT} writes granted in ${day.leases} leases; requests used ${spent.reads} reads, ${spent.writes} writes`,
      );
      assert.ok(day.writes <= WRITE_LIMIT, 'granted writes stay within the limit');
      assert.ok(day.reads <= READ_LIMIT, 'granted reads stay within the limit');
      assert.ok(
        spent.writes <= day.writes - day.leases * LEASE_COST.writes,
        'the writes used stay within the writes granted',
      );
      assert.ok(
        spent.reads <= day.reads - day.leases * LEASE_COST.reads,
        'the reads used stay within the reads granted',
      );
    },
  );

  await check(
    'the browser waits out the spent budget, and reads go on (contract test)',
    () => runContract('budget-spent'),
  );
}

async function main() {
  console.log(
    `[smoke] next ${MODE}; project ${PROJECT}; Firestore ${firestoreHost}; Auth ${authHost}`,
  );
  const app = initializeApp({ projectId: PROJECT }, 'smoke-checks');
  try {
    await assertPortFree();
    startServer();
    await waitForServer();
    await run(getFirestore(app));
    console.log(`[smoke] all checks passed on next ${MODE} (${spent.requests} requests)`);
  } catch (error) {
    process.exitCode = 1;
    console.error(
      '[smoke] FAILED:',
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    if (server) console.error(`[smoke] last server output:\n${logTail(60)}`);
  } finally {
    await stopServer();
    await deleteApp(app);
  }
}

void main();
