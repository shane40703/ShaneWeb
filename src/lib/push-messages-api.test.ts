import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushReceipt } from '@/lib/push-messages';

vi.mock('@/lib/firebase-client', () => ({
  // Where Firebase runs; these calls need no account.
  getFirebaseServices: () => ({ auth: { currentUser: null } }),
  firestoreDebugRequested: () => false,
}));

import { CloudApiError } from './cloud-api';
import {
  ANNOUNCEMENT_MIN_GAP_MS,
  ANNOUNCEMENT_POLL_MS,
  apiPushTransport,
} from './push-messages-api';

const MINUTE = 60_000;
const BROWSER = '12345678-1234-1234-1234-123456789abc';
const fetchMock = vi.fn<typeof fetch>();
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

/** Lets pending promise callbacks run without moving the clock. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

/** A fresh answer for every call: a Response body can be read once. */
function answerAlways(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  fetchMock.mockImplementation(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers,
      }),
  );
}

function subscribe(test = false) {
  const next = vi.fn();
  const error = vi.fn();
  const unsubscribe = apiPushTransport().subscribe(test, next, error);
  return { next, error, unsubscribe };
}

const receipt: PushReceipt = {
  id: 'notice',
  status: 'test',
  message: '',
  expiresAt: new Date('2026-11-28T13:00:00Z').getTime(),
  read: false,
  pending: true,
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter unless a test asks
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('announcement polling', () => {
  it('asks for the live list at once, then every 5 minutes, handing on what the page can show', async () => {
    const now = Date.now();
    answerAlways(200, {
      messages: [
        { id: 'a', status: 'live', message: ' 公告 ', expiresAt: now + MINUTE },
        { id: 'b', status: 'draft', message: '草稿', expiresAt: now + MINUTE },
        { id: 'c', status: 'live', message: '字串時間', expiresAt: '2099-01-01' },
        { id: 'd', status: 'live', message: '過期', expiresAt: now - 1 },
        { status: 'live', message: '沒有編號', expiresAt: now + MINUTE },
        'junk',
      ],
    });
    const { next, error, unsubscribe } = subscribe();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/cloud/announcements');
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
    // A public CDN copy: no token, and the browser may revalidate it.
    expect(init?.cache).toBeUndefined();
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    expect(next).toHaveBeenCalledWith(
      [{ id: 'a', status: 'live', message: '公告', expiresAt: now + MINUTE }],
      false,
    );
    // Nothing between the 5-minute marks: the page's 30-second receipt tick never polls.
    await vi.advanceTimersByTimeAsync(ANNOUNCEMENT_POLL_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('spreads the 5 minutes a little', async () => {
    answerAlways(200, { messages: [] });
    vi.mocked(Math.random).mockReturnValue(1); // +10 %
    const { unsubscribe } = subscribe();
    await settle();
    await vi.advanceTimersByTimeAsync(5.5 * MINUTE - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('asks for the test list in test mode', async () => {
    answerAlways(200, {
      messages: [
        { id: 't', status: 'test', message: '測試', expiresAt: Date.now() + MINUTE },
      ],
    });
    const { next, unsubscribe } = subscribe(true);
    await settle();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/cloud/announcements/test');
    expect(next).toHaveBeenCalledWith([expect.objectContaining({ id: 't' })], false);
    unsubscribe();
  });

  it('never asks from a hidden tab; coming back asks when 30 s have passed, and so does going online', async () => {
    answerAlways(200, { messages: [] });
    visibility = 'hidden';
    const { unsubscribe } = subscribe();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(fetchMock).not.toHaveBeenCalled();
    setVisibility('visible');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(ANNOUNCEMENT_MIN_GAP_MS - 1_000);
    setVisibility('visible');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(1_000);
    setVisibility('visible');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('online'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it('does not ask while offline, keeping the last answer, and asks at once on going online', async () => {
    answerAlways(200, { messages: [] });
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const { next, error, unsubscribe } = subscribe();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    onLine.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3 * ANNOUNCEMENT_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('ends the subscription on a failed poll and leaves retrying to the page', async () => {
    answerAlways(503, {
      error: { code: 'unavailable', message: 'Firestore is unavailable' },
    });
    const { next, error, unsubscribe } = subscribe();
    await settle();
    expect(next).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0][0]).toMatchObject({ code: 'unavailable', status: 503 });
    // Neither the timer nor the tab coming back nor going online asks again.
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    setVisibility('hidden');
    setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
    unsubscribe();
  });

  it('hands on failures with the Firestore codes the page backs off by', async () => {
    const retryAt = Date.now() + 40_000;
    const cases: Array<[string, () => void, Partial<CloudApiError>]> = [
      [
        'rate limited',
        () =>
          answerAlways(
            429,
            { error: { code: 'resource-exhausted', reason: 'rate-limited', retryAt } },
            { 'Retry-After': '40' },
          ),
        { code: 'resource-exhausted', reason: 'rate-limited', retryAt },
      ],
      [
        'budget spent',
        () =>
          answerAlways(503, {
            error: { code: 'resource-exhausted', reason: 'daily-budget', retryAt },
          }),
        { code: 'resource-exhausted', reason: 'daily-budget', retryAt },
      ],
      [
        'no server key',
        () =>
          answerAlways(503, { error: { code: 'unavailable', reason: 'not-configured' } }),
        { code: 'failed-precondition', reason: 'not-configured' },
      ],
      ['no such route', () => answerAlways(404, '<html>'), { code: 'not-found' }],
      ['refused', () => answerAlways(403, ''), { code: 'permission-denied' }],
      [
        'refused address',
        () => answerAlways(400, { error: { code: 'invalid-argument' } }),
        { code: 'invalid-argument' },
      ],
      ['gateway', () => answerAlways(502, 'Bad gateway'), { code: 'unavailable' }],
      [
        'offline',
        () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch')),
        { code: 'unavailable', network: true },
      ],
      ['not the list', () => answerAlways(200, { nope: true }), { code: 'unavailable' }],
      ['not JSON', () => answerAlways(200, 'hello'), { code: 'unavailable' }],
    ];
    for (const [name, respond, expected] of cases) {
      fetchMock.mockReset();
      respond();
      const { error, next, unsubscribe } = subscribe();
      await settle();
      expect(next, name).not.toHaveBeenCalled();
      expect(error, name).toHaveBeenCalledOnce();
      const reason = error.mock.calls[0][0];
      expect(reason, name).toBeInstanceOf(CloudApiError);
      expect(reason, name).toMatchObject(expected);
      unsubscribe();
    }
  });

  it('stops asking when unsubscribed, cancelling a poll in flight without reporting it', async () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    );
    const { next, error, unsubscribe } = subscribe();
    await settle();
    expect(signal?.aborted).toBe(false);
    unsubscribe();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    setVisibility('hidden');
    setVisibility('visible');
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('receipt reports', () => {
  it('posts one receipt without an account and returns what was counted', async () => {
    answerAlways(200, { delivered: true, read: false, alreadyRead: false });
    await expect(apiPushTransport().record(receipt, BROWSER)).resolves.toEqual({
      delivered: true,
      read: false,
      alreadyRead: false,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/cloud/announcements/receipt');
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    // Never the announcement's text.
    expect(JSON.parse(String(init?.body))).toEqual({
      messageId: 'notice',
      status: 'test',
      receiptId: `test_${BROWSER}`,
      read: false,
    });
  });

  it('counts nothing for an announcement withdrawn, expired or moved to the other stage', async () => {
    answerAlways(404, {
      error: { code: 'not-found', message: 'gone', reason: 'no-announcement' },
    });
    await expect(
      apiPushTransport().record({ ...receipt, read: true }, BROWSER),
    ).resolves.toEqual({ delivered: false, read: false, alreadyRead: false });
  });

  it('rejects other failures with their codes, so the receipt waits out its backoff', async () => {
    const retryAt = Date.now() + 40_000;
    const cases: Array<[string, () => void, Partial<CloudApiError>]> = [
      ['no such route', () => answerAlways(404, '<html>'), { code: 'not-found' }],
      [
        'contention',
        () => answerAlways(409, { error: { code: 'aborted' } }),
        { code: 'aborted' },
      ],
      [
        'rate limited',
        () =>
          answerAlways(429, {
            error: { code: 'resource-exhausted', reason: 'rate-limited', retryAt },
          }),
        { code: 'resource-exhausted', retryAt },
      ],
      [
        'malformed report',
        () =>
          answerAlways(400, {
            error: { code: 'invalid-argument', reason: 'bad-receipt' },
          }),
        { code: 'invalid-argument' },
      ],
      [
        'offline',
        () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch')),
        { code: 'unavailable', network: true },
      ],
      [
        'unreadable',
        () => answerAlways(200, { delivered: 'yes' }),
        { code: 'unavailable' },
      ],
    ];
    for (const [name, respond, expected] of cases) {
      fetchMock.mockReset();
      respond();
      const reason = await apiPushTransport()
        .record(receipt, BROWSER)
        .then(
          () => {
            throw new Error(`${name}: expected a failure`);
          },
          (failure: unknown) => failure,
        );
      expect(reason, name).toBeInstanceOf(CloudApiError);
      expect(reason, name).toMatchObject(expected);
    }
  });
});
