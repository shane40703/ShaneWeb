/**
 * What the contract test runs against, from scripts/test-api-smoke.ts: its Next server
 * (CONTRACT_ORIGIN) and the emulators it runs under. Accounts come from the Auth emulator, as a
 * Google sign-in would; documents are read back with the Admin SDK, straight from the
 * Firestore emulator and past the routes, to see what the server really stored.
 */
import { appendFileSync } from 'node:fs';
import { deleteApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

const LOCAL_HOST = /^(127\.0\.0\.1|localhost):\d+$/;
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)$/;

function required(name: string, pattern: RegExp) {
  const value = process.env[name]?.trim() ?? '';
  if (!pattern.test(value)) {
    throw new Error(
      `The contract test runs inside npm run test:api-smoke, which sets ${name}; got '${value}'.`,
    );
  }
  return value;
}

export const ORIGIN = required('CONTRACT_ORIGIN', LOCAL_ORIGIN);
// The owner's own dev server lives on 3000: never send it anything.
if (LOCAL_ORIGIN.exec(ORIGIN)?.[2] === '3000') {
  throw new Error('The contract test never talks to port 3000');
}
export const FIRESTORE_HOST = required('FIRESTORE_EMULATOR_HOST', LOCAL_HOST);
export const AUTH_HOST = required('FIREBASE_AUTH_EMULATOR_HOST', LOCAL_HOST);
export const PROJECT = required('GCLOUD_PROJECT', /^demo-[a-z0-9-]+$/);

// ---------------------------------------------------------------------------------------------
// Accounts.

export interface Account {
  name: string;
  uid: string;
  idToken: string;
  refreshToken: string;
}

/** The fetch this process had before the test replaced it for the browser code. */
export const nodeFetch: typeof fetch = globalThis.fetch.bind(globalThis);

async function authCall(path: string, init: RequestInit) {
  const response = await nodeFetch(`http://${AUTH_HOST}/${path}`, init);
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Auth emulator ${path}: ${JSON.stringify(body)}`);
  return body;
}

let accounts = 0;

/** A new account in the Auth emulator, signed in: its ID token is what the browser sends. */
export async function signUp(name: string): Promise<Account> {
  accounts += 1;
  const body = await authCall(
    'identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: `contract-${name}-${Date.now()}-${accounts}@example.com`,
        password: 'contract-password',
        returnSecureToken: true,
      }),
    },
  );
  const { idToken, refreshToken, localId } = body;
  if (
    typeof idToken !== 'string' ||
    typeof refreshToken !== 'string' ||
    typeof localId !== 'string'
  ) {
    throw new Error(`Auth emulator sign-up answered ${JSON.stringify(body)}`);
  }
  return { name, uid: localId, idToken, refreshToken };
}

/** getIdToken(true): a new ID token from the account's refresh token, as Firebase Auth gets one. */
export async function refreshIdToken(account: Account) {
  const body = await authCall('securetoken.googleapis.com/v1/token?key=demo-api-key', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: account.refreshToken,
    }).toString(),
  });
  if (typeof body.id_token !== 'string' || typeof body.refresh_token !== 'string') {
    throw new Error(`Auth emulator refresh answered ${JSON.stringify(body)}`);
  }
  account.idToken = body.id_token;
  account.refreshToken = body.refresh_token;
  return account.idToken;
}

// ---------------------------------------------------------------------------------------------
// The Firestore emulator, read and seeded directly (no route, no ledger).

let app: App | null = null;

export function adminDb(): Firestore {
  app ??= initializeApp({ projectId: PROJECT }, `contract-${process.pid}-${Date.now()}`);
  return getFirestore(app);
}

export async function closeAdmin() {
  await Promise.all(
    getApps()
      .filter((candidate) => candidate.name.startsWith('contract-'))
      .map((candidate) => deleteApp(candidate)),
  );
  app = null;
}

// ---------------------------------------------------------------------------------------------
// What the browser's calls cost, for the smoke script's own sums of the day's budget.

export const spent = { requests: 0, reads: 0, writes: 0 };

export function countCost(header: string | null) {
  spent.requests += 1;
  const cost = /^reads=(\d+);writes=(\d+)$/.exec(header ?? '');
  if (!cost) return false;
  spent.reads += Number(cost[1]);
  spent.writes += Number(cost[2]);
  return true;
}

/** One line per test file; the smoke script adds them up. */
export function reportCost(file: string) {
  const target = process.env.CONTRACT_COST_FILE?.trim();
  if (!target) return;
  appendFileSync(target, `${JSON.stringify({ file, ...spent })}\n`);
}
