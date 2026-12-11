import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { settleCloud, stubCloudFetch, type CloudFetchStub } from '@/test/cloud-fetch';
import { ProgressSyncBridge } from './progress-sync-bridge';
import { PROGRESS_JOURNAL_KEY, type ProgressRecord } from '@/lib/progress-sync';
import { notifyProgressChanged, PROGRESS_SYNC_NOW_EVENT } from '@/lib/progress-events';
import type { ProgressSyncState } from '@/lib/progress-sync-client';

type User = { uid: string; getIdToken: () => Promise<string> };
const firebase = vi.hoisted(() => ({
  services: null as null | { auth: { currentUser: User | null } },
}));
const marker = vi.hoisted(() => ({
  subscribers: new Set<{ uid: string; onChange(kinds: string[]): void }>(),
  /** One call per listen(): each subscribes to the marker once. */
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  pollSoon: vi.fn(),
}));
vi.mock('@/lib/firebase-client', () => ({
  getFirebaseServices: () => firebase.services,
  firestoreDebugRequested: () => false,
}));
vi.mock('@/lib/cloud-sync-marker', () => ({
  subscribeSyncMarker: (uid: string, handlers: { onChange(kinds: string[]): void }) => {
    const entry = { uid, onChange: handlers.onChange };
    marker.subscribe(uid);
    marker.subscribers.add(entry);
    return {
      baseline: Promise.resolve(),
      unsubscribe: () => {
        if (marker.subscribers.delete(entry)) marker.unsubscribe();
      },
    };
  },
  pollSyncMarkerSoon: () => marker.pollSoon(),
}));

const PROGRESS = '/sync/progress';
let cloud: CloudFetchStub;

function signIn(uid: string) {
  firebase.services = {
    auth: { currentUser: { uid, getIdToken: async () => `token-${uid}` } },
  };
}
const listens = () => marker.subscribe.mock.calls.length;
const reads = () => cloud.callsTo('GET', PROGRESS).length;
const uploads = () => cloud.callsTo('POST', PROGRESS);
const settle = () => act(() => settleCloud());
const advance = async (ms: number) => {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await settle();
};
const dispatch = async (event: Event) => {
  await act(async () => {
    window.dispatchEvent(event);
    await settleCloud();
  });
};
const answerRead = (records: unknown[] = [], nextCursor: string | null = null) =>
  act(() => cloud.answer('GET', PROGRESS, { records, nextCursor }));
const failRead = (
  status: number,
  error: { code: string; reason?: string; retryAt?: number },
) => act(() => cloud.fail('GET', PROGRESS, status, error));
const dropRead = () => act(() => cloud.drop('GET', PROGRESS));
const markerChanged = (kinds: string[]) =>
  act(async () => {
    for (const subscriber of [...marker.subscribers]) subscriber.onChange(kinds);
    await settleCloud();
  });
async function mount(userId: string | null, onStatus = vi.fn()) {
  const view = render(<ProgressSyncBridge userId={userId} onStatus={onStatus} />);
  await settle();
  return { ...view, onStatus };
}
const lastStatus = (onStatus: ReturnType<typeof vi.fn>) =>
  onStatus.mock.calls.at(-1)?.[0] as ProgressSyncState;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  marker.subscribers.clear();
  signIn('alice');
  cloud = stubCloudFetch();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const draft = JSON.stringify({
  version: 2,
  scopes: {
    'paper:law:114': {
      'law-114-01': {
        selected: 2,
        eliminatedOptions: [1],
        elapsedSeconds: 20,
        startedAt: '2026-11-07',
        visitedAt: 123,
      },
    },
  },
});
const uploaded = (index = -1) =>
  uploads().at(index)!.body as { id: string; record: ProgressRecord; base?: unknown };

it('waits for the server’s answer, uploads private progress as a compare-and-set, and stops when signed out', async () => {
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const { rerender, onStatus } = await mount('alice');
  expect(cloud.waiting()).toEqual(['GET /sync/progress']);
  expect(cloud.calls[0].authorization).toBe('Bearer token-alice');
  // Nothing goes up before the server has answered.
  expect(uploads()).toHaveLength(0);
  await answerRead();
  expect(cloud.waiting()).toEqual(['POST /sync/progress']);
  expect(uploaded()).toEqual({
    id: 'paper-law-114',
    record: {
      version: 1,
      payload: expect.any(String),
      updatedAt: expect.any(Number),
      writer: expect.any(String),
    },
    // The server had none of it: built on no server version.
    base: null,
  });
  await act(() =>
    cloud.answer('POST', PROGRESS, { record: uploaded().record, written: true }),
  );
  expect(onStatus).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  rerender(<ProgressSyncBridge userId={null} onStatus={onStatus} />);
  expect(marker.unsubscribe).toHaveBeenCalledTimes(1);
  expect(onStatus).toHaveBeenLastCalledWith({ status: 'idle', error: '' });
  expect(cloud.waiting()).toEqual([]);
});

it('stops a read in flight when the account signs out', async () => {
  const { rerender, onStatus } = await mount('alice');
  expect(cloud.waiting()).toEqual(['GET /sync/progress']);
  rerender(<ProgressSyncBridge userId={null} onStatus={onStatus} />);
  await settle();
  expect(cloud.waiting()).toEqual([]);
  expect(onStatus).toHaveBeenLastCalledWith({ status: 'idle', error: '' });
  expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
});

it('sends with each upload the server version it was built on', async () => {
  const phone = {
    version: 1,
    payload: JSON.stringify({
      'law-114-01': { selected: 3, elapsedSeconds: 9, startedAt: '2026-11-08' },
    }),
    updatedAt: 1_000,
    writer: 'phone',
  };
  await mount('alice');
  await answerRead([{ id: 'paper-law-114', data: phone, syncedAt: 2_000 }]);
  expect(uploads()).toHaveLength(0);
  localStorage.setItem('shaneweb:quiz-progress', draft);
  notifyProgressChanged('shaneweb:quiz-progress');
  await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
  expect(uploaded()).toMatchObject({
    id: 'paper-law-114',
    base: { updatedAt: 1_000, writer: 'phone' },
  });
});

it('takes, without asking, the 交卷 the server answers with over a local draft changed before it', async () => {
  // The account's own draft, not a guest's joining it at this browser's first sign-in: a clear in
  // the account's cloud is of none of those, which stay whole over it.
  localStorage.setItem('shaneweb:progress-owner', 'alice');
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const newer = {
    version: 1,
    payload: null,
    updatedAt: Date.now() + 1000,
    writer: 'phone',
  };
  const { onStatus } = await mount('alice');
  await answerRead();
  await act(() => cloud.answer('POST', PROGRESS, { record: newer, written: false }));
  await settle();
  expect(uploads()).toHaveLength(1);
  expect(
    JSON.parse(localStorage.getItem('shaneweb:quiz-progress')!).scopes['paper:law:114'],
  ).toBeUndefined();
  expect(
    JSON.parse(localStorage.getItem(PROGRESS_JOURNAL_KEY + 'alice')!)['paper-law-114'],
  ).toEqual(newer);
  expect(onStatus).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
});

it('sends again, without asking, a local answer changed after the 交卷 the server answers with', async () => {
  // The account's own draft, as above: a guest's joining draft would go again whenever changed.
  localStorage.setItem('shaneweb:progress-owner', 'alice');
  const at = Date.now();
  const answered = JSON.stringify({
    version: 2,
    scopes: {
      'paper:law:114': {
        'law-114-01': { selected: 2, elapsedSeconds: 20, startedAt: '2026-11-07', workAt: at + 2000 },
      },
    },
  });
  localStorage.setItem('shaneweb:quiz-progress', answered);
  const newer = { version: 1, payload: null, updatedAt: at + 1000, writer: 'phone' };
  const { onStatus } = await mount('alice');
  await answerRead();
  await act(() => cloud.answer('POST', PROGRESS, { record: newer, written: false }));
  await settle();
  // Built on the 交卷 and newer than it.
  expect(uploads()).toHaveLength(2);
  expect(uploaded()).toMatchObject({
    id: 'paper-law-114',
    record: { updatedAt: newer.updatedAt + 1 },
    base: { updatedAt: newer.updatedAt, writer: 'phone' },
  });
  await act(() => cloud.answer('POST', PROGRESS, { record: uploaded().record, written: true }));
  expect(localStorage.getItem('shaneweb:quiz-progress')).toBe(answered);
  expect(onStatus).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
});

it('reports a refused read without dropping the local draft and reads again on online', async () => {
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const { onStatus } = await mount('alice');
  await failRead(403, { code: 'permission-denied' });
  // A refused read is tried again on 立即同步 or online only, so the card says so.
  expect(onStatus).toHaveBeenLastCalledWith({
    status: 'error',
    error: '未完成作答暫時無法同步，進度仍保存在本機。請確認網路連線，再按「立即同步作答進度」。',
  });
  expect(localStorage.getItem('shaneweb:quiz-progress')).toBe(draft);
  await dispatch(new Event('online'));
  expect(marker.unsubscribe).toHaveBeenCalledTimes(1);
  expect(listens()).toBe(2);
  expect(reads()).toBe(2);
});

it('reads again after a throttled read only after a pause', async () => {
  vi.useFakeTimers();
  const { onStatus } = await mount('alice');
  await failRead(429, {
    code: 'resource-exhausted',
    reason: 'rate-limited',
    retryAt: Date.now() + 30_000,
  });
  expect(onStatus).toHaveBeenLastCalledWith(
    expect.objectContaining({ error: expect.stringContaining('用量') }),
  );
  // Neither going online nor 立即同步 ends it early.
  await dispatch(new Event('online'));
  await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
  await advance(299_999);
  expect(listens()).toBe(1);
  await advance(1);
  expect(listens()).toBe(2);
});

it('waits for 立即同步, online or another user after a read is refused', async () => {
  vi.useFakeTimers();
  // Minute by minute, and every new read is refused again.
  const passHour = async (refuse: () => Promise<void>) => {
    for (let minute = 0, seen = listens(); minute < 60; minute++) {
      await advance(60_000);
      if (listens() > seen) {
        seen = listens();
        await refuse();
      }
    }
  };
  const denied = () => failRead(403, { code: 'permission-denied' });
  // A 403 without the API's error body: a platform page, refused all the same.
  const forbidden = () => act(() => cloud.answer('GET', PROGRESS, undefined, 403));
  const { rerender } = await mount('alice');
  await denied();
  await passHour(denied);
  expect(listens()).toBe(1);
  await dispatch(new Event('online'));
  expect(listens()).toBe(2);
  // A listener that has not failed needs nothing; reading again would re-read everything.
  await dispatch(new Event('online'));
  expect(listens()).toBe(2);
  await forbidden();
  await passHour(forbidden);
  expect(listens()).toBe(2);
  await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
  expect(listens()).toBe(3);
  // Refused once more after the token is refreshed.
  await failRead(401, { code: 'unauthenticated' });
  await failRead(401, { code: 'unauthenticated' });
  await passHour(denied);
  expect(listens()).toBe(3);
  signIn('bob');
  rerender(<ProgressSyncBridge userId="bob" onStatus={vi.fn()} />);
  await settle();
  expect(listens()).toBe(4);
  expect(marker.subscribe).toHaveBeenLastCalledWith('bob');
  expect(cloud.calls.at(-1)?.authorization).toBe('Bearer token-bob');
});

it('sets up again on online or 立即同步 after the local journal could not be saved, with no network', async () => {
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const setItem = Storage.prototype.setItem;
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key.startsWith(PROGRESS_JOURNAL_KEY)) throw new DOMException('Storage is full', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  try {
    const { onStatus } = await mount('alice');
    const failures = () =>
      onStatus.mock.calls.filter(([state]) => state.error.includes('儲存空間')).length;
    expect(failures()).toBe(1);
    expect(onStatus).toHaveBeenLastCalledWith({
      status: 'error',
      error: '無法同步未完成作答：瀏覽器儲存空間已滿或無法使用。請清除不需要的舊紀錄，再按「立即同步作答進度」。',
    });
    expect(listens()).toBe(0);
    await dispatch(new Event('online'));
    expect(failures()).toBe(2);
    expect(cloud.calls).toEqual([]);
    // Room again: the next change is journaled, and 立即同步 connects.
    full.mockRestore();
    notifyProgressChanged('shaneweb:quiz-progress');
    await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
    expect(listens()).toBe(1);
    expect(cloud.waiting()).toEqual(['GET /sync/progress']);
  } finally {
    full.mockRestore();
  }
});

it('reads again with growing pauses while reads keep failing, from the start once one succeeds', async () => {
  vi.useFakeTimers();
  const { onStatus } = await mount('alice');
  let listened = 1;
  for (const [index, pause] of [
    60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000,
  ].entries()) {
    await dropRead();
    // Passing failures stay off the card twice; the third in a row shows.
    expect(lastStatus(onStatus).status).toBe(index < 2 ? 'syncing' : 'error');
    await advance(pause - 1);
    expect(listens()).toBe(listened);
    await advance(1);
    expect(listens()).toBe(++listened);
  }
  await answerRead();
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
  await markerChanged(['progress']);
  await dropRead();
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
  await advance(60_000);
  expect(listens()).toBe(++listened);
});

it('treats a 404 from a deployment without the route as a passing failure', async () => {
  vi.useFakeTimers();
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const { onStatus } = await mount('alice');
  await failRead(404, { code: 'not-found', reason: 'no-route' });
  expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  await advance(60_000);
  expect(listens()).toBe(2);
  await failRead(404, { code: 'not-found', reason: 'no-route' });
  await advance(120_000);
  await failRead(404, { code: 'not-found', reason: 'no-route' });
  expect(lastStatus(onStatus)).toMatchObject({
    status: 'error',
    error: expect.stringContaining('進度仍保存在本機'),
  });
  expect(localStorage.getItem('shaneweb:quiz-progress')).toBe(draft);
  await advance(240_000);
  expect(listens()).toBe(4);
});

it('reads every record again when the marker says progress changed, once more for a change during a read', async () => {
  const { onStatus } = await mount('alice');
  await answerRead();
  await markerChanged(['attempts', 'notes']);
  expect(reads()).toBe(1);
  await markerChanged(['progress']);
  await markerChanged(['progress', 'interface']);
  expect(cloud.waiting()).toEqual(['GET /sync/progress']);
  const phone = {
    version: 1,
    payload: JSON.stringify({
      'law-114-01': { selected: 3, elapsedSeconds: 9, startedAt: '2026-11-08' },
    }),
    updatedAt: Date.now(),
    writer: 'phone',
  };
  await answerRead([{ id: 'paper-law-114', data: phone, syncedAt: Date.now() }]);
  expect(
    JSON.parse(localStorage.getItem('shaneweb:quiz-progress')!).scopes['paper:law:114'][
      'law-114-01'
    ].selected,
  ).toBe(3);
  // The change reported during that read gets a read of its own.
  expect(cloud.waiting()).toEqual(['GET /sync/progress']);
  await answerRead([{ id: 'paper-law-114', data: phone, syncedAt: Date.now() }]);
  expect(reads()).toBe(3);
  expect(cloud.waiting()).toEqual([]);
  expect(listens()).toBe(1);
  expect(uploads()).toHaveLength(0);
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
});

it('asks the marker at once on 立即同步 while the reads are healthy', async () => {
  await mount('alice');
  await answerRead();
  await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
  expect(marker.pollSoon).toHaveBeenCalledTimes(1);
  expect(listens()).toBe(1);
  expect(reads()).toBe(1);
});

it('shows a spent daily budget as paused until it resets, and reads again every half hour meanwhile', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
  const resetAt = Date.parse('2026-11-28T08:00:00Z');
  const spent = { code: 'resource-exhausted', reason: 'daily-budget', retryAt: resetAt };
  const { onStatus } = await mount('alice');
  await failRead(503, spent);
  const paused = { status: 'paused', error: '', pausedUntil: resetAt };
  expect(lastStatus(onStatus)).toEqual(paused);
  await dispatch(new Event('online'));
  await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
  await advance(30 * 60_000 - 1);
  expect(listens()).toBe(1);
  expect(lastStatus(onStatus)).toEqual(paused);
  // Hours before the reset the owner may have lifted the pause: it reads again, still paused.
  await advance(1);
  expect(listens()).toBe(2);
  expect(lastStatus(onStatus)).toEqual(paused);
  await failRead(503, spent);
  expect(lastStatus(onStatus)).toEqual(paused);
  await advance(30 * 60_000);
  expect(listens()).toBe(3);
  // This time it was lifted: the read goes through, and the pause ends before its time.
  await answerRead();
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
  expect(Date.now()).toBeLessThan(resetAt);
});

it('keeps an upload refused for the budget paused, whatever reads succeed, and tries it within half an hour', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
  const resetAt = Date.parse('2026-11-28T08:00:00Z');
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const { onStatus } = await mount('alice');
  await answerRead();
  await act(() =>
    cloud.fail('POST', PROGRESS, 429, {
      code: 'resource-exhausted',
      reason: 'account-daily-limit',
      retryAt: resetAt,
    }),
  );
  expect(lastStatus(onStatus)).toEqual({
    status: 'paused',
    error: '',
    pausedUntil: resetAt,
  });
  // A read proves nothing about the write budget, and 立即同步 waits too.
  await markerChanged(['progress']);
  await answerRead();
  await dispatch(new Event(PROGRESS_SYNC_NOW_EVENT));
  await dispatch(new Event('focus'));
  expect(lastStatus(onStatus).status).toBe('paused');
  await advance(30 * 60_000 - 1);
  expect(uploads()).toHaveLength(1);
  expect(lastStatus(onStatus).status).toBe('paused');
  // Half an hour on, hours before the reset, the upload goes again, still shown as paused.
  await advance(1);
  expect(uploads()).toHaveLength(2);
  expect(lastStatus(onStatus)).toEqual({ status: 'paused', error: '', pausedUntil: resetAt });
  // The owner had lifted it: the upload goes through and the pause ends before its time.
  await act(() =>
    cloud.answer('POST', PROGRESS, { record: uploaded().record, written: true }),
  );
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
  expect(Date.now()).toBeLessThan(resetAt);
});

it('reads again exactly at the reset after refusals all along, not half an hour late', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-28T05:10:00Z') });
  const resetAt = Date.parse('2026-11-28T08:00:00Z');
  const spent = { code: 'resource-exhausted', reason: 'daily-budget', retryAt: resetAt };
  const { onStatus } = await mount('alice');
  // Refused at 05:10, then at every recheck half an hour on: 05:40, …, 07:40.
  await failRead(503, spent);
  for (let recheck = 0; recheck < 5; recheck += 1) {
    await advance(30 * 60_000);
    await failRead(503, spent);
  }
  expect(listens()).toBe(6);
  // Twenty minutes left: the next read is at the reset itself.
  await advance(resetAt - Date.now() - 1);
  expect(listens()).toBe(6);
  expect(lastStatus(onStatus)).toEqual({
    status: 'paused',
    error: '',
    pausedUntil: resetAt,
  });
  await advance(1);
  expect(listens()).toBe(7);
  await answerRead();
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
});

it('reads again within seconds when its clock is already past the reset the server named', async () => {
  // This clock runs 300 ms ahead: it read at the reset, which the server has not reached.
  vi.useFakeTimers({ now: new Date('2026-11-28T08:00:00.300Z') });
  const resetAt = Date.parse('2026-11-28T08:00:00Z');
  const { onStatus } = await mount('alice');
  await failRead(503, { code: 'resource-exhausted', reason: 'daily-budget', retryAt: resetAt });
  expect(lastStatus(onStatus)).toEqual({
    status: 'paused',
    error: '',
    pausedUntil: Date.parse('2026-11-28T08:00:05.300Z'),
  });
  await advance(5_000 - 1);
  expect(listens()).toBe(1);
  await advance(1);
  expect(listens()).toBe(2);
  await answerRead();
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
});

it('uploads again exactly at the reset after refusals all along, not half an hour late', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-28T05:10:00Z') });
  const resetAt = Date.parse('2026-11-28T08:00:00Z');
  const refuse = () =>
    act(() =>
      cloud.fail('POST', PROGRESS, 503, {
        code: 'resource-exhausted',
        reason: 'daily-budget',
        retryAt: resetAt,
      }),
    );
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const { onStatus } = await mount('alice');
  await answerRead();
  await refuse();
  for (let recheck = 0; recheck < 5; recheck += 1) {
    await advance(30 * 60_000);
    await refuse();
  }
  expect(uploads()).toHaveLength(6);
  await advance(resetAt - Date.now() - 1);
  expect(uploads()).toHaveLength(6);
  await advance(1);
  expect(uploads()).toHaveLength(7);
  await act(() =>
    cloud.answer('POST', PROGRESS, { record: uploaded().record, written: true }),
  );
  expect(lastStatus(onStatus)).toEqual({ status: 'synced', error: '' });
});

it('lets an upload outlive a page that goes away, while its body is small', async () => {
  vi.useFakeTimers();
  localStorage.setItem('shaneweb:quiz-progress', draft);
  await mount('alice');
  await answerRead();
  const keepalive = () =>
    (vi.mocked(fetch).mock.calls.at(-1)?.[1] as RequestInit | undefined)?.keepalive;
  expect(keepalive()).toBe(false);
  await act(() =>
    cloud.answer('POST', PROGRESS, { record: uploaded().record, written: true }),
  );
  const change = async (startedAt: string) => {
    localStorage.setItem(
      'shaneweb:quiz-progress',
      JSON.stringify({
        version: 2,
        scopes: {
          'paper:law:114': {
            'law-114-01': { selected: 1, elapsedSeconds: 30, startedAt },
          },
        },
      }),
    );
    await act(async () => {
      notifyProgressChanged('shaneweb:quiz-progress');
      await settleCloud();
    });
  };
  await change('2026-11-08');
  await dispatch(new Event('pagehide'));
  expect(uploads()).toHaveLength(2);
  expect(keepalive()).toBe(true);
  await act(() =>
    cloud.answer('POST', PROGRESS, { record: uploaded().record, written: true }),
  );
  await dispatch(new Event('pageshow'));
  await change('x'.repeat(70_000));
  await dispatch(new Event('pagehide'));
  expect(uploads()).toHaveLength(3);
  expect(keepalive()).toBe(false);
});

it('never calls the cloud without Firebase, or for an account that is not the one signed in', async () => {
  firebase.services = null;
  const signedOut = await mount('alice');
  expect(signedOut.onStatus).toHaveBeenLastCalledWith({ status: 'idle', error: '' });
  expect(listens()).toBe(0);
  signedOut.unmount();
  signIn('bob');
  localStorage.setItem('shaneweb:quiz-progress', draft);
  const { onStatus } = await mount('alice');
  expect(listens()).toBe(1);
  expect(lastStatus(onStatus)).toEqual({ status: 'syncing', error: '' });
  expect(cloud.calls).toEqual([]);
});

it('tells the server whether a listen follows a failed one, with its full read', async () => {
  const lastReason = () => cloud.callsTo('GET', PROGRESS).at(-1)?.readReason;
  const { rerender, onStatus } = await mount('alice');
  expect(lastReason()).toBe('listen');
  await failRead(403, { code: 'permission-denied' });
  await dispatch(new Event('online'));
  expect(reads()).toBe(2);
  expect(lastReason()).toBe('relisten');
  // Another account's listen is a new one, whatever failed before it.
  await failRead(403, { code: 'permission-denied' });
  signIn('bob');
  rerender(<ProgressSyncBridge userId="bob" onStatus={onStatus} />);
  await settle();
  expect(reads()).toBe(3);
  expect(lastReason()).toBe('listen');
});
