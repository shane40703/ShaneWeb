import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firestoreErrorCode } from '@/lib/firestore-error-code';
import { listenRetryDelay } from '@/lib/listen-retry';

const firebase = vi.hoisted(() => ({
  services: null as null | {
    auth: { currentUser: null | { uid: string; getIdToken: ReturnType<typeof vi.fn> } };
  },
  debug: false,
}));
vi.mock('@/lib/firebase-client', () => ({
  getFirebaseServices: () => firebase.services,
  firestoreDebugRequested: () => firebase.debug,
}));

import { CloudApiError, cloudFetch, isCloudPaused } from './cloud-api';

const fetchMock = vi.fn<typeof fetch>();

function signIn() {
  const getIdToken = vi.fn(async (force?: boolean) =>
    force ? 'fresh-token' : 'cached-token',
  );
  firebase.services = { auth: { currentUser: { uid: 'user-1', getIdToken } } };
  return getIdToken;
}

/** A Response body can be read only once, so every call gets its own copy. */
function respondAlways(make: Response) {
  const status = make.status;
  const headers = Object.fromEntries(make.headers.entries());
  const body = make.text();
  fetchMock.mockImplementation(async () => new Response(await body, { status, headers }));
}

function answer(status: number, body?: unknown, headers: Record<string, string> = {}) {
  const text =
    body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers });
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(CloudApiError);
  return error as CloudApiError;
}

beforeEach(() => {
  firebase.services = { auth: { currentUser: null } };
  firebase.debug = false;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('cloudFetch', () => {
  it('fetches nothing where Firebase does not run (tests, Storybook, local-only, crawlers)', async () => {
    firebase.services = null;
    const error = await failure(cloudFetch('/announcements'));
    expect(error).toMatchObject({
      code: 'failed-precondition',
      reason: 'not-configured',
      status: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends public GETs without a token and lets them revalidate against the CDN', async () => {
    respondAlways(answer(200, { messages: [] }));
    await expect(cloudFetch('/announcements')).resolves.toEqual({ messages: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/cloud/announcements');
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
    expect(init?.cache).toBeUndefined();
    expect(init?.headers).toEqual({});
  });

  it('sends the ID token and a JSON body, never cached', async () => {
    const getIdToken = signIn();
    respondAlways(answer(200, { ok: true }));
    await cloudFetch('/sync/attempts/push', {
      method: 'post',
      auth: true,
      body: { attempts: [] },
      keepalive: true,
    });
    const [, init] = fetchMock.mock.calls[0];
    expect(getIdToken).toHaveBeenCalledWith(false);
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      keepalive: true,
      body: '{"attempts":[]}',
      headers: {
        Authorization: 'Bearer cached-token',
        'Content-Type': 'application/json',
      },
    });
  });

  it('refuses authenticated calls while signed out, without fetching', async () => {
    const error = await failure(cloudFetch('/sync/marker', { auth: true }));
    expect(error.code).toBe('unauthenticated');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes the token once after a 401, then gives up', async () => {
    const getIdToken = signIn();
    fetchMock.mockResolvedValueOnce(
      answer(401, { error: { code: 'unauthenticated', message: 'expired' } }),
    );
    fetchMock.mockResolvedValueOnce(answer(200, { marker: {} }));
    await expect(cloudFetch('/sync/marker', { auth: true })).resolves.toEqual({
      marker: {},
    });
    expect(getIdToken.mock.calls).toEqual([[false], [true]]);
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({
      Authorization: 'Bearer fresh-token',
    });

    respondAlways(
      answer(401, { error: { code: 'unauthenticated', message: 'expired' } }),
    );
    const error = await failure(cloudFetch('/sync/marker', { auth: true }));
    expect(error).toMatchObject({ code: 'unauthenticated', status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('keeps a private request with the account that started it, including on retry', async () => {
    signIn();
    const secondToken = vi.fn();
    fetchMock.mockImplementationOnce(async () => {
      firebase.services!.auth.currentUser = { uid: 'user-2', getIdToken: secondToken };
      return answer(401);
    });
    const error = await failure(cloudFetch('/sync/notes/push', {
      auth: true, method: 'POST', body: { notes: [] },
    }));
    expect(error.code).toBe('unauthenticated');
    expect(secondToken).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never retries a 401 of a call without a token', async () => {
    respondAlways(answer(401));
    expect(
      (await failure(cloudFetch('/announcements/receipt', { method: 'POST', body: {} })))
        .code,
    ).toBe('unauthenticated');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats a token refresh that fails offline as a network failure', async () => {
    const getIdToken = signIn();
    getIdToken.mockRejectedValue(
      Object.assign(new Error('offline'), { code: 'auth/network-request-failed' }),
    );
    expect(await failure(cloudFetch('/sync/marker', { auth: true }))).toMatchObject({
      code: 'unavailable',
      network: true,
    });
    getIdToken.mockRejectedValue(
      Object.assign(new Error('gone'), { code: 'auth/user-token-expired' }),
    );
    expect(await failure(cloudFetch('/sync/marker', { auth: true }))).toMatchObject({
      code: 'unauthenticated',
      network: false,
    });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(await failure(cloudFetch('/sync/marker', { auth: true }))).toMatchObject({
      code: 'unavailable',
      network: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a failed network request to unavailable and a slow one to deadline-exceeded', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await failure(cloudFetch('/announcements'))).toMatchObject({
      code: 'unavailable',
      network: true,
      status: 0,
    });

    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );
    expect(await failure(cloudFetch('/announcements', { timeoutMs: 10 }))).toMatchObject({
      code: 'deadline-exceeded',
      network: true,
      status: 0,
    });
  });

  it('waits 20 s for a read and 40 s for a write, past the function’s own 30 s', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          }),
      );
      const settled = (promise: Promise<unknown>) => {
        const state = { done: false };
        promise.then(
          () => (state.done = true),
          () => (state.done = true),
        );
        return state;
      };
      const read = settled(cloudFetch('/announcements'));
      const write = settled(
        cloudFetch('/announcements/receipt', { method: 'POST', body: {} }),
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(read.done).toBe(true);
      expect(write.done).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(write.done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a cancel by the caller as cancelled', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );
    const controller = new AbortController();
    const pending = cloudFetch('/announcements', { signal: controller.signal });
    controller.abort();
    expect(await failure(pending)).toMatchObject({ code: 'cancelled', network: false });
    expect(
      (await failure(cloudFetch('/announcements', { signal: controller.signal }))).code,
    ).toBe('cancelled');
  });

  it('keeps the server code, reason and retryAt of a JSON error', async () => {
    fetchMock.mockResolvedValueOnce(
      answer(503, {
        error: {
          code: 'resource-exhausted',
          message: 'Spent',
          reason: 'daily-budget',
          retryAt: 1_795_939_200_000,
        },
      }),
    );
    expect(await failure(cloudFetch('/sync/marker'))).toMatchObject({
      code: 'resource-exhausted',
      reason: 'daily-budget',
      retryAt: 1_795_939_200_000,
      status: 503,
      message: 'Spent',
    });
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValueOnce(
      answer(
        429,
        {
          error: {
            code: 'resource-exhausted',
            message: 'Slow down',
            reason: 'rate-limited',
          },
        },
        { 'Retry-After': '30' },
      ),
    );
    expect(await failure(cloudFetch('/sync/marker'))).toMatchObject({
      reason: 'rate-limited',
      retryAt: 1_030_000,
    });
  });

  it('turns not-configured into a permanent failed-precondition', async () => {
    respondAlways(
      answer(503, {
        error: { code: 'unavailable', message: 'No key', reason: 'not-configured' },
      }),
    );
    const error = await failure(cloudFetch('/sync/marker'));
    expect(error).toMatchObject({
      code: 'failed-precondition',
      reason: 'not-configured',
    });
    expect(listenRetryDelay(error, 0, { base: 60_000, max: 1_800_000 })).toBeNull();
  });

  it.each([
    [400, 'invalid-argument'],
    [401, 'unauthenticated'],
    [403, 'permission-denied'],
    [404, 'not-found'],
    [405, 'invalid-argument'],
    [408, 'deadline-exceeded'],
    [409, 'aborted'],
    [412, 'failed-precondition'],
    [413, 'invalid-argument'],
    [429, 'resource-exhausted'],
    [500, 'unavailable'],
    [502, 'unavailable'],
    [504, 'unavailable'],
  ])('judges a %i without a JSON body as %s', async (status, code) => {
    respondAlways(answer(status, 'Body exceeded 2mb limit'));
    expect(await failure(cloudFetch('/announcements'))).toMatchObject({
      code,
      status,
      network: false,
    });
  });

  it('ignores codes outside the Firestore vocabulary', async () => {
    respondAlways(answer(403, { error: { code: 'EVIL', message: 'x' } }));
    expect((await failure(cloudFetch('/announcements'))).code).toBe('permission-denied');
  });

  it('returns undefined for an empty answer and fails softly on an unreadable one', async () => {
    fetchMock.mockResolvedValueOnce(answer(204));
    await expect(
      cloudFetch('/discussions/posts/a', { method: 'DELETE', auth: false }),
    ).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(answer(200, '<html>captive portal</html>'));
    expect(await failure(cloudFetch('/announcements'))).toMatchObject({
      code: 'unavailable',
      status: 200,
    });
  });

  it('keeps Firestore-style codes for the existing error helpers', async () => {
    respondAlways(answer(403, { error: { code: 'permission-denied', message: 'No' } }));
    const error = await failure(cloudFetch('/announcements'));
    expect(firestoreErrorCode(error)).toBe('permission-denied');
    expect(listenRetryDelay(error, 0, { base: 1, max: 1 })).toBeNull();
  });

  it('logs every call with its cost under ?fsdebug=1', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    respondAlways(answer(200, {}, { 'X-Cloud-Cost': 'reads=1;writes=0' }));
    await cloudFetch('/announcements');
    expect(debug).not.toHaveBeenCalled();
    firebase.debug = true;
    await cloudFetch('/announcements');
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await cloudFetch('/announcements').catch(() => {});
    expect(debug.mock.calls).toEqual([
      ['[cloud]', 'GET', '/announcements', 200, 'reads=1;writes=0'],
      ['[cloud]', 'GET', '/announcements', 0, null],
    ]);
  });

  it('refuses paths that would leave /api/cloud, before asking for a token', async () => {
    const getIdToken = signIn();
    respondAlways(answer(200, {}));
    for (const path of [
      'sync/marker',
      '',
      '/',
      '/../admin/verify-key',
      '/sync/../../admin/verify-key',
      '/%2e%2e/admin/verify-key',
      '/./sync/marker',
      '/sync//marker',
      '/sync/marker/',
      '/sync/marker?x=1',
      '/sync/marker#x',
      '/sync\\marker',
    ]) {
      await expect(cloudFetch(path, { auth: true }), path).rejects.toThrow(TypeError);
    }
    expect(getIdToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    await cloudFetch('/discussions/question/env-100-written-01/reactions');
    await cloudFetch('/discussions/posts/AbC123xyz/replies/r_1-2', { auth: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('isCloudPaused', () => {
  it('is true only for a spent daily budget', () => {
    const exhausted = (reason?: string) =>
      new CloudApiError({ code: 'resource-exhausted', reason });
    expect(isCloudPaused(exhausted('daily-budget'))).toBe(true);
    expect(isCloudPaused(exhausted('account-daily-limit'))).toBe(true);
    expect(isCloudPaused(exhausted('firestore-quota'))).toBe(true);
    expect(isCloudPaused(exhausted('rate-limited'))).toBe(false);
    expect(isCloudPaused(exhausted())).toBe(false);
    expect(
      isCloudPaused(new CloudApiError({ code: 'unavailable', reason: 'daily-budget' })),
    ).toBe(false);
    expect(isCloudPaused({ code: 'resource-exhausted', reason: 'daily-budget' })).toBe(
      false,
    );
  });
});
