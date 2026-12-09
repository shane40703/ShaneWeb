import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectProgressSync,
  LARGE_PROGRESS_INTERVAL_MS,
  PROGRESS_SYNC_INTERVAL_MS,
  trackLocalProgress,
  type ProgressTransport,
} from './progress-sync-client';
import {
  keepsStoredProgress,
  type ProgressRecord,
  type ProgressVersion,
} from './progress-sync';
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
    // A newer answer of today's set, not sent yet: a selection, not only a move to another question.
    storage.setItem(
      PRACTICE_SESSION_STORAGE_KEY,
      JSON.stringify(practice({ currentIndex: 0, drafts: { 'law-114-02': 3 } })),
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

describe('an upload built on a version the server no longer holds', () => {
  const NOW = Date.parse('2026-12-09T05:00:00Z');
  const ID = 'paper-law-114';
  const paper = (selected: number) =>
    JSON.stringify({
      'law-114-01': { selected, elapsedSeconds: 20, startedAt: '2026-11-07' },
    });
  /** The mock-exam drafts in storage: this paper's, or none once 交卷 cleared it. */
  const drafts = (payload: string | null) =>
    JSON.stringify({
      version: 2,
      scopes: payload === null ? {} : { 'paper:law:114': JSON.parse(payload) },
    });
  const draftHere = (storage: Storage) =>
    JSON.parse(storage.getItem('shaneweb:quiz-progress')!).scopes['paper:law:114'];
  /** The server's compare-and-set over `records`, base check included. */
  const serverWrite = (records: Record<string, ProgressRecord>) =>
    vi.fn(async (id: string, record: ProgressRecord, base: ProgressVersion | null) => {
      if (!records[id] || !keepsStoredProgress(records[id], record, base)) {
        records[id] = record;
      }
      return records[id];
    });

  /**
   * This device took the phone's draft an hour ago. The phone has uploaded a newer one since,
   * which this device has not read, and its clock runs behind this device's.
   */
  async function staleDevice() {
    vi.useFakeTimers({ now: NOW });
    const taken: ProgressRecord = {
      version: 1,
      payload: paper(1),
      updatedAt: NOW - HOUR,
      writer: 'phone',
    };
    const records: Record<string, ProgressRecord> = { [ID]: taken };
    const write = serverWrite(records);
    const storage = memoryStorage();
    let read!: (changed: Record<string, unknown>) => void;
    const report = mount(storage, {
      listen(receive) {
        read = receive;
        receive({ ...records });
        return () => {};
      },
      write,
    });
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(paper(1)));
    const newer: ProgressRecord = {
      version: 1,
      payload: paper(2),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    records[ID] = newer;
    return { storage, records, write, report, taken, newer, read };
  }
  /** Changes this paper's draft here, then 立即同步. */
  async function upload(storage: Storage, payload: string | null) {
    storage.setItem('shaneweb:quiz-progress', drafts(payload));
    notifyProgressChanged('shaneweb:quiz-progress');
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
  }
  const resolve = async (choice: 'local' | 'remote') => {
    window.dispatchEvent(
      new CustomEvent(PROGRESS_RESOLVE_EVENT, { detail: { id: ID, choice } }),
    );
    await settle();
  };

  it('asks which to keep, instead of overwriting the newer draft, when its later clock edits an older one', async () => {
    const { storage, records, write, report, taken, newer } = await staleDevice();
    await upload(storage, paper(3));
    expect(write).toHaveBeenCalledTimes(1);
    const [id, sent, base] = write.mock.calls[0];
    expect(id).toBe(ID);
    expect(sent).toMatchObject({ updatedAt: NOW, writer: 'device' });
    expect(JSON.parse(sent.payload!)).toEqual(JSON.parse(paper(3)));
    expect(base).toEqual({ updatedAt: taken.updatedAt, writer: 'phone' });
    // The phone's draft stays on the server, and this device's edit stays here.
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3)));
    expect(report).toHaveBeenLastCalledWith({
      status: 'conflict',
      error: '本機與雲端都有不同進度，請選擇要保留哪一份。',
      conflicts: [{ id: ID, localUpdatedAt: NOW, remoteUpdatedAt: newer.updatedAt }],
    });
  });

  it('asks the same when 交卷 cleared the draft here, and says which side is cleared', async () => {
    const { storage, records, write, report, taken, newer } = await staleDevice();
    await upload(storage, null);
    expect(write).toHaveBeenCalledWith(
      ID,
      { version: 1, payload: null, updatedAt: NOW, writer: 'device' },
      { updatedAt: taken.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toEqual(newer);
    expect(storage.getItem('shaneweb:quiz-progress')).toBe(drafts(null));
    expect(report).toHaveBeenLastCalledWith({
      status: 'conflict',
      error: '本機與雲端的進度不同，請選擇要保留哪一份。',
      conflicts: [
        {
          id: ID,
          localUpdatedAt: NOW,
          remoteUpdatedAt: newer.updatedAt,
          cleared: 'local',
        },
      ],
    });
  });

  it('sends this device’s copy again on 保留本機進度, built on the version it was shown, and the server takes it', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    await upload(storage, null);
    await resolve('local');
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      { version: 1, payload: null, updatedAt: NOW + 1, writer: 'device' },
      { updatedAt: newer.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toEqual({
      version: 1,
      payload: null,
      updatedAt: NOW + 1,
      writer: 'device',
    });
    expect(storage.getItem('shaneweb:quiz-progress')).toBe(drafts(null));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes the other device’s draft on 保留雲端進度, sending nothing', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    await upload(storage, paper(3));
    await resolve('remote');
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('stops showing the conflict once a read finds it settled, as by a choice in another tab', async () => {
    const { storage, records, write, report, read } = await staleDevice();
    await upload(storage, paper(3));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    // 保留本機進度 in another tab of this browser: the server now holds this browser's copy.
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user')!);
    records[ID] = { ...journal[ID], updatedAt: journal[ID].updatedAt + 1 };
    read({ [ID]: records[ID] });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('sends, from a tab that read nothing since, the version another tab of this browser took', async () => {
    vi.useFakeTimers({ now: NOW });
    const taken: ProgressRecord = {
      version: 1,
      payload: paper(1),
      updatedAt: NOW - HOUR,
      writer: 'phone',
    };
    const records: Record<string, ProgressRecord> = { [ID]: taken };
    const write = serverWrite(records);
    const storage = memoryStorage();
    // Two tabs of this browser: only the visible one reads the server after connecting.
    const background = mount(storage, {
      listen(receive) {
        receive({ ...records });
        return () => {};
      },
      write,
    });
    let read!: (changed: Record<string, unknown>) => void;
    const visible = mount(storage, {
      listen(receive) {
        read = receive;
        receive({ ...records });
        return () => {};
      },
      write,
    });
    await settle();
    const newer: ProgressRecord = {
      version: 1,
      payload: paper(2),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    records[ID] = newer;
    read({ [ID]: newer });
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    // An answer on top of the phone's draft. Leaving the page sends it, the background tab first.
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0][2]).toEqual({
      updatedAt: newer.updatedAt,
      writer: 'phone',
    });
    expect(records[ID]).toMatchObject({ updatedAt: NOW, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    expect(background).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    expect(visible).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  /**
   * Today's set and this paper, in that order, wait to go up in `tabs` tabs of this browser: it
   * answered both since it took the phone's draft an hour ago, and the phone has uploaded a newer
   * draft since. The first `held` tabs' uploads of today's set wait until release().
   */
  async function queuedBehindPractice(tabs: number, held: number) {
    vi.useFakeTimers({ now: NOW });
    const taken: ProgressRecord = {
      version: 1,
      payload: paper(1),
      updatedAt: NOW - HOUR,
      writer: 'phone',
    };
    const records: Record<string, ProgressRecord> = { [ID]: taken };
    const server = serverWrite(records);
    let release!: () => void;
    const hold = new Promise<void>((done) => {
      release = done;
    });
    let holding = false;
    const storage = memoryStorage();
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(practice()));
    const reads: Array<(changed: Record<string, unknown>) => void> = [];
    const reports = Array.from({ length: tabs }, (_, tab) =>
      mount(storage, {
        listen(receive) {
          reads.push(receive);
          receive({ ...records });
          return () => {};
        },
        async write(id, record, base) {
          if (holding && tab < held && id === 'practice') await hold;
          return server(id, record, base);
        },
      }),
    );
    await settle();
    const newer: ProgressRecord = {
      version: 1,
      payload: paper(2),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    records[ID] = newer;
    holding = true;
    storage.setItem(
      PRACTICE_SESSION_STORAGE_KEY,
      JSON.stringify(practice({ currentIndex: 0 })),
    );
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    return { storage, records, reports, reads, newer, release };
  }

  it('keeps the cloud copy chosen while a flush waited to send this device’s copy', async () => {
    const { storage, records, reports, reads, newer, release } =
      await queuedBehindPractice(1, 1);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    // The read 立即同步 also starts shows the conflict, and the person keeps the phone's draft.
    reads[0]({ [ID]: newer });
    await settle();
    expect(reports[0]).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    await resolve('remote');
    release();
    await settle();
    await settle();
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    expect(reports[0]).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('keeps the cloud copy chosen in another tab while this tab’s flush waited to send its copy', async () => {
    // Leaving the page: the first tab's upload of today's set is slow, the second shows the conflict.
    const { storage, records, reports, newer, release } = await queuedBehindPractice(
      2,
      1,
    );
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(reports[1]).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    await resolve('remote');
    release();
    await settle();
    await settle();
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
  });

  /**
   * Two tabs of this browser took the phone's draft an hour ago. The phone has uploaded a newer
   * one since, which the second tab has read and taken. lateRead(): the first tab's read, begun
   * before the phone's upload, comes in now.
   */
  async function newerTakenInAnotherTab() {
    vi.useFakeTimers({ now: NOW });
    const taken: ProgressRecord = {
      version: 1,
      payload: paper(1),
      updatedAt: NOW - HOUR,
      writer: 'phone',
    };
    const records: Record<string, ProgressRecord> = { [ID]: taken };
    const write = serverWrite(records);
    const storage = memoryStorage();
    const reads: Array<(changed: Record<string, unknown>) => void> = [];
    const reports = [0, 1].map(() =>
      mount(storage, {
        listen(receive) {
          reads.push(receive);
          receive({ ...records });
          return () => {};
        },
        write,
      }),
    );
    await settle();
    const newer: ProgressRecord = {
      version: 1,
      payload: paper(2),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    records[ID] = newer;
    reads[1]({ [ID]: newer });
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    const lateRead = async () => {
      reads[0]({ [ID]: taken });
      await settle();
    };
    return { storage, records, write, reports, newer, lateRead };
  }

  it('builds on the newer version another tab took when a read begun before it comes in late', async () => {
    const { storage, records, write, reports, newer, lateRead } =
      await newerTakenInAnotherTab();
    await lateRead();
    await upload(storage, paper(3));
    expect(write).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: NOW, writer: 'device' }),
      { updatedAt: newer.updatedAt, writer: 'phone' },
    );
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    for (const report of reports) {
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
  });

  it('raises no conflict over an answer on the newer version when a read begun before it comes in late', async () => {
    const { storage, records, reports, lateRead } = await newerTakenInAnotherTab();
    // An answer on top of the phone's newer draft, not sent yet.
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    await lateRead();
    expect(reports[0]).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    for (const report of reports) {
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
  });

  /** What 保留雲端進度 in another tab of this browser stores; `notify`: its storage event comes. */
  function cloudKeptInAnotherTab(
    storage: Storage,
    remote: ProgressRecord,
    notify = true,
  ) {
    const baseline = JSON.parse(
      storage.getItem('shaneweb:progress-baseline:user') ?? '{}',
    );
    storage.setItem(
      'shaneweb:progress-baseline:user',
      JSON.stringify({
        ...baseline,
        [ID]: { updatedAt: remote.updatedAt, writer: remote.writer },
      }),
    );
    storage.setItem('shaneweb:quiz-progress', drafts(remote.payload));
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user')!);
    storage.setItem(
      'shaneweb:progress-journal:user',
      JSON.stringify({ ...journal, [ID]: remote }),
    );
    if (notify) {
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'shaneweb:progress-journal:user' }),
      );
    }
  }

  it('stops showing a conflict once another tab keeps the cloud copy, instead of turning its sides around', async () => {
    const { storage, records, report, newer } = await staleDevice();
    // The phone handed the paper in: its newer copy is the cleared draft.
    const handedIn: ProgressRecord = { ...newer, payload: null };
    records[ID] = handedIn;
    await upload(storage, paper(3));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: 'conflict',
        conflicts: [expect.objectContaining({ cleared: 'remote' })],
      }),
    );
    report.mockClear();
    cloudKeptInAnotherTab(storage, handedIn);
    await settle();
    expect(report).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    expect(report).toHaveBeenLastCalledWith({ status: 'pending', error: '' });
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(records[ID]).toEqual(handedIn);
    expect(storage.getItem('shaneweb:quiz-progress')).toBe(drafts(null));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('does not act on a conflict another tab settled before its storage event came', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    await upload(storage, paper(3));
    cloudKeptInAnotherTab(storage, newer, false);
    // 保留本機進度 here would send the phone's copy, now in the journal, as the phone's newest.
    await resolve('local');
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    // So the phone's next answer, built on its copy, still goes up.
    const answered: ProgressRecord = {
      ...newer,
      payload: paper(4),
      updatedAt: NOW - 30_000,
    };
    await write(ID, answered, { updatedAt: newer.updatedAt, writer: 'phone' });
    expect(records[ID]).toEqual(answered);
  });

  it('stops showing a conflict a read settled while a failed upload waits to try again', async () => {
    const { storage, records, write, report, read } = await staleDevice();
    write.mockRejectedValueOnce({ code: 'internal' });
    await upload(storage, paper(3));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    read({ [ID]: records[ID] });
    await settle();
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    // 保留本機進度 in another tab of this browser: the server now holds this browser's copy.
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user')!);
    records[ID] = { ...journal[ID], updatedAt: journal[ID].updatedAt + 1 };
    read({ [ID]: records[ID] });
    await settle();
    expect(report).toHaveBeenLastCalledWith({ status: 'pending', error: '' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  /**
   * This paper's draft after `paper(selected)` with only what its page records by itself changed:
   * more seconds, when a question was opened and last changed, and another question opened.
   */
  const timed = (selected: number) =>
    JSON.stringify({
      'law-114-01': {
        selected,
        elapsedSeconds: 95,
        startedAt: '2026-11-07',
        updatedAt: '2026-12-09T05:00:00.000Z',
        visitedAt: NOW,
      },
      'law-114-02': { elapsedSeconds: 0, startedAt: '2026-12-09T05:00:00.000Z' },
    });
  const noConflict = (report: ReturnType<typeof vi.fn>) =>
    expect(report).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );

  it('takes the other device’s draft unasked when this device only kept time on it, as when left open on a question', async () => {
    const { storage, records, write, report, taken, newer } = await staleDevice();
    // The screen locks on the question page: the seconds counted on it are saved and sent.
    await upload(storage, timed(1));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][2]).toEqual({
      updatedAt: taken.updatedAt,
      writer: 'phone',
    });
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    noConflict(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('takes the other device’s 交卷 unasked when this device only kept time on the paper', async () => {
    const { storage, records, report, newer } = await staleDevice();
    const handedIn: ProgressRecord = { ...newer, payload: null };
    records[ID] = handedIn;
    await upload(storage, timed(1));
    expect(records[ID]).toEqual(handedIn);
    expect(storage.getItem('shaneweb:quiz-progress')).toBe(drafts(null));
    noConflict(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes the other device’s draft unasked on a read when this device only opened a question since', async () => {
    const { storage, write, report, newer, read } = await staleDevice();
    // 繼續作答 opens the last question before the phone's last answer has come in.
    storage.setItem('shaneweb:quiz-progress', drafts(timed(1)));
    notifyProgressChanged('shaneweb:quiz-progress');
    read({ [ID]: newer });
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).not.toHaveBeenCalled();
    noConflict(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('sends this device’s answer again unasked when the other device only kept time on its copy', async () => {
    const { storage, records, write, report, taken } = await staleDevice();
    // The phone, left open on the paper, saved its seconds when its screen locked.
    const phoneTimed: ProgressRecord = {
      version: 1,
      payload: timed(1),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    records[ID] = phoneTimed;
    await upload(storage, paper(3));
    await settle();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0][2]).toEqual({
      updatedAt: taken.updatedAt,
      writer: 'phone',
    });
    expect(write.mock.calls[1][2]).toEqual({
      updatedAt: phoneTimed.updatedAt,
      writer: 'phone',
    });
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 1, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3)));
    noConflict(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes the other device’s copy when neither did more than keep time', async () => {
    const { storage, records, report, newer } = await staleDevice();
    const phoneTimed: ProgressRecord = { ...newer, payload: timed(1) };
    records[ID] = phoneTimed;
    const here = JSON.parse(timed(1));
    here['law-114-01'].elapsedSeconds = 300;
    await upload(storage, JSON.stringify(here));
    expect(records[ID]).toEqual(phoneTimed);
    expect(draftHere(storage)).toEqual(JSON.parse(timed(1)));
    noConflict(report);
  });

  it('still asks when both devices answered since, though only one kept time', async () => {
    const { storage, records, report, newer } = await staleDevice();
    const here = JSON.parse(timed(1));
    here['law-114-02'].selected = 0;
    await upload(storage, JSON.stringify(here));
    expect(records[ID]).toEqual(newer);
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
  });

  it('still asks when the version this browser took was saved without its work, as by a tab of an older release', async () => {
    const { storage, records, report, newer } = await staleDevice();
    const key = 'shaneweb:progress-baseline:user';
    const saved = JSON.parse(storage.getItem(key)!);
    expect(saved[ID].work).toEqual(expect.any(String));
    storage.setItem(
      key,
      JSON.stringify({
        [ID]: { updatedAt: saved[ID].updatedAt, writer: saved[ID].writer },
      }),
    );
    await upload(storage, timed(1));
    expect(records[ID]).toEqual(newer);
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
  });

  it('treats a daily set the same: moving to another question and its seconds are no work', async () => {
    vi.useFakeTimers({ now: NOW });
    const taken: ProgressRecord = {
      version: 1,
      payload: JSON.stringify(practice()),
      updatedAt: NOW - HOUR,
      writer: 'phone',
    };
    const records: Record<string, ProgressRecord> = { practice: taken };
    const write = serverWrite(records);
    const storage = memoryStorage();
    const report = mount(storage, {
      listen(receive) {
        receive({ ...records });
        return () => {};
      },
      write,
    });
    await settle();
    const answered = practice({
      answers: {
        'law-114-01': { selected: 2, correct: true },
        'law-114-02': { selected: 0, correct: false },
      },
    });
    records.practice = {
      version: 1,
      payload: JSON.stringify(answered),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    storage.setItem(
      PRACTICE_SESSION_STORAGE_KEY,
      JSON.stringify(practice({ currentIndex: 0, elapsedSeconds: { 'law-114-01': 30 } })),
    );
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(records.practice.writer).toBe('phone');
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!)).toEqual(answered);
    noConflict(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes the other device’s copy unasked when it holds the same answers, as when this device’s upload got there but its answer was lost', async () => {
    const { storage, records, write, report, taken, read } = await staleDevice();
    records[ID] = taken;
    // This device's answer reaches the server, but the network goes down before the answer comes.
    write.mockImplementationOnce(async (id, record) => {
      records[id] = record;
      throw { code: 'unavailable' };
    });
    await upload(storage, paper(3));
    expect(records[ID]).toMatchObject({ updatedAt: NOW, writer: 'device' });
    // The other device continued from it, and only opened a question there.
    const visited: ProgressRecord = {
      version: 1,
      payload: timed(3),
      updatedAt: NOW + 30_000,
      writer: 'computer',
    };
    records[ID] = visited;
    read({ [ID]: visited });
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(timed(3)));
    noConflict(report);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(visited);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('sends this device’s answer at once, newer than the other device’s copy, when a read finds that device only kept time with its clock ahead', async () => {
    const { storage, records, write, report, read } = await staleDevice();
    // An answer here, not sent yet. The phone, left open with its clock ten minutes ahead,
    // saved its seconds, and a read brings that.
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    const phoneTimed: ProgressRecord = {
      version: 1,
      payload: timed(1),
      updatedAt: NOW + 10 * 60_000,
      writer: 'phone',
    };
    records[ID] = phoneTimed;
    read({ [ID]: phoneTimed });
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: phoneTimed.updatedAt + 1, writer: 'device' }),
      { updatedAt: phoneTimed.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toMatchObject({
      updatedAt: phoneTimed.updatedAt + 1,
      writer: 'device',
    });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3)));
    noConflict(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  /** Storage that is full the next time `key` is saved, and only then. */
  function fullOnce(storage: Storage, key: string) {
    const save = storage.setItem;
    let full = true;
    storage.setItem = (saved, value) => {
      if (full && saved === key) {
        full = false;
        throw new DOMException('Storage is full', 'QuotaExceededError');
      }
      save(saved, value);
    };
  }

  it('sends this device’s answer again later when saving it on top of the other device’s copy fails, as when storage is full', async () => {
    const { storage, records, write, report } = await staleDevice();
    // The phone, left open with its clock a minute ahead, saved its seconds.
    records[ID] = {
      version: 1,
      payload: timed(1),
      updatedAt: NOW + 60_000,
      writer: 'phone',
    };
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    fullOnce(storage, 'shaneweb:progress-journal:user');
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 60_001, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('still sends this device’s copy on 保留本機進度 chosen again after storage was full the first time', async () => {
    const { storage, records, report, newer } = await staleDevice();
    // The phone's clock runs a minute ahead of this device's.
    records[ID] = { ...newer, updatedAt: NOW + 60_000 };
    await upload(storage, paper(3));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    fullOnce(storage, 'shaneweb:progress-journal:user');
    await resolve('local');
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    // Back on the page, the card shows the choice again.
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    await resolve('local');
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 60_001, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('still takes the cloud copy on 保留雲端進度 chosen again after storage was full the first time', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    await upload(storage, paper(3));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    fullOnce(storage, 'shaneweb:quiz-progress');
    await resolve('remote');
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    // Back on the page, the card shows the choice again.
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    await resolve('remote');
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    // This device's copy, newer by its clock, never goes up over the one chosen.
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  /**
   * Two tabs of this browser took the phone's draft an hour ago. The server answers each write
   * at once, but the first tab takes its answers in only after release(), as when suspended.
   */
  async function slowFirstTab() {
    vi.useFakeTimers({ now: NOW });
    const taken: ProgressRecord = {
      version: 1,
      payload: paper(1),
      updatedAt: NOW - HOUR,
      writer: 'phone',
    };
    const records: Record<string, ProgressRecord> = { [ID]: taken };
    const server = serverWrite(records);
    let release!: () => void;
    const late = new Promise<void>((done) => {
      release = done;
    });
    const storage = memoryStorage();
    const reads: Array<(changed: Record<string, unknown>) => void> = [];
    const reports = [0, 1].map((tab) =>
      mount(storage, {
        listen(receive) {
          reads.push(receive);
          receive({ ...records });
          return () => {};
        },
        async write(id, record, base) {
          const answer = await server(id, record, base);
          if (tab === 0) await late;
          return answer;
        },
      }),
    );
    await settle();
    return { storage, records, server, reports, reads, release };
  }
  const baselineHere = (storage: Storage) =>
    JSON.parse(storage.getItem('shaneweb:progress-baseline:user')!)[ID];

  it('does not go back to an older copy when a refused write’s answer comes in after another tab took a newer one', async () => {
    const { storage, records, reports, reads, release } = await slowFirstTab();
    // The phone answered again. This device, left open on the paper, saves only its seconds
    // when its screen locks, and both tabs send that: the server keeps the phone's copy.
    records[ID] = {
      version: 1,
      payload: paper(2),
      updatedAt: NOW - 60_000,
      writer: 'phone',
    };
    storage.setItem('shaneweb:quiz-progress', drafts(timed(1)));
    notifyProgressChanged('shaneweb:quiz-progress');
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(paper(2)));
    // The phone answers once more, the second tab takes that, and this device keeps time on it.
    const newest: ProgressRecord = {
      version: 1,
      payload: paper(3),
      updatedAt: NOW + 60_000,
      writer: 'phone',
    };
    records[ID] = newest;
    reads[1]({ [ID]: newest });
    await settle();
    vi.setSystemTime(NOW + 2 * 60_000);
    storage.setItem('shaneweb:quiz-progress', drafts(timed(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    // Only now does the first tab take in its answer: the phone's previous copy.
    release();
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(timed(3)));
    expect(baselineHere(storage)).toMatchObject({
      updatedAt: newest.updatedAt,
      writer: 'phone',
    });
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    await settle();
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 2 * 60_000, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(timed(3)));
    for (const report of reports) {
      noConflict(report);
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
  });

  it('asks once, instead of sending again every minute, when the server holds an older copy than the one this browser took, as after a restore', async () => {
    const { storage, records, write, report, taken, newer, read } = await staleDevice();
    read({ [ID]: newer });
    await settle();
    records[ID] = taken;
    await upload(storage, paper(3));
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'conflict' }),
    );
    await vi.advanceTimersByTimeAsync(3 * PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps building on the newer version another tab took when an accepted write’s answer comes in late', async () => {
    const { storage, records, server, reports, reads, release } = await slowFirstTab();
    // An answer here goes up from both tabs: the server takes the first and holds it for the second.
    storage.setItem('shaneweb:quiz-progress', drafts(paper(2)));
    notifyProgressChanged('shaneweb:quiz-progress');
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(records[ID]).toMatchObject({ updatedAt: NOW, writer: 'device' });
    // The phone continues from it and answers again, and the second tab takes that.
    const newest: ProgressRecord = {
      version: 1,
      payload: paper(3),
      updatedAt: NOW + 60_000,
      writer: 'phone',
    };
    records[ID] = newest;
    reads[1]({ [ID]: newest });
    await settle();
    release();
    await settle();
    expect(baselineHere(storage)).toMatchObject({
      updatedAt: newest.updatedAt,
      writer: 'phone',
    });
    // So this device's next save, of its seconds only, goes up built on the phone's copy.
    vi.setSystemTime(NOW + 2 * 60_000);
    storage.setItem('shaneweb:quiz-progress', drafts(timed(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(server).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: NOW + 2 * 60_000, writer: 'device' }),
      { updatedAt: newest.updatedAt, writer: 'phone' },
    );
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(timed(3)));
    for (const report of reports) {
      noConflict(report);
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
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
