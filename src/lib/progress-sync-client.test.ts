import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectProgressSync,
  LARGE_PROGRESS_INTERVAL_MS,
  PROGRESS_SYNC_INTERVAL_MS,
  trackLocalProgress,
  type ProgressTransport,
} from './progress-sync-client';
import type { ProgressRecord } from './progress-sync';
import {
  notifyProgressChanged,
  PROGRESS_RESOLVE_EVENT,
  PROGRESS_SYNC_NOW_EVENT,
} from './progress-events';
import {
  PRACTICE_SESSION_STORAGE_KEY,
  type PracticeSession,
} from '@/features/practice/practice-session';

const HOUR = 3_600_000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
});

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    key: (index) => [...values.keys()][index] ?? null,
  };
}

function practice(overrides: Partial<PracticeSession> = {}): PracticeSession {
  return {
    version: 1,
    id: 'daily-1',
    subject: 'law',
    rangeStart: 113,
    rangeEnd: 114,
    category: 'all',
    questionIds: ['law-114-01', 'law-114-02'],
    optionOrders: {},
    drafts: {},
    answers: { 'law-114-01': { selected: 2, correct: true } },
    eliminated: {},
    elapsedSeconds: {},
    currentIndex: 1,
    ...overrides,
  };
}

/** A spent daily budget, as the API reports it: resource-exhausted with the reset time. */
const spent = (retryAt: number) => ({
  code: 'resource-exhausted',
  reason: 'daily-budget',
  retryAt,
});

function mount(storage: Storage, transport: ProgressTransport, report = vi.fn()) {
  const stopTracking = trackLocalProgress(storage, 'device');
  const stopSync = connectProgressSync(storage, 'user', transport, report);
  cleanups.push(() => {
    stopSync();
    stopTracking();
  });
  return report;
}
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

describe('how often a record goes up', () => {
  /** A whole category's set: thousands of question ids, far past 16 KB. */
  const whole = (current: number) =>
    practice({
      questionIds: Array.from(
        { length: 2_000 },
        (_, index) => `law-114-${String(index).padStart(4, '0')}`,
      ),
      currentIndex: current,
    });

  it('uploads a large record at most every five minutes, at once when the page is hidden', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(whole(1)));
    const write = vi.fn(async (_id: string, record: ProgressRecord) => record);
    mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(whole(2)));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(
      LARGE_PROGRESS_INTERVAL_MS - PROGRESS_SYNC_INTERVAL_MS,
    );
    expect(write).toHaveBeenCalledTimes(2);
    // Leaving the page does not wait.
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(whole(3)));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    hidden.mockRestore();
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('uploads a small record about every minute', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const write = vi.fn(async (_id: string, record: ProgressRecord) => record);
    mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    storage.setItem(
      PRACTICE_SESSION_STORAGE_KEY,
      JSON.stringify(practice({ currentIndex: 0 })),
    );
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe('a record the server refuses for good', () => {
  const drafts = (selected: number) =>
    JSON.stringify({
      version: 2,
      scopes: Object.fromEntries(
        ['law:116', 'env:115'].map((paper) => [
          `paper:${paper}`,
          {
            [`${paper.replace(':', '-')}-01`]: {
              selected,
              elapsedSeconds: 20,
              startedAt: '2026-11-07',
            },
          },
        ]),
      ),
    });

  /** A flush that is not 立即同步: hiding the page sends what is waiting at once. */
  const leavePage = async () => {
    window.dispatchEvent(new Event('pagehide'));
    await settle();
  };
  const calls = (write: ReturnType<typeof vi.fn>, id: string) =>
    write.mock.calls.filter(([called]) => called === id).length;

  it('stays on this device, and the records after it still upload', async () => {
    const storage = memoryStorage();
    storage.setItem('shaneweb:quiz-progress', drafts(1));
    // A server rolled back past the newest year: that paper is not in its catalog.
    const write = vi.fn(async (id: string, record: ProgressRecord) => {
      if (id === 'paper-law-116') {
        throw { code: 'invalid-argument', reason: 'invalid-progress-id' };
      }
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(write.mock.calls.map(([id]) => id).sort()).toEqual([
      'paper-env-115',
      'paper-law-116',
    ]);
    expect(report).toHaveBeenLastCalledWith({
      status: 'error',
      error: '部分未完成作答無法同步，進度仍保存在本機。',
    });
    // The id itself is refused: a newer version of it is not sent, the other record is.
    storage.setItem('shaneweb:quiz-progress', drafts(2));
    notifyProgressChanged('shaneweb:quiz-progress');
    await leavePage();
    expect(calls(write, 'paper-law-116')).toBe(1);
    expect(calls(write, 'paper-env-115')).toBe(2);
    // 立即同步 tries it once more.
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(calls(write, 'paper-law-116')).toBe(2);
    await leavePage();
    expect(calls(write, 'paper-law-116')).toBe(2);
    expect(report).toHaveBeenLastCalledWith({
      status: 'error',
      error: '部分未完成作答無法同步，進度仍保存在本機。',
    });
  });

  it('sends a record refused for what it held again once a newer version of it exists', async () => {
    const storage = memoryStorage();
    storage.setItem('shaneweb:quiz-progress', drafts(1));
    const write = vi.fn(async (id: string, record: ProgressRecord) => {
      if (id === 'paper-law-116' && write.mock.calls.length <= 2) {
        throw { code: 'invalid-argument', reason: 'invalid-progress' };
      }
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    await leavePage();
    expect(calls(write, 'paper-law-116')).toBe(1);
    storage.setItem('shaneweb:quiz-progress', drafts(2));
    notifyProgressChanged('shaneweb:quiz-progress');
    await leavePage();
    expect(calls(write, 'paper-law-116')).toBe(2);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  const remoteCopy = (writer: string) => ({
    'paper-law-116': {
      version: 1,
      payload: JSON.stringify({
        'law-116-01': { selected: 3, elapsedSeconds: 30, startedAt: '2026-11-07' },
      }),
      updatedAt: Date.now() + 60_000,
      writer,
    },
  });

  async function refusedThenRead(records: Record<string, unknown>) {
    const storage = memoryStorage();
    storage.setItem('shaneweb:quiz-progress', drafts(1));
    let receiveRemote!: (records: Record<string, unknown>) => void;
    const write = vi.fn(async (id: string, record: ProgressRecord) => {
      if (id === 'paper-law-116') {
        throw { code: 'invalid-argument', reason: 'invalid-progress-id' };
      }
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receiveRemote = receive;
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(report).toHaveBeenLastCalledWith({
      status: 'error',
      error: '部分未完成作答無法同步，進度仍保存在本機。',
    });
    receiveRemote(records);
    await settle();
    return { write, report };
  }

  it('drops the refusal once this device takes a newer copy from the server', async () => {
    // Its own later copy, written through a newer deployment: no conflict, it is applied.
    const { write, report } = await refusedThenRead(remoteCopy('device'));
    expect(calls(write, 'paper-law-116')).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('drops the refusal when the cloud copy is kept in a conflict', async () => {
    const { write, report } = await refusedThenRead(remoteCopy('other-device'));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    window.dispatchEvent(
      new CustomEvent(PROGRESS_RESOLVE_EVENT, {
        detail: { id: 'paper-law-116', choice: 'remote' },
      }),
    );
    await settle();
    expect(calls(write, 'paper-law-116')).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('sends the local copy again when it is kept in a conflict, though its id was refused', async () => {
    const storage = memoryStorage();
    storage.setItem('shaneweb:quiz-progress', drafts(1));
    let receiveRemote!: (records: Record<string, unknown>) => void;
    // Refused by a rolled-back deployment; the next one, which another device wrote it
    // through, takes it.
    let rolledBack = true;
    const write = vi.fn(async (id: string, record: ProgressRecord) => {
      if (id === 'paper-law-116' && rolledBack) {
        throw { code: 'invalid-argument', reason: 'invalid-progress-id' };
      }
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receiveRemote = receive;
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    rolledBack = false;
    receiveRemote(remoteCopy('other-device'));
    await settle();
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    window.dispatchEvent(
      new CustomEvent(PROGRESS_RESOLVE_EVENT, {
        detail: { id: 'paper-law-116', choice: 'local' },
      }),
    );
    await settle();
    expect(calls(write, 'paper-law-116')).toBe(2);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('drops the refusal when the cloud already holds this copy, sent by another tab', async () => {
    const storage = memoryStorage();
    storage.setItem('shaneweb:quiz-progress', drafts(1));
    let receiveRemote!: (records: Record<string, unknown>) => void;
    const write = vi.fn(async (id: string, record: ProgressRecord) => {
      if (id === 'paper-law-116') {
        throw { code: 'invalid-argument', reason: 'invalid-progress-id' };
      }
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receiveRemote = receive;
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(report).toHaveBeenLastCalledWith({
      status: 'error',
      error: '部分未完成作答無法同步，進度仍保存在本機。',
    });
    // Tabs of one browser share the journal: the other tab sent the very copy this one holds.
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user') ?? '{}');
    receiveRemote({ 'paper-law-116': journal['paper-law-116'] });
    await settle();
    expect(calls(write, 'paper-law-116')).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('does not upload a record that the rest of the same read shows in conflict', async () => {
    const storage = memoryStorage();
    storage.setItem('shaneweb:quiz-progress', drafts(1));
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    let receiveRemote!: (records: Record<string, unknown>) => void;
    const write = vi.fn(async (id: string, record: ProgressRecord) => {
      if (id === 'paper-law-116' && calls(write, id) === 1) {
        throw { code: 'invalid-argument', reason: 'invalid-progress-id' };
      }
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receiveRemote = receive;
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(calls(write, 'practice')).toBe(1);
    // A newer answer of today's set, not sent yet.
    storage.setItem(
      PRACTICE_SESSION_STORAGE_KEY,
      JSON.stringify(practice({ currentIndex: 0 })),
    );
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    // One read: this device's own newer copy of the refused paper (taken, which drops its
    // refusal), then another device's copy of today's set (a conflict with the answer above).
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user') ?? '{}');
    receiveRemote({
      'paper-law-116': {
        ...journal['paper-law-116'],
        updatedAt: journal['paper-law-116'].updatedAt + 1,
      },
      practice: {
        version: 1,
        payload: JSON.stringify(practice({ currentIndex: 1, id: 'daily-2' })),
        updatedAt: Date.now() - 5_000,
        writer: 'other-device',
      },
    });
    await settle();
    expect(calls(write, 'practice')).toBe(1);
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: 'conflict',
        conflicts: [expect.objectContaining({ id: 'practice' })],
      }),
    );
    await leavePage();
    expect(calls(write, 'practice')).toBe(1);
  });
});

describe('a failure that names when to try again', () => {
  it('holds a refused upload for half an hour at most, whatever asks sooner, then uploads', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    // Hours away: the owner may lift the pause or raise the limit before then.
    const resetAt = Date.now() + 3 * HOUR;
    const recheckAt = Date.now() + 30 * 60_000;
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const write = vi
      .fn(async (_id: string, record: ProgressRecord) => record)
      .mockRejectedValueOnce(spent(resetAt));
    const report = mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    for (let minute = 0; minute < 29; minute++) {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await vi.advanceTimersByTimeAsync(recheckAt - Date.now() - 1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    expect(Date.now()).toBeLessThan(resetAt);
  });

  it('holds uploads after a refused read until then too', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const resetAt = Date.now() + 2 * HOUR;
    const storage = memoryStorage();
    let failRead!: (cause: unknown) => void;
    const write = vi.fn(async (_id: string, record: ProgressRecord) => record);
    mount(storage, {
      listen(receive, error) {
        receive({});
        failRead = error;
        return () => {};
      },
      write,
    });
    await settle();
    failRead(spent(resetAt));
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(write).not.toHaveBeenCalled();
    // Half an hour after the refusal at most, well before the reset.
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 6 * 60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBeLessThan(resetAt);
  });

  it('leaves an upload held back by a later refused read to the next read, which comes first', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const storage = memoryStorage();
    let failRead!: (cause: unknown) => void;
    const write = vi.fn(async (_id: string, record: ProgressRecord) => record);
    mount(storage, {
      listen(receive, error) {
        receive({});
        failRead = error;
        return () => {};
      },
      write,
    });
    await settle();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(10_000);
    // Refused while the upload waits: the bridge connects again at that time and reads first, so
    // this client does not upload then, ahead of a read that could show a conflict.
    failRead(spent(Date.now() + 2 * HOUR));
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(write).not.toHaveBeenCalled();
  });

  it('asks again within half an hour, however far ahead the time named is', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const write = vi
      .fn(async (_id: string, record: ProgressRecord) => record)
      .mockRejectedValueOnce(spent(Date.now() + 30 * 24 * HOUR));
    mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('still asks again when its timer runs while the clock reads just before the time', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const write = vi
      .fn(async (_id: string, record: ProgressRecord) => record)
      .mockRejectedValueOnce(spent(Date.now() + 3 * HOUR));
    mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    // A timer and Date.now() round differently, and a clock being corrected can fall behind, so
    // the timer for the next try can run while the clock still reads just before it.
    const clock = Date.now;
    const behind = vi.spyOn(Date, 'now').mockImplementation(() => clock() - 1);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(write).toHaveBeenCalledTimes(1);
    behind.mockRestore();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('asks again within seconds when its clock is already past the reset the server named', async () => {
    // This clock runs 300 ms ahead: it tried at the reset, which the server has not reached.
    vi.useFakeTimers({ now: new Date('2026-11-28T08:00:00.300Z') });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const write = vi
      .fn(async (_id: string, record: ProgressRecord) => record)
      .mockRejectedValueOnce(spent(Date.parse('2026-11-28T08:00:00Z')));
    const report = mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    // Not the five-minute quota pause.
    await vi.advanceTimersByTimeAsync(5_000 - 1);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('waits the quota pause, not a doubled one, once a clock far ahead is past the reset', async () => {
    // This clock runs 90 s ahead of the server's, so retries at the reset are refused for a
    // minute and a half; the 60 s of quick retries must not count toward the backoff.
    const resetAt = Date.parse('2026-11-28T08:00:00Z');
    vi.useFakeTimers({ now: resetAt - 20 * 60_000 });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const write = vi.fn(async (_id: string, record: ProgressRecord) => {
      if (Date.now() - 90_000 < resetAt) throw spent(resetAt);
      return record;
    });
    const report = mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    // At the reset, then every 5 s for a minute: 13 more tries, all refused.
    await vi.advanceTimersByTimeAsync(resetAt + 60_000 - Date.now());
    expect(write).toHaveBeenCalledTimes(14);
    // Then the five-minute quota pause, which the server's clock has passed by then.
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(write).toHaveBeenCalledTimes(14);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(15);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('keeps the usual backoff when the time named is sooner, or none is', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    // A throttle that clears in 30 s still waits the 5-minute quota pause.
    const write = vi
      .fn(async (_id: string, record: ProgressRecord) => record)
      .mockRejectedValueOnce({
        code: 'resource-exhausted',
        reason: 'rate-limited',
        retryAt: Date.now() + 30_000,
      })
      .mockRejectedValueOnce({ code: 'permission-denied', retryAt: 'soon' });
    mount(storage, {
      listen(receive) {
        receive({});
        return () => {};
      },
      write,
    });
    await settle();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    // Second refusal in a row: 2 minutes, a retryAt that is not a number changes nothing.
    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(write).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('says the cloud is unavailable, not the connection, on a deployment without the key', async () => {
    const storage = memoryStorage();
    const report = mount(storage, {
      listen(_receive, error) {
        error({ code: 'failed-precondition', reason: 'not-configured' });
        return () => {};
      },
      write: vi.fn(async (_id: string, record: ProgressRecord) => record),
    });
    await settle();
    expect(report).toHaveBeenLastCalledWith({
      status: 'error',
      error: '雲端同步暫時無法使用，紀錄都保存在這台裝置。',
    });
  });
});
