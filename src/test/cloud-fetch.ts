import { vi } from 'vitest';
import { FULL_READ_REASON_HEADER } from '@/lib/sync-read-reasons';

/**
 * fetch for browser tests of /api/cloud callers: every call is recorded and waits until the
 * test answers it, as the old listener tests decided when each snapshot arrived. Anything that
 * is not an /api/cloud call fails, so a stray request shows up in the test.
 */

export interface CloudCall {
  method: string;
  /** After /api/cloud, query string included. */
  path: string;
  body: unknown;
  /** The Authorization header as sent, or null. */
  authorization: string | null;
  /** A full read's reason header, when one was sent. */
  readReason?: string;
}

interface Waiting extends CloudCall {
  resolve(response: unknown): void;
  reject(reason: unknown): void;
}

export interface CloudErrorAnswer {
  code: string;
  message?: string;
  reason?: string;
  retryAt?: number;
}

/** Lets every promise callback that is due run, without moving a fake clock. */
export async function settleCloud() {
  for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
}

/** What cloudFetch reads of a response; resolving through microtasks only. */
function answerOf(status: number, body: unknown) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: () => Promise.resolve(text),
  };
}

export function stubCloudFetch() {
  const calls: CloudCall[] = [];
  const waiting: Waiting[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const href =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'http://localhost');
    if (!url.pathname.startsWith('/api/cloud/')) {
      return Promise.reject(new TypeError(`Unexpected fetch of ${url.pathname}`));
    }
    const headers = new Headers(init.headers);
    const call: CloudCall = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname.slice('/api/cloud'.length) + url.search,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      authorization: headers.get('Authorization'),
      // Undefined when absent, which toEqual takes as left out.
      readReason: headers.get(FULL_READ_REASON_HEADER) ?? undefined,
    };
    calls.push(call);
    return new Promise((resolve, reject) => {
      const entry: Waiting = { ...call, resolve, reject };
      waiting.push(entry);
      init.signal?.addEventListener(
        'abort',
        () => {
          const index = waiting.indexOf(entry);
          if (index !== -1) waiting.splice(index, 1);
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        },
        { once: true },
      );
    });
  });
  vi.stubGlobal('fetch', fetchMock);

  const matches = (entry: CloudCall, method: string, path: string | RegExp) =>
    entry.method === method &&
    (typeof path === 'string' ? entry.path === path : path.test(entry.path));

  function take(method: string, path: string | RegExp) {
    const index = waiting.findIndex((entry) => matches(entry, method, path));
    if (index === -1) {
      throw new Error(
        `No ${method} ${String(path)} is waiting; waiting: ${
          waiting.map((entry) => `${entry.method} ${entry.path}`).join(', ') || 'nothing'
        }`,
      );
    }
    return waiting.splice(index, 1)[0];
  }

  return {
    calls,
    /** The calls to `method path` so far. */
    callsTo: (method: string, path: string | RegExp) =>
      calls.filter((call) => matches(call, method, path)),
    /** The calls still waiting, as 'METHOD path', oldest first. */
    waiting: () => waiting.map((entry) => `${entry.method} ${entry.path}`),
    /** Answers the oldest waiting call to `method path` with JSON, and lets it land. */
    async answer(method: string, path: string | RegExp, body: unknown, status = 200) {
      take(method, path).resolve(answerOf(status, body));
      await settleCloud();
    },
    /** Fails it as the API does: { error: { code, message, reason?, retryAt? } }. */
    async fail(
      method: string,
      path: string | RegExp,
      status: number,
      error: CloudErrorAnswer,
    ) {
      take(method, path).resolve(
        answerOf(status, { error: { message: 'Cloud error', ...error } }),
      );
      await settleCloud();
    },
    /** Fails it as a dropped connection does. */
    async drop(method: string, path: string | RegExp) {
      take(method, path).reject(new TypeError('Failed to fetch'));
      await settleCloud();
    },
  };
}

export type CloudFetchStub = ReturnType<typeof stubCloudFetch>;
