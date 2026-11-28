/**
 * The two things the contract test puts in place of a real browser, and nothing more:
 * - who is signed in: getFirebaseServices() hands out a services object whose
 *   auth.currentUser.getIdToken() gives the Auth-emulator account's real ID token (a forced
 *   refresh gets a new one from the emulator), and the cloud-sync context names the same user;
 * - fetch: a relative /api/cloud/... address is sent to the Next server's origin, with the
 *   same init, untouched. Anything else fails, so a stray request shows up in the test (the
 *   test's own calls to the emulators use the Admin SDK and nodeFetch, not this).
 * Every /api/cloud call is logged with what it sent and what it cost.
 */
import type { FirebaseServices } from '@/lib/firebase-client';
import {
  ORIGIN,
  countCost,
  nodeFetch,
  refreshIdToken,
  type Account,
} from './environment';

let current: Account | null = null;
/** One user object per account, so the hooks see the same user on every render. */
const contextUsers = new Map<string, { uid: string }>();

export function signInAs(account: Account | null) {
  current = account;
}

/** What getFirebaseServices() returns while the test runs. */
export function contractServices(): FirebaseServices {
  const auth = {
    get currentUser() {
      const account = current;
      if (!account) return null;
      return {
        uid: account.uid,
        getIdToken: async (forceRefresh?: boolean) =>
          forceRefresh ? refreshIdToken(account) : account.idToken,
      };
    },
  };
  return { app: {}, auth } as unknown as FirebaseServices;
}

/** What useCloudSync() / useOptionalCloudSync() give the hooks: the signed-in user. */
export function contractCloudContext() {
  const account = current;
  if (!account) return null;
  let user = contextUsers.get(account.uid);
  if (!user) {
    user = { uid: account.uid };
    contextUsers.set(account.uid, user);
  }
  return { user, signIn: async () => undefined };
}

export interface SentCall {
  method: string;
  /** After /api/cloud. */
  path: string;
  body: unknown;
  authorization: string | null;
  keepalive: boolean;
  status: number;
  cost: string | null;
}

/** Calls whose answer arrived, in that order. */
export const sentCalls: SentCall[] = [];
/** Every call as it starts, 'METHOD path': one still on its way counts too. */
export const startedCalls: string[] = [];

function hrefOf(input: RequestInfo | URL) {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

export async function contractFetch(input: RequestInfo | URL, init?: RequestInit) {
  const href = hrefOf(input);
  if (!href.startsWith('/api/cloud/')) {
    throw new TypeError(`The contract test lets no browser code fetch ${href}`);
  }
  startedCalls.push(
    `${(init?.method ?? 'GET').toUpperCase()} ${href.slice('/api/cloud'.length)}`,
  );
  const response = await nodeFetch(new URL(href, ORIGIN), init);
  const cost = response.headers.get('X-Cloud-Cost');
  countCost(cost);
  sentCalls.push({
    method: (init?.method ?? 'GET').toUpperCase(),
    path: href.slice('/api/cloud'.length),
    body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    authorization: new Headers(init?.headers).get('Authorization'),
    keepalive: init?.keepalive === true,
    status: response.status,
    cost,
  });
  return response;
}

/** The calls to `method path` so far. */
export function callsTo(method: string, path: string | RegExp) {
  return sentCalls.filter(
    (call) =>
      call.method === method &&
      (typeof path === 'string' ? call.path === path : path.test(call.path)),
  );
}
