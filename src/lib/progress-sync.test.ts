import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectProgressSync, trackLocalProgress, PROGRESS_BASELINE_KEY, PROGRESS_SYNC_INTERVAL_MS, type ProgressTransport } from './progress-sync-client';
import { applyProgressRecord, captureProgress, compareProgress, parseProgressRecord, PROGRESS_JOURNAL_KEY, PROGRESS_OWNER_KEY, PROGRESS_WRITER_KEY, readLocalProgress, readProgressJournal, type ProgressRecord, type ProgressVersion } from './progress-sync';
import { notifyProgressChanged, PROGRESS_SYNC_NOW_EVENT } from './progress-events';
import { PRACTICE_SESSION_STORAGE_KEY, type PracticeSession } from '@/features/practice/practice-session';
import { QUIZ_PROGRESS_STORAGE_KEY } from '@/features/practice/mock-exam-progress';
import { summarizeMockExamDraft } from '@/features/practice/mock-exam';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach(stop => stop()); vi.useRealTimers(); });
function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return { get length() { return values.size; }, clear: () => values.clear(),
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); }, key: index => [...values.keys()][index] ?? null };
}
function practice(overrides: Partial<PracticeSession> = {}): PracticeSession {
  return { version: 1, id: 'daily-1', subject: 'law', rangeStart: 113, rangeEnd: 114, category: 'all',
    questionIds: ['law-114-01', 'law-114-02'], optionOrders: { 'law-114-01': [2, 0, 3, 1] },
    drafts: { 'law-114-02': 1 }, answers: { 'law-114-01': { selected: 2, correct: true } },
    eliminated: { 'law-114-02': [3] }, elapsedSeconds: { 'law-114-01': 42 }, currentIndex: 1, ...overrides };
}
const record = (payload: string | null, updatedAt = 100, writer = 'desktop'): ProgressRecord => ({ version: 1, payload, updatedAt, writer });
function server(initial: Record<string, ProgressRecord> = {}) {
  const records = { ...initial };
  const listeners = new Set<(records: Record<string, unknown>) => void>();
  const transport: ProgressTransport = {
    listen(receive) { listeners.add(receive); receive({ ...records }); return () => { listeners.delete(receive); }; },
    async write(id, next) {
      if (!records[id] || compareProgress(next, records[id]) > 0) records[id] = next;
      listeners.forEach(receive => receive({ ...records }));
      return records[id];
    },
  };
  return { records, transport };
}
function mount(storage: Storage, transport: ProgressTransport, uid = 'user', report = vi.fn()) {
  const stopTracking = trackLocalProgress(storage, 'device');
  const stopSync = connectProgressSync(storage, uid, transport, report);
  const stop = () => { stopSync(); stopTracking(); };
  cleanups.push(stop);
  return stop;
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe('cross-device unfinished practice', () => {
  it('hands daily questions, shuffled options, answer, elimination, time and position to a new device', async () => {
    const cloud = server();
    const desktop = memoryStorage();
    desktop.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const leave = mount(desktop, cloud.transport);
    await settle();
    leave();
    const phone = memoryStorage();
    mount(phone, cloud.transport);
    await settle();
    expect(JSON.parse(phone.getItem(PRACTICE_SESSION_STORAGE_KEY)!)).toEqual(practice());
    expect(JSON.parse(cloud.records.practice.payload!)).toEqual(practice());
  });

  it('returns edits from the second device and cannot resurrect a completed draft from a stale device', async () => {
    vi.useFakeTimers();
    const cloud = server({ practice: record(JSON.stringify(practice())) });
    const phone = memoryStorage();
    const stop = mount(phone, cloud.transport);
    await settle();
    phone.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice({ currentIndex: 0 })));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(JSON.parse(cloud.records.practice.payload!).currentIndex).toBe(0);
    phone.removeItem(PRACTICE_SESSION_STORAGE_KEY);
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(cloud.records.practice.payload).toBeNull();
    stop();
    const stale = memoryStorage();
    stale.setItem(PROGRESS_OWNER_KEY, 'user');
    stale.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    stale.setItem(PROGRESS_JOURNAL_KEY + 'user', JSON.stringify({ practice: record(JSON.stringify(practice())) }));
    stale.setItem(PROGRESS_BASELINE_KEY + 'user', JSON.stringify({ practice: record(JSON.stringify(practice())) }));
    mount(stale, cloud.transport);
    await settle();
    expect(stale.getItem(PRACTICE_SESSION_STORAGE_KEY)).toBeNull();
    expect(cloud.records.practice.payload).toBeNull();
  });

  it('syncs each mock paper independently and resumes the last opened question', async () => {
    const draft = { 'law-114-01': { elapsedSeconds: 18, startedAt: '2026-11-07', selected: 1, visitedAt: 200 },
      'law-114-02': { elapsedSeconds: 8, startedAt: '2026-11-07', eliminatedOptions: [2], visitedAt: 100 } };
    const cloud = server({ 'paper-law-114': record(JSON.stringify(draft)) });
    const phone = memoryStorage();
    phone.setItem(QUIZ_PROGRESS_STORAGE_KEY, JSON.stringify({ version: 2, scopes: { 'paper:env:114': { 'env-114-01': draft['law-114-01'] } } }));
    mount(phone, cloud.transport);
    await settle();
    const scopes = JSON.parse(phone.getItem(QUIZ_PROGRESS_STORAGE_KEY)!).scopes;
    expect(scopes['paper:law:114']).toEqual(draft);
    expect(scopes['paper:env:114']).toBeDefined();
    expect(summarizeMockExamDraft(scopes['paper:law:114'], Object.keys(draft)).resumeIndex).toBe(0);
    expect(cloud.records['paper-env-114']).toBeDefined();
  });

  it('keeps another account’s local work out of a newly signed-in account', async () => {
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const firstCloud = server();
    const stop = mount(storage, firstCloud.transport, 'first');
    await settle();
    stop();
    const otherCloud = server();
    const stopOther = mount(storage, otherCloud.transport, 'second');
    await settle();
    expect(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)).toBeNull();
    expect(otherCloud.records).toEqual({});
    stopOther();
    mount(storage, firstCloud.transport, 'first');
    await settle();
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!)).toEqual(practice());
  });

  it('takes, without asking, a newer server version that arrives during upload with the later change', async () => {
    const storage = memoryStorage();
    const old = record(JSON.stringify(practice()), 10);
    // A selection, not only another question open, made on the phone after this device's last change.
    const newer = record(JSON.stringify(practice({ currentIndex: 0, drafts: { 'law-114-02': 3 }, changedAt: { 'law-114-02': 15 } })), 20, 'phone');
    storage.setItem(PROGRESS_OWNER_KEY, 'user');
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, old.payload!);
    storage.setItem(PROGRESS_JOURNAL_KEY + 'user', JSON.stringify({ practice: old }));
    const write = vi.fn(async () => newer);
    const transport: ProgressTransport = { listen(receive) { receive({}); return () => {}; }, write };
    const report = vi.fn();
    mount(storage, transport, 'user', report);
    await settle();
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!).currentIndex).toBe(0);
    expect(readProgressJournal(storage, 'user').practice).toEqual(parseProgressRecord('practice', newer));
    expect(write).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('batches repeated local changes for a minute and allows an immediate sync', async () => {
    vi.useFakeTimers();
    const cloud = server();
    const write = vi.fn(cloud.transport.write);
    const storage = memoryStorage();
    const report = vi.fn();
    mount(storage, { ...cloud.transport, write }, 'user', report);
    await settle();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    await vi.advanceTimersByTimeAsync(30_000);
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice({ currentIndex: 0 })));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    expect(write).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({ status: 'pending', error: '' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(cloud.records.practice.payload!).currentIndex).toBe(0);
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('backs off after a quota error without losing local progress', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const cloud = server();
    const write = vi.fn(cloud.transport.write).mockRejectedValueOnce({ code: 'resource-exhausted' });
    const report = vi.fn();
    mount(storage, { ...cloud.transport, write }, 'user', report);
    await settle();
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringContaining('用量') }));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await vi.advanceTimersByTimeAsync(299_999);
    expect(write).toHaveBeenCalledTimes(1);
    expect(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('keeps local edits made while an upload is in flight and waits before the next upload', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    let finish!: (record: ProgressRecord) => void;
    const write = vi.fn()
      .mockImplementationOnce((_id: string, entry: ProgressRecord) => new Promise<ProgressRecord>(resolve => { finish = () => resolve(entry); }))
      .mockImplementation(async (_id: string, entry: ProgressRecord) => entry);
    const transport: ProgressTransport = { listen(receive) { receive({}); return () => {}; }, write };
    const report = vi.fn();
    mount(storage, transport, 'user', report);
    await settle();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice({ currentIndex: 0 })));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    finish(record(null));
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'pending', error: '' });
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(2);
    expect(JSON.parse(write.mock.calls[1][1].payload).currentIndex).toBe(0);
  });

  it('merges without asking when both devices changed: each question keeps its later change', async () => {
    const initial = record(JSON.stringify(practice()), 10, 'desktop');
    // Here: moved to the first question and struck out an option of the second, later than the
    // phone's change. The phone: cleared the second question's selection.
    const local = record(JSON.stringify(practice({ currentIndex: 0, eliminated: { 'law-114-02': [0, 3] }, changedAt: { 'law-114-02': 25 } })), 30, 'desktop');
    const remote = record(JSON.stringify(practice({ currentIndex: 1, drafts: {}, changedAt: { 'law-114-02': 20 } })), 20, 'phone');
    const storage = memoryStorage();
    storage.setItem(PROGRESS_OWNER_KEY, 'user');
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, local.payload!);
    storage.setItem(PROGRESS_JOURNAL_KEY + 'user', JSON.stringify({ practice: local }));
    // Saved by a tab of an older release: the work in it cannot be told.
    storage.setItem(PROGRESS_BASELINE_KEY + 'user', JSON.stringify({ practice: initial }));
    const cloud = server({ practice: remote });
    const report = vi.fn();
    mount(storage, cloud.transport, 'user', report);
    await settle();
    expect(JSON.parse(cloud.records.practice.payload!)).toMatchObject({ currentIndex: 0, drafts: { 'law-114-02': 1 }, eliminated: { 'law-114-02': [0, 3] } });
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!).currentIndex).toBe(0);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes the other device’s change when this device only moved to another question since', async () => {
    const initial = record(JSON.stringify(practice()), 10, 'desktop');
    const local = record(JSON.stringify(practice({ currentIndex: 0 })), 20, 'desktop');
    const remote = record(JSON.stringify(practice({ currentIndex: 1, drafts: {}, changedAt: { 'law-114-02': 15 } })), 30, 'phone');
    const storage = memoryStorage();
    storage.setItem(PROGRESS_OWNER_KEY, 'user');
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, local.payload!);
    storage.setItem(PROGRESS_JOURNAL_KEY + 'user', JSON.stringify({ practice: local }));
    storage.setItem(PROGRESS_BASELINE_KEY + 'user', JSON.stringify({ practice: initial }));
    const cloud = server({ practice: remote });
    const report = vi.fn();
    mount(storage, cloud.transport, 'user', report);
    await settle();
    expect(cloud.records.practice).toEqual(remote);
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!)).toMatchObject({ currentIndex: 1, drafts: {} });
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('keeps local progress after a denied write and retries after a pause, not on focus', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const cloud = server();
    const write = vi.fn(cloud.transport.write).mockRejectedValueOnce(new Error('permission-denied'));
    const report = vi.fn();
    mount(storage, { ...cloud.transport, write }, 'user', report);
    await settle();
    expect(report).toHaveBeenLastCalledWith({ status: 'error', error: '未完成作答暫時無法同步，進度仍保存在本機，稍後會自動再試。' });
    expect(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)).not.toBeNull();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(cloud.records.practice.payload).not.toBeNull();
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('backs off repeated denied writes instead of retrying on every focus', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const cloud = server();
    const write = vi.fn(async () => { throw { code: 'permission-denied' }; });
    const report = vi.fn();
    mount(storage, { ...cloud.transport, write }, 'user', report);
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    // Going online or 立即同步 cannot fix a refusal either.
    for (let halfMinute = 0; halfMinute < 120; halfMinute++) {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
      await vi.advanceTimersByTimeAsync(30_000);
    }
    // Tries at 0, 1, 3, 7, 15 and 31 minutes; the next pause is capped at 30 minutes.
    expect(write).toHaveBeenCalledTimes(6);
    expect(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)).not.toBeNull();
    expect(report).toHaveBeenLastCalledWith({ status: 'error', error: '未完成作答暫時無法同步，進度仍保存在本機，稍後會自動再試。' });
  });

  it('retries a write that had no network at once when back online or on 立即同步', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const cloud = server();
    let offline = true;
    const write = vi.fn(async (id: string, next: ProgressRecord, base: ProgressVersion | null) => {
      if (offline) throw { code: 'unavailable' };
      return cloud.transport.write(id, next, base);
    });
    const report = vi.fn();
    mount(storage, { ...cloud.transport, write }, 'user', report);
    await settle();
    // Offline: tries at 0, 1 and 3 minutes, then 立即同步 tries once more; focus waits.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(write).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(write).toHaveBeenCalledTimes(4);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(write).toHaveBeenCalledTimes(4);
    offline = false;
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(write).toHaveBeenCalledTimes(5);
    expect(cloud.records.practice.payload).not.toBeNull();
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('uses deterministic tie breaking and durable tombstones for removed drafts, and uploads a set with no work as it is', () => {
    expect(compareProgress(record(null, 5, 'b'), record(null, 5, 'a'))).toBeGreaterThan(0);
    expect(captureProgress({ practice: record('old', 100) }, {}, 'phone', 50).practice).toEqual(record(null, 101, 'phone'));
    expect(parseProgressRecord('invalid', record(null))).toBeNull();
    expect(parseProgressRecord('practice', record('garbage'))).toBeNull();
    const storage = memoryStorage();
    // A set finished, abandoned or freshly drawn holds no work, and goes up as the set it is:
    // the clear, or the draw, is the change.
    const blank = practice({ drafts: {}, answers: {}, eliminated: {}, elapsedSeconds: {}, currentIndex: 0, startAt: 40, resetAt: 90 });
    applyProgressRecord(storage, 'practice', record(JSON.stringify(blank)));
    const local = readLocalProgress(storage);
    expect(Object.keys(local)).toEqual(['practice']);
    expect(JSON.parse(local.practice)).toEqual(blank);
  });

  it('does not connect or overwrite local work if its journal could not be saved', () => {
    // No tab of this browser has kept a journal, or one has and the capture again finds storage full.
    for (const writer of [null, 'device']) {
      const storage = memoryStorage();
      storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
      if (writer) {
        storage.setItem(PROGRESS_WRITER_KEY, writer);
        const set = storage.setItem.bind(storage);
        vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
          if (key.startsWith(PROGRESS_JOURNAL_KEY)) throw new DOMException('full', 'QuotaExceededError');
          set(key, value);
        });
      }
      const cloud = server({ practice: record(null, 1000) });
      const listen = vi.fn(cloud.transport.listen);
      expect(() => connectProgressSync(storage, 'user', { ...cloud.transport, listen }, vi.fn())).toThrow('journal');
      expect(listen).not.toHaveBeenCalled();
      expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!)).toEqual(practice());
    }
  });

  it('captures a journal left behind this browser’s drafts again before it connects', () => {
    // A capture failed while storage was full, or a tab of an older release rewrote the journal.
    const storage = memoryStorage();
    storage.setItem(PROGRESS_WRITER_KEY, 'device');
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const cloud = server();
    const listen = vi.fn(cloud.transport.listen);
    cleanups.push(connectProgressSync(storage, 'user', { ...cloud.transport, listen }, vi.fn()));
    expect(listen).toHaveBeenCalledTimes(1);
    const captured = readProgressJournal(storage, 'user').practice;
    expect(captured.writer).toBe('device');
    expect(JSON.parse(captured.payload!)).toEqual(practice());
  });

  it('rolls an unsuccessful account switch back without associating old drafts with the new account', () => {
    const storage = memoryStorage();
    storage.setItem(PROGRESS_OWNER_KEY, 'first');
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    cleanups.push(trackLocalProgress(storage, 'desktop'));
    const set = storage.setItem.bind(storage);
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (key === PROGRESS_OWNER_KEY && value === 'second') throw new Error('quota');
      set(key, value);
    });
    expect(() => connectProgressSync(storage, 'second', server().transport, vi.fn())).toThrow('quota');
    expect(storage.getItem(PROGRESS_OWNER_KEY)).toBe('first');
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!)).toEqual(practice());
    expect(storage.getItem(PROGRESS_JOURNAL_KEY + 'second')).toBeNull();
  });
});
