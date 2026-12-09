import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settleCloud, stubCloudFetch, type CloudFetchStub } from '@/test/cloud-fetch';
import { CloudApiError } from './cloud-api';
import {
  KEEPALIVE_MAX_BYTES,
  listenCloudProgress,
  readCloudProgress,
  writeCloudProgress,
} from './progress-sync-api';
import type { ProgressRecord, ProgressVersion } from './progress-sync';

type User = { uid: string; getIdToken: () => Promise<string> };
const firebase = vi.hoisted(() => ({
  services: null as null | { auth: { currentUser: User | null } },
}));
const marker = vi.hoisted(() => ({
  subscribers: new Set<{ uid: string; onChange(kinds: string[]): void }>(),
  baseline: Promise.resolve(),
  unsubscribe: vi.fn(),
  refuse: false,
}));
vi.mock('@/lib/firebase-client', () => ({
  getFirebaseServices: () => firebase.services,
  firestoreDebugRequested: () => false,
}));
vi.mock('@/lib/cloud-sync-marker', () => ({
  subscribeSyncMarker: (uid: string, handlers: { onChange(kinds: string[]): void }) => {
    if (marker.refuse) throw new Error('marker broke');
    const entry = { uid, onChange: handlers.onChange };
    marker.subscribers.add(entry);
    return {
      baseline: marker.baseline,
      unsubscribe: () => {
        if (marker.subscribers.delete(entry)) marker.unsubscribe();
      },
    };
  },
}));

const PROGRESS = '/sync/progress';
let cloud: CloudFetchStub;
const draft = JSON.stringify({
  'law-114-01': { selected: 2, elapsedSeconds: 20, startedAt: '2026-11-07' },
});
const record = (overrides: Partial<ProgressRecord> = {}): ProgressRecord => ({
  version: 1,
  payload: draft,
  updatedAt: 1_000,
  writer: 'desktop',
  ...overrides,
});
const raw = (id: string, data: unknown = record()) => ({ id, data, syncedAt: 5 });

function signIn(uid: string) {
  firebase.services = {
    auth: { currentUser: { uid, getIdToken: async () => `token-${uid}` } },
  };
}
const changed = async (kinds: string[]) => {
  for (const subscriber of [...marker.subscribers]) subscriber.onChange(kinds);
  await settleCloud();
};

beforeEach(() => {
  vi.clearAllMocks();
  marker.subscribers.clear();
  marker.baseline = Promise.resolve();
  marker.refuse = false;
  signIn('alice');
  cloud = stubCloudFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reading progress', () => {
  it('follows every page before answering, signed in as the account', async () => {
    const read = readCloudProgress('alice');
    await settleCloud();
    expect(cloud.calls[0]).toMatchObject({
      method: 'GET',
      path: PROGRESS,
      authorization: 'Bearer token-alice',
    });
    await cloud.answer('GET', PROGRESS, {
      records: [raw('paper-env-113')],
      nextCursor: 'c1',
    });
    await cloud.answer('GET', '/sync/progress/after/c1', {
      records: [raw('paper-law-114', { anything: true })],
      nextCursor: 'c2',
    });
    await cloud.answer('GET', '/sync/progress/after/c2', {
      records: [],
      nextCursor: null,
    });
    await expect(read).resolves.toEqual({
      'paper-env-113': record(),
      // As stored: the sync decides what it can read.
      'paper-law-114': { anything: true },
    });
  });

  it('fails as a whole when a later page fails: part of the records is never the whole', async () => {
    const read = readCloudProgress('alice');
    await settleCloud();
    await cloud.answer('GET', PROGRESS, { records: [raw('practice')], nextCursor: 'c1' });
    await cloud.drop('GET', '/sync/progress/after/c1');
    await expect(read).rejects.toMatchObject({ code: 'unavailable', network: true });
  });

  it('treats answers it cannot read as passing failures', async () => {
    for (const answer of [
      {},
      { records: 'all' },
      { records: [{ id: 'practice' }] },
      { records: [{ id: '', data: {} }] },
      { records: [raw('practice')], nextCursor: '../../users' },
      { records: [raw('practice')], nextCursor: 7 },
    ]) {
      const read = readCloudProgress('alice');
      await settleCloud();
      await cloud.answer('GET', PROGRESS, answer);
      const failure = await read.catch((error: unknown) => error);
      expect(failure, JSON.stringify(answer)).toBeInstanceOf(CloudApiError);
      expect(failure).toMatchObject({ code: 'unavailable', status: 200 });
    }
  });

  it('reads nothing for an account that is not the one signed in, and stops when it changes mid-way', async () => {
    signIn('bob');
    await expect(readCloudProgress('alice')).resolves.toBeNull();
    expect(cloud.calls).toEqual([]);
    signIn('alice');
    const read = readCloudProgress('alice');
    await settleCloud();
    signIn('bob');
    await cloud.answer('GET', PROGRESS, { records: [raw('practice')], nextCursor: 'c1' });
    await expect(read).resolves.toBeNull();
    expect(cloud.calls).toHaveLength(1);
  });
});

describe('listening to progress', () => {
  it('queues markers during a paged read and requests only changes since its first page', async () => {
    const receive = vi.fn();
    const fail = vi.fn();
    const stop = listenCloudProgress('alice', { receive, fail });
    await settleCloud();
    await cloud.answer('GET', PROGRESS, {
      records: [raw('paper-law-114')],
      nextCursor: 'c1',
      readTime: 10,
    });
    await changed(['progress']);
    await cloud.answer('GET', '/sync/progress/after/c1', {
      records: [raw('practice')],
      nextCursor: null,
      readTime: 12,
    });
    const changes = '/sync/progress/changes';
    expect(cloud.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: changes,
      body: { after: 10, cursor: null },
    });
    const cleared = record({ payload: null, updatedAt: 2_000 });
    await cloud.answer('POST', changes, {
      records: [raw('practice', cleared)],
      nextCursor: 'c2',
      readTime: 15,
    });
    expect(cloud.calls.at(-1)?.body).toEqual({ after: 10, cursor: 'c2' });
    expect(receive).toHaveBeenCalledTimes(1);
    await changed(['progress']);
    await cloud.answer('POST', changes, { records: [], nextCursor: null, readTime: 25 });
    expect(receive).toHaveBeenLastCalledWith({ practice: cleared });
    expect(cloud.calls.at(-1)?.body).toEqual({ after: 15, cursor: null });
    await cloud.answer('POST', changes, { records: [], nextCursor: null, readTime: 30 });
    expect(receive).toHaveBeenLastCalledWith({});
    expect(fail).not.toHaveBeenCalled();
    stop();
  });

  it('tells the server why on every page of the full read, and not on reads of changes', async () => {
    const stop = listenCloudProgress(
      'alice',
      { receive: vi.fn(), fail: vi.fn() },
      'relisten',
    );
    await settleCloud();
    await cloud.answer('GET', PROGRESS, {
      records: [raw('paper-law-114')],
      nextCursor: 'c1',
      readTime: 10,
    });
    await cloud.answer('GET', '/sync/progress/after/c1', {
      records: [],
      nextCursor: null,
      readTime: 12,
    });
    await changed(['progress']);
    await cloud.answer('POST', '/sync/progress/changes', {
      records: [],
      nextCursor: null,
      readTime: 15,
    });
    expect(cloud.calls.map((call) => [call.method, call.path, call.readReason])).toEqual([
      ['GET', PROGRESS, 'relisten'],
      ['GET', '/sync/progress/after/c1', 'relisten'],
      ['POST', '/sync/progress/changes', undefined],
    ]);
    stop();
    // A listen says it is a new one unless told otherwise.
    const again = listenCloudProgress('alice', { receive: vi.fn(), fail: vi.fn() });
    await settleCloud();
    expect(cloud.calls.at(-1)?.readReason).toBe('listen');
    again();
  });

  it('reads once the marker’s first read is in, then on each progress change', async () => {
    let settleBaseline!: () => void;
    marker.baseline = new Promise((resolve) => {
      settleBaseline = resolve;
    });
    const receive = vi.fn();
    const fail = vi.fn();
    const stop = listenCloudProgress('alice', { receive, fail });
    await settleCloud();
    expect(cloud.calls).toEqual([]);
    settleBaseline();
    await settleCloud();
    await cloud.answer('GET', PROGRESS, { records: [raw('practice')], nextCursor: null });
    expect(receive).toHaveBeenCalledWith({ practice: record() });
    await changed(['notes']);
    expect(cloud.waiting()).toEqual([]);
    await changed(['progress']);
    expect(cloud.waiting()).toEqual(['GET /sync/progress']);
    await cloud.answer('GET', PROGRESS, { records: [], nextCursor: null });
    expect(receive).toHaveBeenLastCalledWith({});
    expect(fail).not.toHaveBeenCalled();
    stop();
    expect(marker.unsubscribe).toHaveBeenCalledTimes(1);
    await changed(['progress']);
    expect(cloud.waiting()).toEqual([]);
  });

  it('stops after a failed read, as a failed listener did', async () => {
    const receive = vi.fn();
    const fail = vi.fn();
    listenCloudProgress('alice', { receive, fail });
    await settleCloud();
    await cloud.fail('GET', PROGRESS, 403, { code: 'permission-denied' });
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0][0]).toMatchObject({ code: 'permission-denied' });
    expect(marker.unsubscribe).toHaveBeenCalledTimes(1);
    await changed(['progress']);
    expect(cloud.waiting()).toEqual([]);
    expect(receive).not.toHaveBeenCalled();
  });

  it('aborts a read in flight when stopped, and reports nothing about it', async () => {
    const receive = vi.fn();
    const fail = vi.fn();
    const stop = listenCloudProgress('alice', { receive, fail });
    await settleCloud();
    expect(cloud.waiting()).toEqual(['GET /sync/progress']);
    stop();
    await settleCloud();
    expect(cloud.waiting()).toEqual([]);
    expect(receive).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });

  it('never throws while starting: a failure to start arrives as a failure', async () => {
    marker.refuse = true;
    const fail = vi.fn();
    let stop: (() => void) | undefined;
    expect(() => {
      stop = listenCloudProgress('alice', { receive: vi.fn(), fail });
    }).not.toThrow();
    expect(fail).not.toHaveBeenCalled();
    await settleCloud();
    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'marker broke' }),
    );
    expect(() => stop?.()).not.toThrow();
  });
});

describe('uploading progress', () => {
  it('posts exactly the record and adopts the version the server keeps', async () => {
    const input = { ...record(), extra: 'kept local' } as ProgressRecord;
    const written = writeCloudProgress('alice', 'paper-law-114', input);
    await settleCloud();
    expect(cloud.calls[0]).toEqual({
      method: 'POST',
      path: PROGRESS,
      body: { id: 'paper-law-114', record: record() },
      authorization: 'Bearer token-alice',
    });
    const newer = record({ updatedAt: 2_000, writer: 'phone', payload: null });
    await cloud.answer('POST', PROGRESS, { record: newer, written: false });
    await expect(written).resolves.toEqual(newer);
  });

  it('sends the version the record was built on beside it, only when given one', async () => {
    const upload = async (base: ProgressVersion | null) => {
      const written = writeCloudProgress('alice', 'paper-law-114', record(), { base });
      await settleCloud();
      const body = cloud.calls.at(-1)?.body;
      await cloud.answer('POST', PROGRESS, { record: record(), written: true });
      await written;
      return body;
    };
    const built = {
      updatedAt: 900,
      writer: 'phone',
      extra: 'kept local',
    } as ProgressVersion;
    expect(await upload(built)).toEqual({
      id: 'paper-law-114',
      record: record(),
      base: { updatedAt: 900, writer: 'phone' },
    });
    expect(await upload(null)).toEqual({
      id: 'paper-law-114',
      record: record(),
      base: null,
    });
  });

  it('stops at a server version it cannot read, as the old transaction did', async () => {
    const written = writeCloudProgress('alice', 'paper-law-114', record());
    await settleCloud();
    await cloud.answer('POST', PROGRESS, {
      record: { ...record(), payload: 'garbage' },
      written: false,
    });
    await expect(written).rejects.toThrow('Invalid cloud progress');
  });

  it('never uploads one account’s progress with another account’s sign-in', async () => {
    signIn('bob');
    await expect(writeCloudProgress('alice', 'practice', record())).rejects.toMatchObject(
      {
        code: 'unauthenticated',
      },
    );
    expect(cloud.calls).toEqual([]);
  });

  it('lets only a small upload outlive the page', async () => {
    const keepalive = () =>
      (vi.mocked(fetch).mock.calls.at(-1)?.[1] as RequestInit | undefined)?.keepalive;
    const send = async (payload: string, leaving: boolean) => {
      const written = writeCloudProgress('alice', 'paper-law-114', record({ payload }), {
        leaving,
      });
      await settleCloud();
      const sent = keepalive();
      await cloud.answer('POST', PROGRESS, {
        record: record({ payload }),
        written: true,
      });
      await written;
      return sent;
    };
    const sized = (bytes: number) => {
      const shell = (startedAt: string) =>
        JSON.stringify({ 'law-114-01': { elapsedSeconds: 1, startedAt } });
      return shell('x'.repeat(bytes - shell('').length));
    };
    expect(await send(draft, false)).toBe(false);
    expect(await send(draft, true)).toBe(true);
    // The payload goes inside a JSON body: a little more than the payload itself.
    expect(await send(sized(KEEPALIVE_MAX_BYTES - 200), true)).toBe(true);
    expect(await send(sized(KEEPALIVE_MAX_BYTES), true)).toBe(false);
  });
});
