import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectProgressSync,
  PROGRESS_SYNC_INTERVAL_MS,
  trackLocalProgress,
  type ProgressTransport,
} from './progress-sync-client';
import type { ProgressRecord } from './progress-sync';
import { notifyProgressChanged, PROGRESS_SYNC_NOW_EVENT } from './progress-events';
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

describe('a failure that names when to try again', () => {
  it('holds a refused upload until then, whatever asks sooner, and uploads at once when it comes', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const resetAt = Date.now() + 3 * HOUR;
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
    for (let minute = 0; minute < 179; minute++) {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await vi.advanceTimersByTimeAsync(resetAt - Date.now() - 1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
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
    await vi.advanceTimersByTimeAsync(resetAt - Date.now());
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('believes a time a day or so ahead at most', async () => {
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
    await vi.advanceTimersByTimeAsync(26 * HOUR);
    expect(write).toHaveBeenCalledTimes(2);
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
});
