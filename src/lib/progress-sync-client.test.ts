import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectProgressSync,
  LARGE_PROGRESS_CHARACTERS,
  LARGE_PROGRESS_INTERVAL_MS,
  PROGRESS_SYNC_INTERVAL_MS,
  trackLocalProgress,
  type ProgressTransport,
} from './progress-sync-client';
import {
  keepsStoredProgress,
  normalizeProgress,
  PROGRESS_JOURNAL_KEY,
  PROGRESS_WRITER_KEY,
  progressWorkKey,
  readOwnProgress,
  stampNewPracticeSet,
  type ProgressRecord,
  type ProgressVersion,
} from './progress-sync';
import { notifyProgressChanged, PROGRESS_SYNC_NOW_EVENT } from './progress-events';
import {
  addMockExamTime,
  handInMockExamDraft,
  hasMockExamDraft,
  mockExamQuestionId,
  restartMockExamDraft,
  startMockExamDraft,
  touchMockExamQuestion,
} from '@/features/practice/mock-exam';
import {
  quizProgressReducer,
  type QuizProgressByQuestion,
} from '@/features/practice/mock-exam-progress';
import {
  PRACTICE_SESSION_STORAGE_KEY,
  redoPracticeSet,
  resetPracticeAnswers,
  selectPracticeOption,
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
/** Every state the sync reported: none asks which copy to keep, or lists copies to choose from. */
function neverAsks(report: ReturnType<typeof vi.fn>) {
  for (const [state] of report.mock.calls) {
    expect(['idle', 'pending', 'syncing', 'synced', 'error', 'paused']).toContain(
      state.status,
    );
    expect(
      Object.keys(state).filter(
        (key) => !['status', 'error', 'pausedUntil'].includes(key),
      ),
    ).toEqual([]);
  }
}

describe('how often a record goes up', () => {
  /** A whole category's set, its first question answered: thousands of question ids, far past 20 KB. */
  const whole = (current: number) =>
    practice({
      questionIds: Array.from(
        { length: 2_000 },
        (_, index) => `law-114-${String(index).padStart(4, '0')}`,
      ),
      answers: { 'law-114-0000': { selected: 2, correct: true } },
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

  it('uploads a whole paper worked through about every minute: every question answered, struck out, timed, opened and stamped', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    // 建築構造與施工 makes the largest paper: 80 questions, the most of any, with the longest ids.
    const ids = Array.from({ length: 80 }, (_, index) =>
      mockExamQuestionId('construction', 115, index + 1),
    );
    let draft = restartMockExamDraft({}, ids);
    for (const id of ids) {
      const startedAt = new Date().toISOString();
      draft = quizProgressReducer(draft, {
        type: 'visit-question',
        questionId: id,
        startedAt,
      });
      for (const option of [0, 1]) {
        draft = touchMockExamQuestion(
          quizProgressReducer(draft, {
            type: 'toggle-eliminated-option',
            questionId: id,
            option,
            startedAt,
          }),
          id,
        );
      }
      draft = touchMockExamQuestion(
        quizProgressReducer(draft, {
          type: 'select-answer',
          questionId: id,
          selected: 3,
          startedAt,
        }),
        id,
      );
      draft = addMockExamTime(draft, id, 1_234);
      draft = { ...draft, [id]: { ...draft[id]!, visitedAt: Date.now() } };
    }
    const storage = memoryStorage();
    const save = (paper: QuizProgressByQuestion) => {
      storage.setItem(
        'shaneweb:quiz-progress',
        JSON.stringify({ version: 2, scopes: { 'paper:construction:115': paper } }),
      );
      notifyProgressChanged('shaneweb:quiz-progress');
    };
    save(draft);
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
    const [id, sent] = write.mock.calls[0];
    expect(id).toBe('paper-construction-115');
    expect(JSON.parse(sent.payload!)).toEqual(draft);
    expect(sent.payload!.length).toBeLessThan(LARGE_PROGRESS_CHARACTERS);
    // A minute on the last question goes up with the next minute, not after five.
    save(addMockExamTime(draft, ids[79], 60));
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe('a record the server refuses for good', () => {
  /** Two papers' drafts, each with its first question answered (and stamped at `workAt`, if given). */
  const drafts = (selected: number, workAt?: number) =>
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
              ...(workAt === undefined ? {} : { workAt }),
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

  /** The refused paper as `writer` saved it a minute from now, its answer changed at `workAt`. */
  const remoteCopy = (writer: string, workAt = Date.now() + 60_000) => ({
    'paper-law-116': {
      version: 1,
      payload: JSON.stringify({
        'law-116-01': {
          selected: 3,
          elapsedSeconds: 30,
          startedAt: '2026-11-07',
          workAt,
        },
      }),
      updatedAt: Date.now() + 60_000,
      writer,
    },
  });
  const draftOf = (storage: Storage) =>
    JSON.parse(storage.getItem('shaneweb:quiz-progress')!).scopes['paper:law:116'];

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
    return { storage, write, report };
  }

  it('drops the refusal once this device takes a newer copy from the server', async () => {
    // Its own later copy, written through a newer deployment: it is applied.
    const { write, report } = await refusedThenRead(remoteCopy('device'));
    expect(calls(write, 'paper-law-116')).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('drops the refusal when it takes the other device’s later copy, without asking', async () => {
    // The other device changed the answer after this one did: its copy replaces this one.
    const { storage, write, report } = await refusedThenRead(remoteCopy('other-device'));
    expect(draftOf(storage)['law-116-01']).toMatchObject({ selected: 3 });
    expect(calls(write, 'paper-law-116')).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    neverAsks(report);
  });

  it('sends this device’s later copy again, built on the other device’s, though its id was refused', async () => {
    const storage = memoryStorage();
    // Answered here just now, after the other device's answer an hour ago.
    storage.setItem('shaneweb:quiz-progress', drafts(1, Date.now()));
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
    const other = remoteCopy('other-device', Date.now() - HOUR)['paper-law-116'];
    receiveRemote({ 'paper-law-116': other });
    await settle();
    expect(calls(write, 'paper-law-116')).toBe(2);
    expect(write).toHaveBeenLastCalledWith(
      'paper-law-116',
      expect.objectContaining({ updatedAt: other.updatedAt + 1, writer: 'device' }),
      { updatedAt: other.updatedAt, writer: 'other-device' },
    );
    expect(draftOf(storage)['law-116-01']).toMatchObject({ selected: 1 });
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    neverAsks(report);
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

  it('sends each record as the whole read left it: not this device’s set, which the same read replaced with another device’s later one', async () => {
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
    // A newer answer of today's set a minute ago, not sent yet: a selection, not only a move to
    // another question.
    const answeredAt = Date.now() - 60_000;
    storage.setItem(
      PRACTICE_SESSION_STORAGE_KEY,
      JSON.stringify(
        practice({
          currentIndex: 0,
          drafts: { 'law-114-02': 3 },
          changedAt: { 'law-114-02': answeredAt },
        }),
      ),
    );
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
    // One read: this device's own newer copy of the refused paper (taken, which drops its
    // refusal), then another device's set, another one, started after the answer above.
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user') ?? '{}');
    receiveRemote({
      'paper-law-116': {
        ...journal['paper-law-116'],
        updatedAt: journal['paper-law-116'].updatedAt + 1,
      },
      practice: {
        version: 1,
        payload: JSON.stringify(
          practice({ currentIndex: 1, id: 'daily-2', startAt: Date.now() - 5_000 }),
        ),
        updatedAt: Date.now() - 5_000,
        writer: 'other-device',
      },
    });
    await settle();
    expect(JSON.parse(storage.getItem(PRACTICE_SESSION_STORAGE_KEY)!).id).toBe('daily-2');
    expect(calls(write, 'practice')).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    await leavePage();
    expect(calls(write, 'practice')).toBe(1);
    neverAsks(report);
  });
});

describe('an upload built on a version the server no longer holds', () => {
  const NOW = Date.parse('2026-12-09T05:00:00Z');
  const ID = 'paper-law-114';
  /**
   * This paper's draft with its first question answered `selected`: changed at `workAt` (its
   * change stamp), or before there were stamps.
   */
  const paper = (selected: number, workAt?: number) =>
    JSON.stringify({
      'law-114-01': {
        selected,
        elapsedSeconds: 20,
        startedAt: '2026-11-07',
        ...(workAt === undefined ? {} : { workAt }),
      },
    });
  /**
   * The draft 交卷 at `at` leaves of `draft` (handInMockExamDraft): every question of the paper
   * emptied and marked handed in, as one change after every stamp the draft holds.
   */
  const handedInDraft = (draft: string, at: number) =>
    JSON.stringify(
      handInMockExamDraft(JSON.parse(draft), ['law-114-01', 'law-114-02'], at),
    );
  /** The mock-exam drafts in storage: this paper's, or none (null), as no draft leaves. */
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
  it('keeps this device’s later answer without asking, sending it again on the newer draft, when its later clock edits an older one', async () => {
    const { storage, records, write, report, taken, newer } = await staleDevice();
    await upload(storage, paper(3, NOW));
    const [id, sent, base] = write.mock.calls[0];
    expect(id).toBe(ID);
    expect(sent).toMatchObject({ updatedAt: NOW, writer: 'device' });
    expect(JSON.parse(sent.payload!)).toEqual(JSON.parse(paper(3, NOW)));
    expect(base).toEqual({ updatedAt: taken.updatedAt, writer: 'phone' });
    // The server kept the phone's draft over it; this device changed the question after the
    // phone did, so its copy goes up again at once, built on the phone's and newer than it.
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      { version: 1, payload: sent.payload, updatedAt: NOW + 1, writer: 'device' },
      { updatedAt: newer.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toEqual({
      version: 1,
      payload: sent.payload,
      updatedAt: NOW + 1,
      writer: 'device',
    });
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3, NOW)));
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('keeps 交卷 here over the phone’s answers made before it, sending it again on the phone’s draft, without asking', async () => {
    const { storage, records, write, report, taken, newer } = await staleDevice();
    // The phone answered a minute before this device handed the paper in.
    records[ID] = { ...newer, payload: paper(2, NOW - 60_000) };
    const handedIn = handedInDraft(paper(1), NOW);
    await upload(storage, handedIn);
    const [[, sent, base]] = write.mock.calls;
    expect(sent).toMatchObject({ updatedAt: NOW, writer: 'device' });
    expect(JSON.parse(sent.payload!)).toEqual(JSON.parse(handedIn));
    expect(base).toEqual({ updatedAt: taken.updatedAt, writer: 'phone' });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      { version: 1, payload: sent.payload, updatedAt: NOW + 1, writer: 'device' },
      { updatedAt: newer.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toEqual({
      version: 1,
      payload: sent.payload,
      updatedAt: NOW + 1,
      writer: 'device',
    });
    expect(draftHere(storage)).toEqual(JSON.parse(handedIn));
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('keeps, after 交卷 here, the phone’s answers made after it, as a new version on the phone’s draft', async () => {
    const { storage, records, write, report, taken } = await staleDevice();
    // 交卷 here while offline; half a minute later the phone answers another question.
    write.mockRejectedValueOnce({ code: 'unavailable' });
    const handedIn = JSON.parse(handedInDraft(paper(1), NOW));
    await upload(storage, JSON.stringify(handedIn));
    const answered = {
      'law-114-01': {
        selected: 2,
        elapsedSeconds: 20,
        startedAt: '2026-11-07',
        workAt: NOW - 60_000,
      },
      'law-114-02': {
        selected: 0,
        elapsedSeconds: 9,
        startedAt: '2026-12-09',
        workAt: NOW + 30_000,
      },
    };
    const phone: ProgressRecord = {
      version: 1,
      payload: JSON.stringify(answered),
      updatedAt: NOW + 30_000,
      writer: 'phone',
    };
    await write(ID, phone, { updatedAt: taken.updatedAt, writer: 'phone' });
    // Back online: the server keeps the phone's copy, and of it only the later answer stays.
    vi.setSystemTime(NOW + 60_000);
    window.dispatchEvent(new Event('online'));
    await settle();
    const after = {
      'law-114-01': handedIn['law-114-01'],
      'law-114-02': answered['law-114-02'],
    };
    expect(draftHere(storage)).toEqual(after);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: NOW + 60_000, writer: 'device' }),
      { updatedAt: phone.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 60_000, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(after);
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes the other device’s later answer without asking, sending nothing', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // This device changed the question five minutes ago, unsent; the phone changed it a minute ago.
    const phone: ProgressRecord = { ...newer, payload: paper(2, NOW - 60_000) };
    records[ID] = phone;
    await upload(storage, paper(3, NOW - 5 * 60_000));
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(phone);
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(1);
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes this browser’s copy from a read once another tab sent it, sending nothing more', async () => {
    const { storage, records, write, report, read } = await staleDevice();
    // The upload here has no network; another tab of this browser sends the same copy.
    write.mockRejectedValueOnce({ code: 'unavailable' });
    await upload(storage, paper(3, NOW));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    const journal = JSON.parse(storage.getItem('shaneweb:progress-journal:user')!);
    records[ID] = { ...journal[ID], updatedAt: journal[ID].updatedAt + 1 };
    read({ [ID]: records[ID] });
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3, NOW)));
    neverAsks(report);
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
   * answered both since it took the phone's draft an hour ago, the paper's question five minutes
   * ago, and the phone has uploaded a newer draft since, which changed that question a minute ago.
   * The first `held` tabs' uploads of today's set wait until release().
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
      payload: paper(2, NOW - 60_000),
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
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3, NOW - 5 * 60_000)));
    notifyProgressChanged('shaneweb:quiz-progress');
    return { storage, records, reports, reads, newer, release };
  }

  it('takes the phone’s later draft that a read brings while a flush waits, and does not send the copy it replaced', async () => {
    const { storage, records, reports, reads, newer, release } =
      await queuedBehindPractice(1, 1);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    // The read 立即同步 also starts brings the phone's draft: its change came later, so it is taken.
    reads[0]({ [ID]: newer });
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(newer.payload!));
    release();
    await settle();
    await settle();
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(newer.payload!));
    neverAsks(reports[0]);
    expect(reports[0]).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('takes, in one tab, the phone’s later draft while another tab’s flush waits, and no tab sends the copy it replaced', async () => {
    // Leaving the page: the first tab's upload of today's set is slow; the second sends this
    // paper, which the server refuses for the phone's later draft, and takes that.
    const { storage, records, reports, newer, release } = await queuedBehindPractice(
      2,
      1,
    );
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(newer.payload!));
    release();
    await settle();
    await settle();
    expect(records[ID]).toEqual(newer);
    expect(draftHere(storage)).toEqual(JSON.parse(newer.payload!));
    for (const report of reports) {
      neverAsks(report);
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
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

  it('keeps an answer on the newer version when a read begun before it comes in late', async () => {
    const { storage, records, reports, lateRead } = await newerTakenInAnotherTab();
    // An answer on top of the phone's newer draft, not sent yet.
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3)));
    notifyProgressChanged('shaneweb:quiz-progress');
    await lateRead();
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3)));
    for (const report of reports) {
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
  });

  /**
   * What another tab of this browser stores when it takes the cloud's copy of this paper;
   * `notify`: its storage event comes.
   */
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
        [ID]: {
          updatedAt: remote.updatedAt,
          writer: remote.writer,
          work: progressWorkKey(ID, remote.payload),
        },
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

  it('takes the phone’s 交卷, made after this device’s answer, without asking, and sends nothing of its own over it once another tab took it too', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // The phone handed the paper in a minute ago, after this device's answer five minutes ago.
    const handedIn: ProgressRecord = {
      ...newer,
      payload: handedInDraft(paper(2), NOW - 60_000),
    };
    records[ID] = handedIn;
    await upload(storage, paper(3, NOW - 5 * 60_000));
    expect(records[ID]).toEqual(handedIn);
    expect(draftHere(storage)).toEqual(JSON.parse(handedIn.payload!));
    // Another tab of this browser takes the same copy, and this tab hears of it.
    cloudKeptInAnotherTab(storage, handedIn);
    await settle();
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(handedIn);
    expect(draftHere(storage)).toEqual(JSON.parse(handedIn.payload!));
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('does not send, as its own, the cloud copy another tab took before its storage event came', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // An answer here five minutes ago, not sent yet. Another tab of this browser has just taken
    // the phone's draft, which changed the question a minute ago.
    const phone: ProgressRecord = { ...newer, payload: paper(2, NOW - 60_000) };
    records[ID] = phone;
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3, NOW - 5 * 60_000)));
    notifyProgressChanged('shaneweb:quiz-progress');
    cloudKeptInAnotherTab(storage, phone, false);
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(records[ID]).toEqual(phone);
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    // So the phone's next answer, built on its copy, still goes up.
    const answered: ProgressRecord = {
      ...phone,
      payload: paper(4, NOW - 30_000),
      updatedAt: NOW - 30_000,
    };
    await write(ID, answered, { updatedAt: phone.updatedAt, writer: 'phone' });
    expect(records[ID]).toEqual(answered);
  });

  it('merges at once what a read brings while a failed upload waits, and sends the merge when it tries again', async () => {
    const { storage, records, write, report, read, newer } = await staleDevice();
    // The phone changed the first question a minute ago; this device answers the second now.
    const phone: ProgressRecord = { ...newer, payload: paper(2, NOW - 60_000) };
    records[ID] = phone;
    const here = {
      ...JSON.parse(paper(1)),
      'law-114-02': {
        selected: 0,
        elapsedSeconds: 5,
        startedAt: '2026-12-09',
        workAt: NOW,
      },
    };
    write.mockRejectedValueOnce({ code: 'internal' });
    await upload(storage, JSON.stringify(here));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    read({ [ID]: phone });
    await settle();
    // Each keeps the question it changed: the merge is this device's new version at once.
    const merged = {
      'law-114-01': JSON.parse(phone.payload!)['law-114-01'],
      'law-114-02': here['law-114-02'],
    };
    expect(draftHere(storage)).toEqual(merged);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: NOW + 1, writer: 'device' }),
      { updatedAt: phone.updatedAt, writer: 'phone' },
    );
    expect(JSON.parse(records[ID].payload!)).toEqual(merged);
    neverAsks(report);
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
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('takes the other device’s 交卷 unasked when this device only kept time on the paper', async () => {
    const { storage, records, report, newer } = await staleDevice();
    const handedIn: ProgressRecord = {
      ...newer,
      payload: handedInDraft(paper(2), NOW - 60_000),
    };
    records[ID] = handedIn;
    await upload(storage, timed(1));
    expect(records[ID]).toEqual(handedIn);
    expect(draftHere(storage)).toEqual(JSON.parse(handedIn.payload!));
    neverAsks(report);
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
    neverAsks(report);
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
    await upload(storage, paper(3, NOW));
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
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3, NOW)));
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3, NOW)));
    neverAsks(report);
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
    neverAsks(report);
  });

  it('keeps both devices’ answers without asking when each answered another question since, though only one kept time', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // The phone changed the first question a minute ago; this device answers the second now.
    const phone: ProgressRecord = { ...newer, payload: paper(2, NOW - 60_000) };
    records[ID] = phone;
    const here = JSON.parse(timed(1));
    here['law-114-02'] = { ...here['law-114-02'], selected: 0, workAt: NOW };
    await upload(storage, JSON.stringify(here));
    const merged = {
      'law-114-01': JSON.parse(phone.payload!)['law-114-01'],
      'law-114-02': here['law-114-02'],
    };
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: NOW + 1, writer: 'device' }),
      { updatedAt: phone.updatedAt, writer: 'phone' },
    );
    expect(JSON.parse(records[ID].payload!)).toEqual(merged);
    expect(draftHere(storage)).toEqual(merged);
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('merges by the change stamps when the version this browser took was saved without its work, as by a tab of an older release', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // The phone changed the question a minute ago; this device only kept time on it.
    const phone: ProgressRecord = { ...newer, payload: paper(2, NOW - 60_000) };
    records[ID] = phone;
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
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(phone);
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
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
    neverAsks(report);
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
    neverAsks(report);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(records[ID]).toEqual(visited);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('sends this device’s answer at once, newer than the other device’s copy, when a read finds that device only kept time with its clock ahead', async () => {
    const { storage, records, write, report, read } = await staleDevice();
    // An answer here, not sent yet. The phone, left open with its clock ten minutes ahead,
    // saved its seconds, and a read brings that.
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3, NOW)));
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
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3, NOW)));
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3, NOW)));
    neverAsks(report);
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
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3, NOW)));
    notifyProgressChanged('shaneweb:quiz-progress');
    fullOnce(storage, 'shaneweb:progress-journal:user');
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 60_001, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(JSON.parse(paper(3, NOW)));
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('still sends the merge of both devices’ answers after saving it failed the first time, as when storage is full', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // The phone changed the first question, its clock a minute ahead; this device answers the second.
    const phone: ProgressRecord = {
      ...newer,
      payload: paper(2, NOW + 60_000),
      updatedAt: NOW + 60_000,
    };
    records[ID] = phone;
    const here = {
      ...JSON.parse(paper(1)),
      'law-114-02': {
        selected: 0,
        elapsedSeconds: 5,
        startedAt: '2026-12-09',
        workAt: NOW,
      },
    };
    storage.setItem('shaneweb:quiz-progress', drafts(JSON.stringify(here)));
    notifyProgressChanged('shaneweb:quiz-progress');
    // The merge is applied to the draft, but saving it as this browser's version fails.
    fullOnce(storage, 'shaneweb:progress-journal:user');
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    // The draft is as it was, so the next try decides again from the start.
    expect(draftHere(storage)).toEqual(here);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    const merged = {
      'law-114-01': JSON.parse(phone.payload!)['law-114-01'],
      'law-114-02': here['law-114-02'],
    };
    expect(write).toHaveBeenCalledTimes(3);
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 60_001, writer: 'device' });
    expect(JSON.parse(records[ID].payload!)).toEqual(merged);
    expect(draftHere(storage)).toEqual(merged);
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  });

  it('still takes the other device’s later draft after saving it failed the first time, as when storage is full', async () => {
    const { storage, records, write, report, newer } = await staleDevice();
    // This device changed the question five minutes ago, unsent; the phone changed it a minute ago.
    const phone: ProgressRecord = { ...newer, payload: paper(2, NOW - 60_000) };
    records[ID] = phone;
    storage.setItem('shaneweb:quiz-progress', drafts(paper(3, NOW - 5 * 60_000)));
    notifyProgressChanged('shaneweb:quiz-progress');
    fullOnce(storage, 'shaneweb:quiz-progress');
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    expect(draftHere(storage)).toEqual(JSON.parse(paper(3, NOW - 5 * 60_000)));
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    // This device's copy, newer by its clock, never goes up over the phone's later change.
    expect(write).toHaveBeenCalledTimes(2);
    expect(records[ID]).toEqual(phone);
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    await vi.advanceTimersByTimeAsync(PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(2);
    neverAsks(report);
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
      neverAsks(report);
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
  });

  it('sends this device’s answer once more, built on the restored copy, instead of every minute, when the server holds an older copy than the one this browser took, as after a restore', async () => {
    const { storage, records, write, report, taken, newer, read } = await staleDevice();
    read({ [ID]: newer });
    await settle();
    records[ID] = taken;
    await upload(storage, paper(3, NOW));
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      ID,
      expect.objectContaining({ updatedAt: NOW + 1, writer: 'device' }),
      { updatedAt: taken.updatedAt, writer: 'phone' },
    );
    expect(records[ID]).toMatchObject({ updatedAt: NOW + 1, writer: 'device' });
    await vi.advanceTimersByTimeAsync(3 * PROGRESS_SYNC_INTERVAL_MS);
    expect(write).toHaveBeenCalledTimes(2);
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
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
      neverAsks(report);
      expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
    }
  });
});

describe('two devices’ copies of a draft, merged without asking', () => {
  const NOW = Date.parse('2026-12-10T05:00:00Z');
  const MINUTE = 60_000;
  const ID = 'paper-law-114';
  const [Q1, Q2, Q3] = ['law-114-01', 'law-114-02', 'law-114-03'];
  /**
   * A question's entry: answered `selected` (or only opened when undefined), its work changed at
   * `workAt` (its change stamp, as nextChangeStamp gives it), and anything else its page records.
   */
  const entry = (selected?: number, workAt?: number, extra: object = {}) => ({
    ...(selected === undefined ? {} : { selected }),
    elapsedSeconds: 20,
    startedAt: '2026-12-10T04:00:00.000Z',
    ...(workAt === undefined ? {} : { workAt }),
    ...extra,
  });
  const paper = (entries: Record<string, object | undefined>) => JSON.stringify(entries);
  const version = (
    payload: string | null,
    updatedAt: number,
    writer = 'phone',
  ): ProgressRecord => ({ version: 1, payload, updatedAt, writer });
  const draftHere = (storage: Storage) =>
    JSON.parse(storage.getItem('shaneweb:quiz-progress') ?? '{"scopes":{}}').scopes[
      'paper:law:114'
    ] ?? null;
  /**
   * This paper's draft as its page saves it here; null: none, as a 交卷 by a release before this
   * one left it.
   */
  const saveDraft = (storage: Storage, payload: string | null) => {
    storage.setItem(
      'shaneweb:quiz-progress',
      JSON.stringify({
        version: 2,
        scopes: payload === null ? {} : { 'paper:law:114': JSON.parse(payload) },
      }),
    );
    notifyProgressChanged('shaneweb:quiz-progress');
  };
  const saveSet = (storage: Storage, session: PracticeSession) => {
    storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(session));
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
  };
  const setHere = (storage: Storage) =>
    JSON.parse(
      storage.getItem(PRACTICE_SESSION_STORAGE_KEY) ?? 'null',
    ) as PracticeSession | null;
  const syncNow = async () => {
    window.dispatchEvent(new Event(PROGRESS_SYNC_NOW_EVENT));
    await settle();
  };
  const writesBy = (write: ReturnType<typeof vi.fn>, writer: string) =>
    write.mock.calls.filter(([, record]) => record.writer === writer);
  /** What the paper's page saves when a question is answered: the answer, stamped. */
  const answer = (draft: QuizProgressByQuestion, question: string, selected: number) =>
    touchMockExamQuestion(
      quizProgressReducer(draft, {
        type: 'select-answer',
        questionId: question,
        selected,
        startedAt: new Date().toISOString(),
      }),
      question,
    );
  /** A question as 交卷 at `workAt` leaves it: emptied, and marked handed in. */
  const marked = (workAt: number) => ({
    elapsedSeconds: 0,
    startedAt: '',
    workAt,
    handedIn: true,
  });
  /** The paper as a 交卷 at `at` leaves a copy whose stamps are all before it. */
  const handedIn = (at: number) =>
    paper({ [Q1]: marked(at), [Q2]: marked(at), [Q3]: marked(at) });
  /** What 交卷 saves over this device's copy of the paper (handInMockExamDraft). */
  const handIn = (storage: Storage) =>
    saveDraft(
      storage,
      JSON.stringify(handInMockExamDraft(draftHere(storage) ?? {}, [Q1, Q2, Q3])),
    );
  /**
   * What 開始作答 or 再做一次 saves over this device's copy of the paper: the 交卷 that copy tells,
   * by the questions it marked, or by none held where a release before this one handed it in, is
   * carried into the new draft, as the pages do with readMockExamClearedAt.
   */
  const startAgain = (storage: Storage) => {
    const own = readOwnProgress(ID, storage);
    return restartMockExamDraft(
      draftHere(storage) ?? {},
      [Q1, Q2, Q3],
      own?.payload === null ? own.updatedAt : undefined,
    );
  };

  /** The server: compare-and-set over its records, as keepsStoredProgress decides; read() reaches every open page. */
  function server(initial: Record<string, ProgressRecord>) {
    const records = { ...initial };
    const listeners: Array<(changed: Record<string, unknown>) => void> = [];
    const write = vi.fn(
      async (id: string, record: ProgressRecord, base: ProgressVersion | null) => {
        if (!records[id] || !keepsStoredProgress(records[id], record, base)) {
          records[id] = record;
        }
        return records[id];
      },
    );
    const transport: ProgressTransport = {
      listen(receive) {
        listeners.push(receive);
        receive({ ...records });
        return () => {};
      },
      write,
    };
    const read = async () => {
      for (const receive of listeners) receive({ ...records });
      await settle();
    };
    return { records, write, transport, read };
  }
  /** A page of the site on a device whose copies `writer` marks; close() as when its tab closes. */
  function open(storage: Storage, transport: ProgressTransport, writer = 'device') {
    const report = vi.fn();
    const stopTracking = trackLocalProgress(storage, writer);
    const stopSync = connectProgressSync(storage, 'user', transport, report);
    const close = () => {
      stopSync();
      stopTracking();
    };
    cleanups.push(close);
    return { report, close };
  }
  const synced = (report: ReturnType<typeof vi.fn>) => {
    neverAsks(report);
    expect(report).toHaveBeenLastCalledWith({ status: 'synced', error: '' });
  };
  /**
   * The server as each device reaches it: a device named in `offline` reads nothing, and each of
   * its writes fails as a dropped connection does.
   */
  function network(cloud: ReturnType<typeof server>) {
    const offline = new Set<string>();
    const transport = (name: string): ProgressTransport => ({
      listen(receive, error) {
        return cloud.transport.listen((records) => {
          if (!offline.has(name)) receive(records);
        }, error);
      },
      write: (id, record, base) =>
        offline.has(name)
          ? Promise.reject({ code: 'unavailable' })
          : cloud.write(id, record, base),
    });
    return { offline, transport };
  }
  /** Back online: the device named retries what failed while it was offline. */
  const backOnline = async (net: ReturnType<typeof network>, name: string) => {
    net.offline.delete(name);
    window.dispatchEvent(new Event('online'));
    await settle();
  };

  it('keeps the phone’s change back to the earlier answer, instead of sending again the answer whose upload got there with its answer lost', async () => {
    vi.useFakeTimers({ now: NOW });
    // This computer took the phone's draft: the first question answered A.
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const { report } = open(storage, cloud.transport);
    await settle();
    // It changes the answer to B. Its upload gets there, but the network goes down before the
    // answer comes back.
    cloud.write.mockImplementationOnce(async (id, record) => {
      cloud.records[id] = record;
      throw { code: 'unavailable' };
    });
    saveDraft(storage, paper({ [Q1]: entry(2, NOW) }));
    await syncNow();
    expect(cloud.records[ID]).toMatchObject({ updatedAt: NOW, writer: 'device' });
    // The phone takes B, and a minute later changes the answer back to A, built on B.
    const back = version(paper({ [Q1]: entry(1, NOW + MINUTE) }), NOW + MINUTE);
    await cloud.write(ID, back, { updatedAt: NOW, writer: 'device' });
    expect(cloud.records[ID]).toEqual(back);
    // Back online, the computer reads the phone's copy before trying B again: it takes it, and B
    // never goes up again.
    vi.setSystemTime(NOW + 2 * MINUTE);
    await cloud.read();
    expect(draftHere(storage)).toEqual(JSON.parse(back.payload!));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(back);
    expect(writesBy(cloud.write, 'device')).toHaveLength(1);
    synced(report);
  });

  it('keeps the phone’s change back to the earlier answer when the computer tries the lost upload again before it reads', async () => {
    vi.useFakeTimers({ now: NOW });
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const { report } = open(storage, cloud.transport);
    await settle();
    cloud.write.mockImplementationOnce(async (id, record) => {
      cloud.records[id] = record;
      throw { code: 'unavailable' };
    });
    saveDraft(storage, paper({ [Q1]: entry(2, NOW) }));
    await syncNow();
    const back = version(paper({ [Q1]: entry(1, NOW + MINUTE) }), NOW + MINUTE);
    await cloud.write(ID, back, { updatedAt: NOW, writer: 'device' });
    // Back online, B goes up again, built on A: the server keeps the phone's copy, which is taken.
    vi.setSystemTime(NOW + 2 * MINUTE);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(back.payload!));
    await cloud.read();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(back);
    // Nothing of this device's went up built on the phone's copy.
    expect(writesBy(cloud.write, 'device').map(([, , base]) => base)).toEqual([
      { updatedAt: a.updatedAt, writer: 'phone' },
      { updatedAt: a.updatedAt, writer: 'phone' },
    ]);
    synced(report);
  });

  it('takes the phone’s copy without asking when the computer comes back after closing its tab with its last upload’s answer lost', async () => {
    vi.useFakeTimers({ now: NOW });
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const first = open(storage, cloud.transport);
    await settle();
    // The computer answers the second question and closes the tab: the upload on leaving gets
    // there, but the page is gone before its answer comes.
    cloud.write.mockImplementationOnce(async (id, record) => {
      cloud.records[id] = record;
      return new Promise<ProgressRecord>(() => {});
    });
    saveDraft(storage, paper({ [Q1]: entry(1, NOW - HOUR), [Q2]: entry(0, NOW) }));
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    first.close();
    const sent = cloud.records[ID];
    expect(sent).toMatchObject({ updatedAt: NOW, writer: 'device' });
    // The phone continues from it, keeping time on the second question and answering the third.
    const phone = version(
      paper({
        [Q1]: entry(1, NOW - HOUR),
        [Q2]: entry(0, NOW, { elapsedSeconds: 50 }),
        [Q3]: entry(3, NOW + 5 * MINUTE),
      }),
      NOW + 5 * MINUTE,
    );
    await cloud.write(ID, phone, { updatedAt: sent.updatedAt, writer: sent.writer });
    expect(cloud.records[ID]).toEqual(phone);
    // Back on the computer, the next day's first page reads the phone's copy.
    vi.setSystemTime(NOW + HOUR);
    const { report } = open(storage, cloud.transport);
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(phone);
    expect(writesBy(cloud.write, 'device')).toHaveLength(1);
    synced(report);
  });

  it('takes the phone’s answers without asking on the first read of a paper this computer only opened, with no version taken', async () => {
    vi.useFakeTimers({ now: NOW });
    const phone = version(
      paper({ [Q1]: entry(2, NOW - 30 * MINUTE), [Q2]: entry(0, NOW - 20 * MINUTE) }),
      NOW - 20 * MINUTE,
    );
    const cloud = server({ [ID]: phone });
    const storage = memoryStorage();
    // Opened here before this browser took any version of it: a visit and time on it, no answer.
    storage.setItem(
      'shaneweb:quiz-progress',
      JSON.stringify({
        version: 2,
        scopes: {
          'paper:law:114': {
            [Q1]: entry(undefined, undefined, {
              elapsedSeconds: 40,
              visitedAt: NOW - 10 * MINUTE,
            }),
          },
        },
      }),
    );
    const { report } = open(storage, cloud.transport);
    await settle();
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.write).not.toHaveBeenCalled();
    expect(cloud.records[ID]).toEqual(phone);
    synced(report);
  });

  it('takes the phone’s answers without asking when this computer opened the paper again after its 交卷 and only kept time', async () => {
    vi.useFakeTimers({ now: NOW });
    // This computer handed the paper in an hour ago: the version it took is that cleared draft.
    const handedInHere = version(handedIn(NOW - HOUR), NOW - HOUR, 'device');
    const cloud = server({ [ID]: handedInHere });
    const storage = memoryStorage();
    const { report } = open(storage, cloud.transport);
    await settle();
    // The phone opens the paper again and answers, built on the cleared draft.
    const restarted = restartMockExamDraft(
      JSON.parse(handedInHere.payload!),
      [Q1, Q2, Q3],
      undefined,
      '2026-12-10T04:30:00.000Z',
      NOW - 30 * MINUTE,
    );
    const phone = version(
      paper({
        ...restarted,
        [Q1]: entry(2, NOW - 20 * MINUTE),
        [Q2]: entry(1, NOW - 10 * MINUTE),
      }),
      NOW - 10 * MINUTE,
    );
    await cloud.write(ID, phone, {
      updatedAt: handedInHere.updatedAt,
      writer: 'device',
    });
    // So does the computer, before it has read that: only the first question opened and timed.
    const fresh = startAgain(storage);
    saveDraft(
      storage,
      JSON.stringify({
        ...fresh,
        [Q1]: { ...fresh[Q1], elapsedSeconds: 30, visitedAt: NOW },
      }),
    );
    await syncNow();
    expect(draftHere(storage)).toEqual(JSON.parse(phone.payload!));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(phone);
    expect(writesBy(cloud.write, 'device')).toHaveLength(1);
    synced(report);
  });

  it('keeps this device’s answer and sends it again when its upload never got there and the phone only opened the paper since', async () => {
    vi.useFakeTimers({ now: NOW });
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const { report } = open(storage, cloud.transport);
    await settle();
    // An answer here; its upload never gets there.
    cloud.write.mockRejectedValueOnce({ code: 'unavailable' });
    const mine = paper({ [Q1]: entry(2, NOW) });
    saveDraft(storage, mine);
    await syncNow();
    // The phone only opens the paper, the first question and then the second, keeping time.
    const opened = version(
      paper({
        [Q1]: entry(1, NOW - HOUR, { elapsedSeconds: 80, visitedAt: NOW + MINUTE }),
        [Q2]: entry(undefined, undefined, { visitedAt: NOW + 2 * MINUTE }),
      }),
      NOW + 2 * MINUTE,
    );
    await cloud.write(ID, opened, { updatedAt: a.updatedAt, writer: 'phone' });
    // Back online: this device's answer goes up again, built on the phone's copy, and stays.
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(cloud.records[ID]).toEqual(version(mine, opened.updatedAt + 1, 'device'));
    expect(draftHere(storage)).toEqual(JSON.parse(mine));
    synced(report);
  });

  it('keeps both devices’ answers to different questions, sends the union once, and both devices end with it', async () => {
    vi.useFakeTimers({ now: NOW });
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const computer = memoryStorage();
    const phone = memoryStorage();
    const here = open(computer, cloud.transport);
    const there = open(phone, cloud.transport, 'phone');
    await settle();
    // The phone answers the third question and sends it.
    vi.setSystemTime(NOW + MINUTE);
    saveDraft(phone, paper({ [Q1]: entry(1, NOW - HOUR), [Q3]: entry(3, NOW + MINUTE) }));
    await syncNow();
    expect(cloud.records[ID]).toMatchObject({ updatedAt: NOW + MINUTE, writer: 'phone' });
    // The computer, which has not read that, answers the second question and sends it.
    vi.setSystemTime(NOW + 2 * MINUTE);
    saveDraft(
      computer,
      paper({ [Q1]: entry(1, NOW - HOUR), [Q2]: entry(0, NOW + 2 * MINUTE) }),
    );
    await syncNow();
    const union = {
      [Q1]: entry(1, NOW - HOUR),
      [Q2]: entry(0, NOW + 2 * MINUTE),
      [Q3]: entry(3, NOW + MINUTE),
    };
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(union);
    expect(draftHere(computer)).toEqual(union);
    // Its own copy, which the server kept the phone's over, then the union, once.
    const sent = writesBy(cloud.write, 'device');
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1][1].payload!)).toEqual(union);
    expect(sent[1][2]).toEqual({ updatedAt: NOW + MINUTE, writer: 'phone' });
    // The phone reads it and takes it; nothing more goes up.
    await cloud.read();
    expect(draftHere(phone)).toEqual(union);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.write).toHaveBeenCalledTimes(3);
    synced(here.report);
    synced(there.report);
  });

  it('keeps the later change of a question both devices changed, even from a computer whose clock is ten minutes behind', async () => {
    // This computer's clock reads ten minutes behind the phone's.
    vi.useFakeTimers({ now: NOW - 10 * MINUTE });
    const a = version(paper({ [Q1]: entry(1, NOW) }), NOW);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const { report } = open(storage, cloud.transport);
    await settle();
    // The phone answers the second question a minute later. Then, a minute after that, the
    // computer changes the first: by its clock before the phone's answer to it, but its stamp
    // follows the one it took (nextChangeStamp), so its change is the later one.
    const phone = version(
      paper({ [Q1]: entry(1, NOW), [Q2]: entry(0, NOW + MINUTE) }),
      NOW + MINUTE,
    );
    await cloud.write(ID, phone, { updatedAt: a.updatedAt, writer: 'phone' });
    vi.setSystemTime(NOW - 8 * MINUTE);
    saveDraft(storage, paper({ [Q1]: entry(3, NOW + 1) }));
    await syncNow();
    const merged = { [Q1]: entry(3, NOW + 1), [Q2]: entry(0, NOW + MINUTE) };
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(merged);
    expect(cloud.records[ID]).toMatchObject({
      updatedAt: NOW + MINUTE + 1,
      writer: 'device',
    });
    expect(draftHere(storage)).toEqual(merged);
    // The phone changes it once more, later: that change wins in turn.
    const again = version(
      paper({ [Q1]: entry(0, NOW + 3 * MINUTE), [Q2]: entry(0, NOW + MINUTE) }),
      NOW + 3 * MINUTE,
    );
    await cloud.write(ID, again, { updatedAt: NOW + MINUTE + 1, writer: 'device' });
    await cloud.read();
    expect(draftHere(storage)).toEqual(JSON.parse(again.payload!));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(again);
    synced(report);
  });

  it('after 交卷 on the phone keeps only the answers this device made after it', async () => {
    vi.useFakeTimers({ now: NOW });
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const { report } = open(storage, cloud.transport);
    await settle();
    // The phone hands the paper in at NOW + 2 minutes. This device, which has not read that,
    // answered the second question a minute before it and the third a minute after.
    await cloud.write(ID, version(handedIn(NOW + 2 * MINUTE), NOW + 2 * MINUTE), {
      updatedAt: a.updatedAt,
      writer: 'phone',
    });
    vi.setSystemTime(NOW + 3 * MINUTE);
    saveDraft(
      storage,
      paper({
        [Q1]: entry(1, NOW - HOUR),
        [Q2]: entry(0, NOW + MINUTE),
        [Q3]: entry(2, NOW + 3 * MINUTE),
      }),
    );
    await syncNow();
    const after = {
      [Q1]: marked(NOW + 2 * MINUTE),
      [Q2]: marked(NOW + 2 * MINUTE),
      [Q3]: entry(2, NOW + 3 * MINUTE),
    };
    expect(draftHere(storage)).toEqual(after);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(after);
    expect(cloud.records[ID]).toMatchObject({ writer: 'device' });
    synced(report);
  });

  it.each([
    ['this release, which keeps the paper handed in', true],
    ['a release before this one, which kept no draft', false],
  ])(
    'keeps the phone’s answer made after 交卷 here, though this device came back online to send the 交卷 only later: 交卷 by %s',
    async (_, keepsDraft) => {
      vi.useFakeTimers({ now: NOW });
      const cloud = server({
        [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
      });
      const offline = new Set(['device']);
      const write = cloud.write.getMockImplementation()!;
      cloud.write.mockImplementation(async (id, record, base) => {
        if (offline.has(record.writer)) throw { code: 'unavailable' };
        return write(id, record, base);
      });
      const computer = memoryStorage();
      const phone = memoryStorage();
      const here = open(computer, cloud.transport);
      const there = open(phone, cloud.transport, 'phone');
      await settle();
      // 交卷 here, offline.
      if (keepsDraft) handIn(computer);
      else saveDraft(computer, null);
      await syncNow();
      // A minute later the phone keeps time on the first question and sends that; a minute after,
      // offline in turn, it answers the second.
      vi.setSystemTime(NOW + MINUTE);
      saveDraft(phone, paper({ [Q1]: entry(1, NOW - HOUR, { elapsedSeconds: 80 }) }));
      await syncNow();
      expect(cloud.records[ID]).toMatchObject({
        updatedAt: NOW + MINUTE,
        writer: 'phone',
      });
      offline.add('phone');
      vi.setSystemTime(NOW + 2 * MINUTE);
      const answer = entry(0, NOW + 2 * MINUTE);
      saveDraft(
        phone,
        paper({ [Q1]: entry(1, NOW - HOUR, { elapsedSeconds: 80 }), [Q2]: answer }),
      );
      await syncNow();
      // This device comes back online ten minutes after its 交卷: the phone's copy holds no work
      // after it, so the 交卷 goes up again. Each question it emptied bears its time; none held,
      // the version itself does, so it goes up dated before the phone's answer.
      offline.delete('device');
      vi.setSystemTime(NOW + 10 * MINUTE);
      window.dispatchEvent(new Event('online'));
      await settle();
      expect(cloud.records[ID]).toMatchObject({ writer: 'device' });
      if (keepsDraft) {
        expect(JSON.parse(cloud.records[ID].payload!)).toEqual(JSON.parse(handedIn(NOW)));
      } else {
        expect(cloud.records[ID].payload).toBeNull();
        expect(cloud.records[ID].updatedAt).toBeLessThan(NOW + 2 * MINUTE);
      }
      // Then the phone: its answer, made after the 交卷, stays, and both devices end with it.
      offline.delete('phone');
      vi.setSystemTime(NOW + 11 * MINUTE);
      window.dispatchEvent(new Event('online'));
      await settle();
      const after = keepsDraft
        ? { [Q1]: marked(NOW), [Q2]: answer, [Q3]: marked(NOW) }
        : { [Q2]: answer };
      expect(draftHere(phone)).toEqual(after);
      expect(JSON.parse(cloud.records[ID].payload!)).toEqual(after);
      await cloud.read();
      expect(draftHere(computer)).toEqual(after);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(JSON.parse(cloud.records[ID].payload!)).toEqual(after);
      synced(here.report);
      synced(there.report);
    },
  );

  it('keeps 重新開始 here over the phone’s copy that only kept time on the answers before it, and the phone’s answer made after it', async () => {
    vi.useFakeTimers({ now: NOW });
    const answered = { [Q1]: entry(1, NOW - HOUR), [Q2]: entry(0, NOW - HOUR) };
    const cloud = server({ [ID]: version(paper(answered), NOW - HOUR) });
    const computer = memoryStorage();
    const phone = memoryStorage();
    const here = open(computer, cloud.transport);
    const there = open(phone, cloud.transport, 'phone');
    await settle();
    // The phone keeps time on the first question and sends it.
    vi.setSystemTime(NOW + MINUTE);
    const timed = { ...answered, [Q1]: entry(1, NOW - HOUR, { elapsedSeconds: 90 }) };
    saveDraft(phone, paper(timed));
    await syncNow();
    expect(cloud.records[ID]).toMatchObject({ updatedAt: NOW + MINUTE, writer: 'phone' });
    // The computer, which has not read that, starts the paper again: its answers are cleared.
    vi.setSystemTime(NOW + 2 * MINUTE);
    const restarted = restartMockExamDraft(draftHere(computer), [Q1, Q2, Q3]);
    saveDraft(computer, JSON.stringify(restarted));
    await syncNow();
    const cleared = restarted[Q1];
    expect(cleared).toMatchObject({ elapsedSeconds: 0, workAt: NOW + 2 * MINUTE });
    expect(draftHere(computer)).toEqual({ [Q1]: cleared, [Q2]: cleared, [Q3]: cleared });
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(draftHere(computer));
    expect(cloud.records[ID]).toMatchObject({ writer: 'device' });
    // The phone, which has not read that either, answers the third question after it.
    vi.setSystemTime(NOW + 3 * MINUTE);
    saveDraft(phone, paper({ ...timed, [Q3]: entry(2, NOW + 3 * MINUTE) }));
    await syncNow();
    const after = { [Q1]: cleared, [Q2]: cleared, [Q3]: entry(2, NOW + 3 * MINUTE) };
    expect(draftHere(phone)).toEqual(after);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(after);
    await cloud.read();
    expect(draftHere(computer)).toEqual(after);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(after);
    synced(here.report);
    synced(there.report);
  });

  it('merges once in one tab of this browser: the other tab neither merges again nor sends another version', async () => {
    vi.useFakeTimers({ now: NOW });
    const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: a });
    const storage = memoryStorage();
    const tabs = [open(storage, cloud.transport), open(storage, cloud.transport)];
    await settle();
    const phone = version(
      paper({ [Q1]: entry(1, NOW - HOUR), [Q3]: entry(3, NOW + MINUTE) }),
      NOW + MINUTE,
    );
    await cloud.write(ID, phone, { updatedAt: a.updatedAt, writer: 'phone' });
    vi.setSystemTime(NOW + 2 * MINUTE);
    saveDraft(
      storage,
      paper({ [Q1]: entry(1, NOW - HOUR), [Q2]: entry(0, NOW + 2 * MINUTE) }),
    );
    // Leaving the page: both tabs send what waits.
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const union = {
      [Q1]: entry(1, NOW - HOUR),
      [Q2]: entry(0, NOW + 2 * MINUTE),
      [Q3]: entry(3, NOW + MINUTE),
    };
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(union);
    expect(draftHere(storage)).toEqual(union);
    // One merged version, whichever tab sent it.
    const merges = writesBy(cloud.write, 'device').filter(
      ([, record]) => Object.keys(JSON.parse(record.payload!)).length === 3,
    );
    expect(new Set(merges.map(([, record]) => record.updatedAt)).size).toBe(1);
    expect(cloud.records[ID].updatedAt).toBe(merges[0][1].updatedAt);
    // A read on both tabs changes nothing, and nothing more goes up.
    const count = cloud.write.mock.calls.length;
    await cloud.read();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.write.mock.calls.length).toBe(count);
    expect(draftHere(storage)).toEqual(union);
    for (const tab of tabs) synced(tab.report);
  });

  it('keeps the phone’s new attempt after its 交卷 without the answers from before it that this computer’s lost upload held', async () => {
    // 再做一次 with an answer in the new attempt, or 開始作答 alone.
    for (const answeredAfter of [true, false]) {
      vi.useFakeTimers({ now: NOW });
      const a = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
      const cloud = server({ [ID]: a });
      const computer = memoryStorage();
      const first = open(computer, cloud.transport);
      await settle();
      // The computer answers the second question and closes the tab: the upload on leaving gets
      // there, but the page is gone before its answer comes.
      cloud.write.mockImplementationOnce(async (id, record) => {
        cloud.records[id] = record;
        return new Promise<ProgressRecord>(() => {});
      });
      saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q2, 2)));
      window.dispatchEvent(new Event('pagehide'));
      await settle();
      first.close();
      // The phone takes that draft, hands the paper in, and starts it again.
      vi.setSystemTime(NOW + MINUTE);
      const phone = memoryStorage();
      const there = open(phone, cloud.transport, 'phone');
      await settle();
      expect(draftHere(phone)).toMatchObject({ [Q2]: { selected: 2 } });
      handIn(phone);
      await syncNow();
      expect(cloud.records[ID]).toMatchObject({ writer: 'phone' });
      expect(JSON.parse(cloud.records[ID].payload!)).toEqual(
        JSON.parse(handedIn(NOW + MINUTE)),
      );
      vi.setSystemTime(NOW + 2 * MINUTE);
      const fresh = startAgain(phone);
      saveDraft(phone, JSON.stringify(answeredAfter ? answer(fresh, Q3, 0) : fresh));
      await syncNow();
      const attempt = draftHere(phone);
      expect(JSON.parse(cloud.records[ID].payload!)).toEqual(attempt);
      // An hour later the computer opens the site again: it takes the new attempt as it is.
      vi.setSystemTime(NOW + HOUR);
      const { report } = open(computer, cloud.transport);
      await settle();
      expect(draftHere(computer)).toEqual(attempt);
      const answered = Object.keys(attempt).filter(
        (question) => attempt[question].selected !== undefined,
      );
      expect(answered).toEqual(answeredAfter ? [Q3] : []);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(JSON.parse(cloud.records[ID].payload!)).toEqual(attempt);
      expect(writesBy(cloud.write, 'device')).toHaveLength(1);
      await cloud.read();
      expect(draftHere(phone)).toEqual(attempt);
      synced(report);
      synced(there.report);
      cleanups.splice(0).forEach((stop) => stop());
      vi.useRealTimers();
    }
  });

  it('keeps the phone’s paper started again after its 交卷 clear of what this computer answered offline before the 交卷', async () => {
    vi.useFakeTimers({ now: NOW });
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
    });
    const offline = new Set(['device']);
    const write = cloud.write.getMockImplementation()!;
    cloud.write.mockImplementation(async (id, record, base) => {
      if (offline.has(record.writer)) throw { code: 'unavailable' };
      return write(id, record, base);
    });
    const computer = memoryStorage();
    const phone = memoryStorage();
    const here = open(computer, cloud.transport);
    const there = open(phone, cloud.transport, 'phone');
    await settle();
    // Offline, this computer answers the second and third questions.
    saveDraft(
      computer,
      JSON.stringify(answer(answer(draftHere(computer), Q2, 2), Q3, 3)),
    );
    await syncNow();
    // A minute later the phone hands the paper in, then opens it again with 開始作答.
    vi.setSystemTime(NOW + MINUTE);
    handIn(phone);
    await syncNow();
    vi.setSystemTime(NOW + 2 * MINUTE);
    const fresh = startAgain(phone);
    saveDraft(phone, JSON.stringify(fresh));
    await syncNow();
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(fresh);
    // Back online, this computer takes the phone's new draft: none of its answers come back.
    offline.delete('device');
    vi.setSystemTime(NOW + 10 * MINUTE);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(draftHere(computer)).toEqual(fresh);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await cloud.read();
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(fresh);
    expect(draftHere(phone)).toEqual(fresh);
    synced(here.report);
    synced(there.report);
  });

  it('keeps the attempt this computer started after taking the phone’s 交卷, though the phone’s clock runs ten minutes ahead and the 交卷’s answer was lost', async () => {
    vi.useFakeTimers({ now: NOW });
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
    });
    // The phone, its clock ten minutes ahead, hands the paper in and closes the tab: the upload
    // gets there, its answer does not.
    vi.setSystemTime(NOW + 10 * MINUTE);
    const phone = memoryStorage();
    const first = open(phone, cloud.transport, 'phone');
    await settle();
    cloud.write.mockImplementationOnce(async (id, record) => {
      cloud.records[id] = record;
      return new Promise<ProgressRecord>(() => {});
    });
    handIn(phone);
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    first.close();
    expect(cloud.records[ID]).toMatchObject({
      updatedAt: NOW + 10 * MINUTE,
      writer: 'phone',
    });
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(
      JSON.parse(handedIn(NOW + 10 * MINUTE)),
    );
    // Two minutes later by the right clock, this computer takes the 交卷, starts the paper again
    // with 開始作答 and answers the first question.
    vi.setSystemTime(NOW + 2 * MINUTE);
    const computer = memoryStorage();
    const { report } = open(computer, cloud.transport);
    await settle();
    expect(draftHere(computer)).toEqual(JSON.parse(handedIn(NOW + 10 * MINUTE)));
    expect(hasMockExamDraft(draftHere(computer))).toBe(false);
    const fresh = startAgain(computer);
    saveDraft(computer, JSON.stringify(fresh));
    saveDraft(computer, JSON.stringify(answer(fresh, Q1, 3)));
    await syncNow();
    const attempt = draftHere(computer);
    expect(attempt[Q1]).toMatchObject({ selected: 3 });
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(attempt);
    // The phone opens the site again: it takes the new attempt, and its 交卷 does not go up
    // again over it.
    vi.setSystemTime(NOW + 15 * MINUTE);
    const there = open(phone, cloud.transport, 'phone');
    await settle();
    expect(draftHere(phone)).toEqual(attempt);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(attempt);
    expect(writesBy(cloud.write, 'phone')).toHaveLength(1);
    synced(report);
    synced(there.report);
  });

  it('keeps the change back to the first answer this computer made offline, after the phone took the answer whose upload got there with its answer lost', async () => {
    vi.useFakeTimers({ now: NOW });
    // The cloud's copy, which this computer takes: the first question answered A.
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
    });
    const offline = new Set<string>();
    const write = cloud.write.getMockImplementation()!;
    cloud.write.mockImplementation(async (id, record, base) => {
      if (offline.has(record.writer)) throw { code: 'unavailable' };
      return write(id, record, base);
    });
    const computer = memoryStorage();
    const here = open(computer, cloud.transport);
    await settle();
    // It changes the answer to B. The upload gets there, but the network goes down before its
    // answer comes, and stays down.
    cloud.write.mockImplementationOnce(async (id, record) => {
      cloud.records[id] = record;
      offline.add('device');
      throw { code: 'unavailable' };
    });
    saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q1, 2)));
    await syncNow();
    expect(cloud.records[ID]).toMatchObject({ updatedAt: NOW, writer: 'device' });
    // A minute later the phone takes B and answers the second question.
    vi.setSystemTime(NOW + MINUTE);
    const phone = memoryStorage();
    const there = open(phone, cloud.transport, 'phone');
    await settle();
    expect(draftHere(phone)).toMatchObject({ [Q1]: { selected: 2 } });
    saveDraft(phone, JSON.stringify(answer(draftHere(phone), Q2, 0)));
    await syncNow();
    expect(cloud.records[ID]).toMatchObject({ updatedAt: NOW + MINUTE, writer: 'phone' });
    // Still offline, the computer changes the first answer back to A: its copy holds the work it
    // took again, but this change is later than the phone's B.
    vi.setSystemTime(NOW + 2 * MINUTE);
    saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q1, 1)));
    await syncNow();
    // Back online: A and the phone's answer stay, on both devices.
    offline.delete('device');
    vi.setSystemTime(NOW + 3 * MINUTE);
    window.dispatchEvent(new Event('online'));
    await settle();
    await cloud.read();
    const kept = draftHere(computer);
    expect(kept).toMatchObject({
      [Q1]: { selected: 1, workAt: NOW + 2 * MINUTE },
      [Q2]: { selected: 0, workAt: NOW + MINUTE },
    });
    expect(draftHere(phone)).toEqual(kept);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(kept);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(kept);
    synced(here.report);
    synced(there.report);
  });

  it('keeps the first answer this computer changed and changed back offline after the phone changed it, though a tab of the release before saved the version taken without its stamps', async () => {
    for (const olderTab of [false, true]) {
      vi.useFakeTimers({ now: NOW });
      const cloud = server({
        [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
      });
      const offline = new Set<string>();
      const write = cloud.write.getMockImplementation()!;
      cloud.write.mockImplementation(async (id, record, base) => {
        if (offline.has(record.writer)) throw { code: 'unavailable' };
        return write(id, record, base);
      });
      // This computer takes the first question answered A, and goes offline.
      const computer = memoryStorage();
      const here = open(computer, cloud.transport);
      await settle();
      offline.add('device');
      if (olderTab) {
        // What a tab of the release before keeps of the version taken: its work, not its stamps.
        const key = 'shaneweb:progress-baseline:user';
        const { [ID]: taken } = JSON.parse(computer.getItem(key)!);
        expect(taken.stamps).toEqual(expect.any(String));
        computer.setItem(
          key,
          JSON.stringify({
            [ID]: { updatedAt: taken.updatedAt, writer: taken.writer, work: taken.work },
          }),
        );
      }
      // A minute later the phone changes it to C.
      vi.setSystemTime(NOW + MINUTE);
      const phone = memoryStorage();
      const there = open(phone, cloud.transport, 'phone');
      await settle();
      saveDraft(phone, JSON.stringify(answer(draftHere(phone), Q1, 3)));
      await syncNow();
      // Offline, the computer picks B, and a minute later A again.
      vi.setSystemTime(NOW + 2 * MINUTE);
      saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q1, 2)));
      vi.setSystemTime(NOW + 3 * MINUTE);
      saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q1, 1)));
      await syncNow();
      // Back online: A, the later change, on both devices.
      offline.delete('device');
      vi.setSystemTime(NOW + 4 * MINUTE);
      window.dispatchEvent(new Event('online'));
      await settle();
      await cloud.read();
      const kept = draftHere(computer);
      expect(kept).toEqual({
        [Q1]: expect.objectContaining({ selected: 1, workAt: NOW + 3 * MINUTE }),
      });
      expect(draftHere(phone)).toEqual(kept);
      expect(JSON.parse(cloud.records[ID].payload!)).toEqual(kept);
      expect(cloud.records[ID]).toMatchObject({ writer: 'device' });
      synced(here.report);
      synced(there.report);
      cleanups.splice(0).forEach((stop) => stop());
      vi.useRealTimers();
    }
  });

  it('takes the phone’s copy whole when this computer was only left open on the paper, though the phone’s change bears no later stamp, as from a tab of the release before', async () => {
    vi.useFakeTimers({ now: NOW });
    const taken = version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR);
    const cloud = server({ [ID]: taken });
    const computer = memoryStorage();
    const { report } = open(computer, cloud.transport);
    await settle();
    // On a tab of the release before, the phone changes the answer: that release keeps the stamp
    // it found, and dates only the change.
    const phone = version(
      paper({
        [Q1]: entry(3, NOW - HOUR, { updatedAt: new Date(NOW + MINUTE).toISOString() }),
      }),
      NOW + MINUTE,
    );
    await cloud.write(ID, phone, { updatedAt: taken.updatedAt, writer: 'phone' });
    // Left open, the computer saves the seconds on the question, dated later, and opens the next.
    vi.setSystemTime(NOW + 2 * MINUTE);
    const opened = quizProgressReducer(addMockExamTime(draftHere(computer), Q1, 60), {
      type: 'visit-question',
      questionId: Q2,
      startedAt: new Date().toISOString(),
    });
    saveDraft(
      computer,
      JSON.stringify({ ...opened, [Q2]: { ...opened[Q2]!, visitedAt: Date.now() } }),
    );
    await syncNow();
    expect(draftHere(computer)).toEqual(JSON.parse(phone.payload!));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(phone);
    expect(writesBy(cloud.write, 'device')).toHaveLength(1);
    synced(report);
  });

  it('takes the phone’s new attempt after its 交卷 whole on a computer left open on the answers from before it, even when a tab of the release before started it with no stamp over them', async () => {
    // Handed in and started again by this release, or by a tab of the release before, which keeps
    // no draft at 交卷, then only opens the first question and stamps nothing.
    for (const releaseBefore of [false, true]) {
      vi.useFakeTimers({ now: NOW });
      const taken = version(
        paper({ [Q1]: entry(1, NOW - HOUR), [Q2]: entry(0, NOW - HOUR + 1) }),
        NOW - HOUR + 1,
      );
      const cloud = server({ [ID]: taken });
      const computer = memoryStorage();
      const { report } = open(computer, cloud.transport);
      await settle();
      // The phone hands the paper in, starts it again and answers the third question.
      const handedInThere = version(
        releaseBefore ? null : handedIn(NOW + MINUTE),
        NOW + MINUTE,
      );
      await cloud.write(ID, handedInThere, {
        updatedAt: taken.updatedAt,
        writer: 'phone',
      });
      const startedAt = '2026-12-10T05:02:00.000Z';
      const third = {
        selected: 2,
        elapsedSeconds: 30,
        startedAt,
        updatedAt: '2026-12-10T05:03:00.000Z',
      };
      const attempt = version(
        JSON.stringify(
          releaseBefore
            ? { ...startMockExamDraft(Q1, startedAt), [Q3]: third }
            : {
                ...restartMockExamDraft(
                  JSON.parse(handedInThere.payload!),
                  [Q1, Q2, Q3],
                  undefined,
                  startedAt,
                  NOW + 2 * MINUTE,
                ),
                [Q3]: { ...third, workAt: NOW + 3 * MINUTE },
              },
        ),
        NOW + 3 * MINUTE,
      );
      await cloud.write(ID, attempt, { updatedAt: NOW + MINUTE, writer: 'phone' });
      // Left open on the second question, the computer saves the seconds on it.
      vi.setSystemTime(NOW + 4 * MINUTE);
      saveDraft(computer, JSON.stringify(addMockExamTime(draftHere(computer), Q2, 90)));
      await syncNow();
      // None of the answers from before the 交卷 comes back.
      expect(draftHere(computer)).toEqual(JSON.parse(attempt.payload!));
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(cloud.records[ID]).toEqual(attempt);
      expect(writesBy(cloud.write, 'device')).toHaveLength(1);
      synced(report);
      cleanups.splice(0).forEach((stop) => stop());
      vi.useRealTimers();
    }
  });

  it('takes the phone’s copy whole on a computer that only kept time, when a tab of the release before saved the version it took and the phone’s copy came from such a tab', async () => {
    // On such a tab the phone hands the paper in and starts it again, or changes an answer.
    for (const phoneDid of ['started again', 'changed an answer'] as const) {
      vi.useFakeTimers({ now: NOW });
      // The version this computer took, as such a tab wrote it: no stamps.
      const taken = version(paper({ [Q1]: entry(1), [Q2]: entry(0) }), NOW - HOUR);
      const cloud = server({ [ID]: taken });
      const computer = memoryStorage();
      const { report } = open(computer, cloud.transport);
      await settle();
      // What such a tab keeps of the version taken: its work, not its stamps.
      const key = 'shaneweb:progress-baseline:user';
      const { [ID]: saved } = JSON.parse(computer.getItem(key)!);
      computer.setItem(
        key,
        JSON.stringify({
          [ID]: { updatedAt: saved.updatedAt, writer: saved.writer, work: saved.work },
        }),
      );
      const startedAt = '2026-12-10T05:02:00.000Z';
      const theirs =
        phoneDid === 'started again'
          ? {
              ...startMockExamDraft(Q1, startedAt),
              [Q3]: entry(2, undefined, {
                startedAt,
                updatedAt: '2026-12-10T05:03:00.000Z',
              }),
            }
          : {
              ...JSON.parse(taken.payload!),
              [Q2]: entry(3, undefined, { updatedAt: '2026-12-10T05:01:00.000Z' }),
            };
      const phone = version(JSON.stringify(theirs), NOW + 3 * MINUTE);
      await cloud.write(ID, phone, { updatedAt: taken.updatedAt, writer: 'phone' });
      // Left open on the second question, the computer saves the seconds on it, dated later.
      vi.setSystemTime(NOW + 4 * MINUTE);
      saveDraft(computer, JSON.stringify(addMockExamTime(draftHere(computer), Q2, 90)));
      await syncNow();
      // None of the answers from before the 交卷, nor the second question's old answer, comes back.
      expect(draftHere(computer)).toEqual(JSON.parse(phone.payload!));
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(cloud.records[ID]).toEqual(phone);
      expect(writesBy(cloud.write, 'device')).toHaveLength(1);
      synced(report);
      cleanups.splice(0).forEach((stop) => stop());
      vi.useRealTimers();
    }
  });

  it('keeps the phone’s change back to the first answer over the tablet’s older answer, after the computer merged the phone’s copy with an answer of its own', async () => {
    vi.useFakeTimers({ now: NOW });
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
    });
    const net = network(cloud);
    // The computer takes the first question answered A, and goes offline.
    const computer = memoryStorage();
    const here = open(computer, net.transport('device'));
    await settle();
    net.offline.add('device');
    // A minute later the phone changes it to B. The tablet takes B and goes offline in turn.
    vi.setSystemTime(NOW + MINUTE);
    const phone = memoryStorage();
    const there = open(phone, net.transport('phone'), 'phone');
    await settle();
    saveDraft(phone, JSON.stringify(answer(draftHere(phone), Q1, 2)));
    await syncNow();
    const tablet = memoryStorage();
    const third = open(tablet, net.transport('tablet'), 'tablet');
    await settle();
    expect(draftHere(tablet)).toMatchObject({ [Q1]: { selected: 2 } });
    net.offline.add('tablet');
    // A minute later the phone changes it back to A.
    vi.setSystemTime(NOW + 2 * MINUTE);
    saveDraft(phone, JSON.stringify(answer(draftHere(phone), Q1, 1)));
    await syncNow();
    // Offline, the computer answers the second question. Back online, it merges the phone's
    // copy: its own first answer is A, as it took it, but the phone's change back to A is later,
    // and goes up with the merge.
    vi.setSystemTime(NOW + 3 * MINUTE);
    saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q2, 0)));
    await syncNow();
    vi.setSystemTime(NOW + 4 * MINUTE);
    await backOnline(net, 'device');
    expect(JSON.parse(cloud.records[ID].payload!)).toMatchObject({
      [Q1]: { selected: 1, workAt: NOW + 2 * MINUTE },
      [Q2]: { selected: 0, workAt: NOW + 3 * MINUTE },
    });
    // Offline, the tablet answers the third question. Back online, its B, the older change,
    // gives way.
    vi.setSystemTime(NOW + 5 * MINUTE);
    saveDraft(tablet, JSON.stringify(answer(draftHere(tablet), Q3, 3)));
    await syncNow();
    vi.setSystemTime(NOW + 6 * MINUTE);
    await backOnline(net, 'tablet');
    await cloud.read();
    const kept = JSON.parse(cloud.records[ID].payload!);
    expect(kept).toMatchObject({
      [Q1]: { selected: 1, workAt: NOW + 2 * MINUTE },
      [Q2]: { selected: 0 },
      [Q3]: { selected: 3 },
    });
    for (const storage of [computer, phone, tablet])
      expect(draftHere(storage)).toEqual(kept);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(kept);
    for (const page of [here, there, third]) synced(page.report);
  });

  it('keeps the change back to the first answer this computer made offline over the tablet’s older answer, though the merge holds the cloud’s answers', async () => {
    vi.useFakeTimers({ now: NOW });
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
    });
    const net = network(cloud);
    const [computer, tablet, phone] = [memoryStorage(), memoryStorage(), memoryStorage()];
    const pages = [
      open(computer, net.transport('device')),
      open(tablet, net.transport('tablet'), 'tablet'),
      open(phone, net.transport('phone'), 'phone'),
    ];
    await settle();
    // The computer and the tablet go offline, the first question answered A on both.
    net.offline.add('device');
    net.offline.add('tablet');
    // The tablet picks B. The computer picks C, and then A again.
    vi.setSystemTime(NOW + MINUTE);
    saveDraft(tablet, JSON.stringify(answer(draftHere(tablet), Q1, 2)));
    vi.setSystemTime(NOW + 2 * MINUTE);
    saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q1, 3)));
    vi.setSystemTime(NOW + 3 * MINUTE);
    saveDraft(computer, JSON.stringify(answer(draftHere(computer), Q1, 1)));
    // The phone answers the second question.
    saveDraft(phone, JSON.stringify(answer(draftHere(phone), Q2, 0)));
    await syncNow();
    // Back online, the computer merges the phone's copy: the first answer is the cloud's, but
    // the computer's change back to it is later, and goes up with the merge.
    vi.setSystemTime(NOW + 4 * MINUTE);
    await backOnline(net, 'device');
    const merged = JSON.parse(cloud.records[ID].payload!);
    expect(merged).toMatchObject({
      [Q1]: { selected: 1, workAt: NOW + 3 * MINUTE },
      [Q2]: { selected: 0 },
    });
    expect(draftHere(computer)).toEqual(merged);
    // Then the tablet: its B, the older change, gives way, and it takes the cloud's copy.
    vi.setSystemTime(NOW + 5 * MINUTE);
    await backOnline(net, 'tablet');
    await cloud.read();
    for (const storage of [computer, phone, tablet])
      expect(draftHere(storage)).toEqual(merged);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(merged);
    expect(writesBy(cloud.write, 'tablet')).toHaveLength(1);
    for (const page of pages) synced(page.report);
  });

  it('keeps a selection this computer made and took back offline over the tablet’s older one, though the merge holds the cloud’s answers', async () => {
    vi.useFakeTimers({ now: NOW });
    const [P1, P2] = ['law-114-01', 'law-114-02'];
    // A set in progress: the seconds on its first question keep it one.
    const started = practice({
      answers: {},
      elapsedSeconds: { [P1]: 5 },
      currentIndex: 0,
      startAt: NOW - HOUR,
    });
    const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
    const net = network(cloud);
    const [computer, tablet, phone] = [memoryStorage(), memoryStorage(), memoryStorage()];
    const pages = [
      open(computer, net.transport('device')),
      open(tablet, net.transport('tablet'), 'tablet'),
      open(phone, net.transport('phone'), 'phone'),
    ];
    await settle();
    net.offline.add('device');
    net.offline.add('tablet');
    // The tablet selects an option of the first question. The computer selects another, and
    // takes it back: its set ends as it took it, its change the later one.
    vi.setSystemTime(NOW + MINUTE);
    saveSet(tablet, selectPracticeOption(setHere(tablet)!, P1, 3));
    vi.setSystemTime(NOW + 2 * MINUTE);
    saveSet(computer, selectPracticeOption(setHere(computer)!, P1, 1));
    vi.setSystemTime(NOW + 3 * MINUTE);
    saveSet(computer, selectPracticeOption(setHere(computer)!, P1, undefined));
    // The phone selects an option of the second question.
    saveSet(phone, selectPracticeOption(setHere(phone)!, P2, 0));
    await syncNow();
    vi.setSystemTime(NOW + 4 * MINUTE);
    await backOnline(net, 'device');
    const merged = JSON.parse(cloud.records.practice.payload!) as PracticeSession;
    expect(merged).toMatchObject({
      drafts: { [P2]: 0 },
      changedAt: { [P1]: NOW + 3 * MINUTE, [P2]: NOW + 3 * MINUTE },
    });
    expect(setHere(computer)).toEqual(merged);
    vi.setSystemTime(NOW + 5 * MINUTE);
    await backOnline(net, 'tablet');
    await cloud.read();
    for (const storage of [computer, phone, tablet])
      expect(setHere(storage)).toEqual(merged);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(JSON.parse(cloud.records.practice.payload!)).toEqual(merged);
    for (const page of pages) synced(page.report);
  });

  describe('a daily set', () => {
    const [P1, P2] = ['law-114-01', 'law-114-02'];
    const right = { selected: 2, correct: true };
    const wrong = { selected: 0, correct: false };
    /** Today's set, as the phone started it an hour ago and this device took it. */
    const started = practice({
      answers: {},
      elapsedSeconds: { [P1]: 5 },
      currentIndex: 0,
      startAt: NOW - HOUR,
    });
    /** Another set, drawn at `at`, with no work yet. */
    const drawnAt = (id: string, at: number) =>
      practice({ id, answers: {}, currentIndex: 0, startAt: at });
    /** What 完成練習 and 放棄 save here: the set kept, cleared. */
    const finish = (storage: Storage) =>
      saveSet(storage, resetPracticeAnswers(setHere(storage)!));
    /** Uploads from `writers` fail as a dropped connection does, until they are taken out. */
    function dropWrites(cloud: ReturnType<typeof server>, ...writers: string[]) {
      const offline = new Set(writers);
      const write = cloud.write.getMockImplementation()!;
      cloud.write.mockImplementation(async (id, record, base) => {
        if (offline.has(record.writer)) throw { code: 'unavailable' };
        return write(id, record, base);
      });
      return offline;
    }
    /** Back online: this page retries what failed. */
    const online = async () => {
      window.dispatchEvent(new Event('online'));
      await settle();
    };
    async function bothOnTheSet() {
      vi.useFakeTimers({ now: NOW });
      const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
      const storage = memoryStorage();
      const { report, close } = open(storage, cloud.transport);
      await settle();
      expect(setHere(storage)).toEqual(started);
      /** The phone's copy, built on the set as started. */
      const phoneSends = (session: PracticeSession, at: number) =>
        cloud.write('practice', version(JSON.stringify(session), at), {
          updatedAt: NOW - HOUR,
          writer: 'phone',
        });
      return { cloud, storage, report, close, phoneSends };
    }
    const done = () => {
      cleanups.splice(0).forEach((stop) => stop());
      vi.useRealTimers();
    };

    it('keeps the answers each device confirmed', async () => {
      const { cloud, storage, report, phoneSends } = await bothOnTheSet();
      await phoneSends(
        { ...started, answers: { [P1]: right }, changedAt: { [P1]: NOW + MINUTE } },
        NOW + MINUTE,
      );
      vi.setSystemTime(NOW + 2 * MINUTE);
      saveSet(storage, {
        ...started,
        answers: { [P2]: wrong },
        changedAt: { [P2]: NOW + 2 * MINUTE },
        currentIndex: 1,
      });
      await syncNow();
      const merged = JSON.parse(cloud.records.practice.payload!) as PracticeSession;
      expect(merged).toMatchObject({
        answers: { [P1]: right, [P2]: wrong },
        changedAt: { [P1]: NOW + MINUTE, [P2]: NOW + 2 * MINUTE },
        startAt: NOW - HOUR,
        currentIndex: 1,
      });
      expect(cloud.records.practice.writer).toBe('device');
      expect(setHere(storage)).toEqual(merged);
      synced(report);
    });

    it('keeps a selection this device made and took back after the phone’s, though its set ends as it took it', async () => {
      const { cloud, storage, report, phoneSends } = await bothOnTheSet();
      // The phone selects an option of the second question.
      vi.setSystemTime(NOW + MINUTE);
      await phoneSends(selectPracticeOption(started, P2, 3), NOW + MINUTE);
      // This device, which has not read that, selects another, and a minute later takes it back.
      vi.setSystemTime(NOW + 2 * MINUTE);
      const selected = selectPracticeOption(setHere(storage)!, P2, 1);
      saveSet(storage, selected);
      vi.setSystemTime(NOW + 3 * MINUTE);
      saveSet(storage, selectPracticeOption(selected, P2, undefined));
      await syncNow();
      const kept = JSON.parse(cloud.records.practice.payload!) as PracticeSession;
      expect(kept.drafts).toEqual({});
      expect(kept.changedAt).toEqual({ [P2]: NOW + 3 * MINUTE });
      expect(cloud.records.practice.writer).toBe('device');
      expect(setHere(storage)).toEqual(kept);
      synced(report);
    });

    it('clears, after 重做 here, an answer the phone confirmed before it, and keeps one confirmed after it', async () => {
      for (const confirmedAt of [NOW - MINUTE, NOW + MINUTE]) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        await phoneSends(
          { ...started, answers: { [P1]: right }, changedAt: { [P1]: confirmedAt } },
          confirmedAt,
        );
        // 重做 here at NOW, then a selection on the second question.
        vi.setSystemTime(NOW + 2 * MINUTE);
        saveSet(storage, {
          ...started,
          elapsedSeconds: {},
          drafts: { [P2]: 3 },
          changedAt: { [P2]: NOW + 10_000 },
          resetAt: NOW,
          startAt: NOW,
        });
        await syncNow();
        const merged = JSON.parse(cloud.records.practice.payload!) as PracticeSession;
        expect(merged.drafts).toEqual({ [P2]: 3 });
        expect(merged.answers).toEqual(confirmedAt < NOW ? {} : { [P1]: right });
        expect(merged.resetAt).toBe(NOW);
        expect(setHere(storage)).toEqual(merged);
        synced(report);
        done();
      }
    });

    it('keeps, of two different sets, the one worked on last, whole', async () => {
      // This device draws a new set after the phone answered the one started; then the other way round.
      for (const drawnHere of [true, false]) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const answered = (at: number): PracticeSession => ({
          ...started,
          answers: { [P1]: right },
          changedAt: { [P1]: at },
        });
        const drawn = (id: string, at: number) =>
          practice({
            id,
            answers: {},
            drafts: { [P2]: 1 },
            changedAt: { [P2]: at },
            startAt: at - 30_000,
            currentIndex: 1,
          });
        const phone = drawnHere
          ? answered(NOW + MINUTE)
          : drawn('daily-3', NOW + 2 * MINUTE);
        const mine = drawnHere
          ? drawn('daily-2', NOW + 2 * MINUTE)
          : answered(NOW + MINUTE);
        await phoneSends(phone, NOW + 2 * MINUTE);
        vi.setSystemTime(NOW + 3 * MINUTE);
        saveSet(storage, mine);
        await syncNow();
        const kept = drawnHere ? mine : phone;
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(kept);
        expect(cloud.records.practice.writer).toBe(drawnHere ? 'device' : 'phone');
        expect(setHere(storage)).toEqual(kept);
        synced(report);
        done();
      }
    });

    it('counts a set just drawn or redone, with no work yet, as worked on when it was started, against another set’s last work; the cloud’s on a tie', async () => {
      // Here: a set drawn, or the set redone (重做); on the phone: its last work on another set.
      for (const [here, hereAt, phoneAt, kept] of [
        ['drawn', 2, 1, 'here'],
        ['drawn', 1, 2, 'phone'],
        ['redone', 2, 1, 'here'],
        ['redone', 1, 2, 'phone'],
        ['drawn', 1, 1, 'phone'],
      ] as const) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, 'device');
        vi.setSystemTime(NOW + hereAt * MINUTE);
        const mine =
          here === 'drawn'
            ? stampNewPracticeSet(drawnAt('daily-2', NOW + hereAt * MINUTE), storage)
            : redoPracticeSet(
                selectPracticeOption(started, P1, 1, NOW + 30_000),
                NOW + hereAt * MINUTE,
              );
        saveSet(storage, mine);
        await syncNow();
        const theirs = selectPracticeOption(
          drawnAt(here === 'drawn' ? 'daily-1' : 'daily-3', NOW - HOUR),
          P2,
          3,
          NOW + phoneAt * MINUTE,
        );
        await phoneSends(theirs, NOW + phoneAt * MINUTE);
        offline.delete('device');
        vi.setSystemTime(NOW + 3 * MINUTE);
        await online();
        const expected = kept === 'here' ? mine : theirs;
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(expected);
        expect(cloud.records.practice.writer).toBe(kept === 'here' ? 'device' : 'phone');
        expect(setHere(storage)).toEqual(expected);
        synced(report);
        done();
      }
    });

    it('sends a set just drawn, with no work yet, so another device shows it', async () => {
      const { cloud, storage, report } = await bothOnTheSet();
      vi.setSystemTime(NOW + MINUTE);
      const drawn = stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), storage);
      saveSet(storage, drawn);
      await syncNow();
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(drawn);
      expect(cloud.records.practice.writer).toBe('device');
      const phone = memoryStorage();
      const there = open(phone, cloud.transport, 'phone');
      await settle();
      expect(setHere(phone)).toEqual(drawn);
      synced(report);
      synced(there.report);
    });

    it('takes the phone’s finished set over this device’s copy that was only left open, or answered before it', async () => {
      for (const answeredHere of [false, true]) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        // The phone finishes the set: its copy there is kept, cleared.
        const finished = resetPracticeAnswers(started, NOW + MINUTE);
        await phoneSends(finished, NOW + MINUTE);
        const sent = cloud.records.practice;
        // This device was left open on it, keeping time, or had answered a question before that.
        vi.setSystemTime(NOW + 2 * MINUTE);
        saveSet(
          storage,
          answeredHere
            ? { ...started, drafts: { [P2]: 1 }, changedAt: { [P2]: NOW } }
            : { ...started, elapsedSeconds: { [P1]: 95 }, currentIndex: 1 },
        );
        await syncNow();
        expect(setHere(storage)).toEqual(finished);
        expect(cloud.records.practice).toEqual(sent);
        synced(report);
        done();
      }
    });

    it('takes another device’s 放棄 or new draw of this set only for what was done here before it', async () => {
      // The phone gives the set up (放棄) or draws another in its place (開始新題組) at NOW + 2
      // minutes. This computer, offline, confirmed an answer half a minute in, and selected
      // another a minute before that, or after it.
      for (const [phoneDid, selectedAt, kept] of [
        ['放棄', 1, 'cleared'],
        ['放棄', 3, 'selection'],
        ['new draw', 1, 'drawn'],
        ['new draw', 3, 'here'],
      ] as const) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, 'device');
        vi.setSystemTime(NOW + selectedAt * MINUTE);
        const mine = selectPracticeOption(
          {
            ...setHere(storage)!,
            answers: { [P1]: right },
            changedAt: { [P1]: NOW + 30_000 },
          },
          P2,
          1,
        );
        saveSet(storage, mine);
        await syncNow();
        const theirs =
          phoneDid === '放棄'
            ? resetPracticeAnswers(started, NOW + 2 * MINUTE)
            : drawnAt('daily-2', NOW + 2 * MINUTE);
        await phoneSends(theirs, NOW + 2 * MINUTE);
        offline.delete('device');
        vi.setSystemTime(NOW + 4 * MINUTE);
        await online();
        const expected =
          kept === 'cleared' || kept === 'drawn'
            ? theirs
            : kept === 'here'
              ? mine
              : {
                  ...theirs,
                  drafts: { [P2]: 1 },
                  changedAt: { [P2]: NOW + 3 * MINUTE },
                };
        expect(setHere(storage)).toEqual(expected);
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(expected);
        expect(cloud.records.practice.writer).toBe(
          kept === 'cleared' || kept === 'drawn' ? 'phone' : 'device',
        );
        synced(report);
        done();
      }
    });

    it('takes a set another device drew and finished over this set, worked on here before it was drawn, and keeps this set when worked on after', async () => {
      for (const selectedAt of [1, 3]) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, 'device');
        vi.setSystemTime(NOW + selectedAt * MINUTE);
        const mine = selectPracticeOption(setHere(storage)!, P2, 1);
        saveSet(storage, mine);
        await syncNow();
        // The phone draws daily-2 at NOW + 2 minutes, answers it and finishes it.
        const theirs = resetPracticeAnswers(
          selectPracticeOption(
            drawnAt('daily-2', NOW + 2 * MINUTE),
            P1,
            0,
            NOW + 2 * MINUTE + 1,
          ),
          NOW + 2 * MINUTE + 30_000,
        );
        await phoneSends(theirs, NOW + 2 * MINUTE + 30_000);
        offline.delete('device');
        vi.setSystemTime(NOW + 4 * MINUTE);
        await online();
        const expected = selectedAt < 2 ? theirs : mine;
        expect(setHere(storage)).toEqual(expected);
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(expected);
        synced(report);
        done();
      }
    });

    it('keeps answers made here after its own 完成練習 and 重做 over the phone’s copy from before them, whichever goes up first', async () => {
      for (const first of ['computer', 'phone'] as const) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, ...(first === 'phone' ? ['device'] : []));
        // The phone, which sees none of it, answered the first question half a minute in.
        const theirs = {
          ...started,
          answers: { [P1]: right },
          changedAt: { [P1]: NOW + 30_000 },
        };
        if (first === 'phone') await phoneSends(theirs, NOW + 30_000);
        // Here: 完成練習 a minute in, 重做 and an answer to the second question after it.
        vi.setSystemTime(NOW + MINUTE);
        saveSet(storage, {
          ...setHere(storage)!,
          answers: { [P1]: wrong },
          changedAt: { [P1]: NOW + MINUTE - 1 },
        });
        finish(storage);
        vi.setSystemTime(NOW + 2 * MINUTE);
        saveSet(storage, redoPracticeSet(setHere(storage)!));
        vi.setSystemTime(NOW + 3 * MINUTE);
        saveSet(storage, selectPracticeOption(setHere(storage)!, P2, 2));
        await syncNow();
        const mine = setHere(storage)!;
        expect(mine).toMatchObject({
          answers: {},
          drafts: { [P2]: 2 },
          startAt: NOW + 2 * MINUTE,
        });
        if (first === 'computer') await phoneSends(theirs, NOW + 30_000);
        offline.delete('device');
        vi.setSystemTime(NOW + 4 * MINUTE);
        await online();
        await cloud.read();
        // The phone's answer, from before the finish, does not come back; the answer after it stays.
        expect(setHere(storage)).toEqual(mine);
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(mine);
        synced(report);
        done();
      }
    });

    it('keeps a finish this computer sent as its tab closed, though the answer never came, over the phone’s answer from before it', async () => {
      const { cloud, storage, report, close } = await bothOnTheSet();
      const phone = memoryStorage();
      const net = network(cloud);
      const there = open(phone, net.transport('phone'), 'phone');
      await settle();
      // Offline, the phone selects an answer of the second question half a minute in.
      net.offline.add('phone');
      vi.setSystemTime(NOW + 30_000);
      saveSet(phone, selectPracticeOption(setHere(phone)!, P2, 3));
      await syncNow();
      // This computer finishes the set a minute in and closes the tab: the upload gets there, its
      // answer does not.
      vi.setSystemTime(NOW + MINUTE);
      cloud.write.mockImplementationOnce(async (id, record) => {
        cloud.records[id] = record;
        return new Promise<ProgressRecord>(() => {});
      });
      finish(storage);
      window.dispatchEvent(new Event('pagehide'));
      await settle();
      close();
      const finished = cloud.records.practice;
      expect(finished).toMatchObject({ updatedAt: NOW + MINUTE, writer: 'device' });
      expect(JSON.parse(finished.payload!)).toEqual(setHere(storage));
      // Back online, the phone sends its answer: the server keeps the finish, and so does the
      // phone, without its answer from before it.
      vi.setSystemTime(NOW + 2 * MINUTE);
      await backOnline(net, 'phone');
      expect(cloud.records.practice).toEqual(finished);
      expect(setHere(phone)).toEqual(JSON.parse(finished.payload!));
      // The next day this computer opens the site: the finish stands, and nothing goes up again.
      vi.setSystemTime(NOW + 24 * HOUR);
      const again = open(storage, cloud.transport);
      await settle();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(cloud.records.practice).toEqual(finished);
      expect(setHere(storage)).toEqual(JSON.parse(finished.payload!));
      expect(writesBy(cloud.write, 'device')).toHaveLength(1);
      synced(again.report);
      synced(there.report);
      neverAsks(report);
    });

    it('takes no seconds and no question open from a copy that never saw the finish, and no answer made before it', async () => {
      const { cloud, storage, report } = await bothOnTheSet();
      const phone = memoryStorage();
      const net = network(cloud);
      const there = open(phone, net.transport('phone'), 'phone');
      await settle();
      net.offline.add('phone');
      // Offline, the phone selects an answer of the second question, keeps time on the first and
      // moves on.
      vi.setSystemTime(NOW + MINUTE);
      saveSet(phone, {
        ...selectPracticeOption(setHere(phone)!, P2, 1),
        elapsedSeconds: { [P1]: 95, [P2]: 12 },
        currentIndex: 1,
      });
      await syncNow();
      // This computer finishes the set after that, and it goes up.
      vi.setSystemTime(NOW + 2 * MINUTE);
      finish(storage);
      await syncNow();
      const finished = cloud.records.practice;
      // Back online, the phone ends with the finished set: no answer, no seconds, the first
      // question open; nothing of its own goes up over it.
      vi.setSystemTime(NOW + 3 * MINUTE);
      await backOnline(net, 'phone');
      expect(setHere(phone)).toEqual(JSON.parse(finished.payload!));
      expect(setHere(phone)).toMatchObject({
        elapsedSeconds: {},
        currentIndex: 0,
        drafts: {},
      });
      expect(cloud.records.practice).toEqual(finished);
      synced(report);
      synced(there.report);
    });

    it('does not let a finished set’s answer come back through a third device that never saw the finish', async () => {
      const { cloud, storage, report } = await bothOnTheSet();
      const [phone, tablet] = [memoryStorage(), memoryStorage()];
      const net = network(cloud);
      const pages = [
        open(phone, net.transport('phone'), 'phone'),
        open(tablet, net.transport('tablet'), 'tablet'),
      ];
      await settle();
      // Offline, the tablet answers the first question half a minute in.
      net.offline.add('tablet');
      vi.setSystemTime(NOW + 30_000);
      saveSet(tablet, {
        ...setHere(tablet)!,
        answers: { [P1]: right },
        changedAt: { [P1]: NOW + 30_000 },
      });
      await syncNow();
      // This computer finishes the set a minute in; the phone takes that and selects an answer of
      // the second question after it.
      vi.setSystemTime(NOW + MINUTE);
      finish(storage);
      await syncNow();
      await cloud.read();
      vi.setSystemTime(NOW + 2 * MINUTE);
      saveSet(phone, selectPracticeOption(setHere(phone)!, P2, 3));
      await syncNow();
      const after = JSON.parse(cloud.records.practice.payload!) as PracticeSession;
      expect(after).toMatchObject({
        answers: {},
        drafts: { [P2]: 3 },
        resetAt: NOW + MINUTE,
      });
      // Back online, the tablet: its answer, from before the finish, does not come back.
      vi.setSystemTime(NOW + 3 * MINUTE);
      await backOnline(net, 'tablet');
      await cloud.read();
      for (const storageOf of [storage, phone, tablet])
        expect(setHere(storageOf)).toEqual(after);
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(after);
      synced(report);
      for (const page of pages) synced(page.report);
    });

    it('keeps the set the phone started when this computer, offline, finished or gave up its own set before reading that, and its own set when it redid it', async () => {
      // 完成練習 and 放棄 keep the set, cleared, and 重做 starts it again; the phone started another
      // set, or kept on with this one.
      for (const [doneHere, phoneSet] of [
        ['finished', 'daily-2'],
        ['redone', 'daily-2'],
        ['finished', 'daily-1'],
        ['redone', 'daily-1'],
      ] as const) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, 'device');
        // Offline, this computer selects an answer in the set it took.
        vi.setSystemTime(NOW + MINUTE);
        saveSet(storage, selectPracticeOption(setHere(storage)!, P1, 1));
        await syncNow();
        // The phone selects an answer in another set it started, or in this one.
        const theirs = selectPracticeOption(
          phoneSet === 'daily-2' ? drawnAt('daily-2', NOW + MINUTE) : started,
          P2,
          3,
          NOW + 2 * MINUTE,
        );
        await phoneSends(theirs, NOW + 2 * MINUTE);
        // Then this computer, which has not read that, is done with its own set.
        vi.setSystemTime(NOW + 3 * MINUTE);
        if (doneHere === 'finished') finish(storage);
        else saveSet(storage, redoPracticeSet(setHere(storage)!));
        await syncNow();
        const mine = setHere(storage)!;
        offline.delete('device');
        vi.setSystemTime(NOW + 4 * MINUTE);
        await online();
        // The phone's other set, worked on after this computer's set was started, stays; a set
        // redone here was started after it. The phone's work in this set, from before it was done
        // here, does not come back.
        const keptTheirs = phoneSet === 'daily-2' && doneHere === 'finished';
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(
          keptTheirs ? theirs : mine,
        );
        expect(cloud.records.practice.writer).toBe(keptTheirs ? 'phone' : 'device');
        expect(setHere(storage)).toEqual(keptTheirs ? theirs : mine);
        synced(report);
        done();
      }
    });

    it('keeps, of a set this computer put away offline for a new draw, and the phone’s copy of it, the one worked on last', async () => {
      // Offline, this computer draws daily-2 in place of daily-1, at once or after 放棄, answers it
      // and finishes it. The phone selected an answer in daily-1 before that draw, or after it.
      for (const [draw, phoneAt] of [
        ['at once', 1],
        ['after 放棄', 1],
        ['at once', 3],
        ['after 放棄', 3],
      ] as const) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, 'device');
        const theirs = selectPracticeOption(started, P2, 3, NOW + phoneAt * MINUTE);
        await phoneSends(theirs, NOW + phoneAt * MINUTE);
        vi.setSystemTime(NOW + 2 * MINUTE);
        if (draw === 'after 放棄') {
          finish(storage);
          await syncNow();
        }
        const drawn = stampNewPracticeSet(drawnAt('daily-2', NOW + 2 * MINUTE), storage);
        saveSet(storage, selectPracticeOption(drawn, P1, 1));
        await syncNow();
        vi.setSystemTime(NOW + 4 * MINUTE);
        saveSet(storage, selectPracticeOption(setHere(storage)!, P2, 2));
        await syncNow();
        vi.setSystemTime(NOW + 5 * MINUTE);
        finish(storage);
        await syncNow();
        const mine = setHere(storage)!;
        offline.delete('device');
        vi.setSystemTime(NOW + 6 * MINUTE);
        await online();
        // daily-2 counts from its draw, its work cleared by the finish: daily-1 stays when the
        // phone worked on it after that draw, and goes otherwise.
        const keptTheirs = phoneAt > 2;
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(
          keptTheirs ? theirs : mine,
        );
        expect(cloud.records.practice.writer).toBe(keptTheirs ? 'phone' : 'device');
        expect(setHere(storage)).toEqual(keptTheirs ? theirs : mine);
        synced(report);
        done();
      }
    });

    it('keeps whole the set the tablet kept on with after this computer, offline, finished the set it took in its place', async () => {
      const { cloud, storage, report, phoneSends } = await bothOnTheSet();
      const other = selectPracticeOption(
        drawnAt('daily-2', NOW + MINUTE),
        P1,
        1,
        NOW + MINUTE,
      );
      await phoneSends(other, NOW + MINUTE);
      vi.setSystemTime(NOW + 2 * MINUTE);
      await cloud.read();
      expect(setHere(storage)).toEqual(other);
      // Offline, this computer finishes daily-2.
      const offline = dropWrites(cloud, 'device');
      vi.setSystemTime(NOW + 3 * MINUTE);
      finish(storage);
      await syncNow();
      // The tablet kept on with daily-1 after that, and its copy, worked on last, is the cloud's.
      const drawn = cloud.records.practice;
      const theirs = selectPracticeOption(started, P2, 3, NOW + 4 * MINUTE);
      const kept = version(JSON.stringify(theirs), NOW + 4 * MINUTE, 'tablet');
      await cloud.write('practice', kept, {
        updatedAt: drawn.updatedAt,
        writer: drawn.writer,
      });
      // Back online, this computer takes it whole, with what it held before daily-2 was drawn.
      offline.delete('device');
      vi.setSystemTime(NOW + 5 * MINUTE);
      await online();
      expect(cloud.records.practice).toEqual(kept);
      expect(setHere(storage)).toEqual(theirs);
      synced(report);
    });

    it('keeps the set the phone started after taking this computer’s copy, though this computer’s clock runs ten minutes ahead and its last upload’s answer was lost', async () => {
      // This computer answers the set, or finishes it, before the phone starts another.
      for (const finishedHere of [false, true]) {
        vi.useFakeTimers({ now: NOW });
        const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
        // This computer's clock reads ten minutes ahead.
        vi.setSystemTime(NOW + 10 * MINUTE);
        const computer = memoryStorage();
        const first = open(computer, cloud.transport);
        await settle();
        // It selects an answer, or finishes the set, and closes the tab: the upload on leaving
        // gets there, its answer does not.
        cloud.write.mockImplementationOnce(async (id, record) => {
          cloud.records[id] = record;
          return new Promise<ProgressRecord>(() => {});
        });
        if (finishedHere) finish(computer);
        else saveSet(computer, selectPracticeOption(setHere(computer)!, P2, 1));
        window.dispatchEvent(new Event('pagehide'));
        await settle();
        first.close();
        const left = cloud.records.practice;
        expect(left).toMatchObject({ updatedAt: NOW + 10 * MINUTE, writer: 'device' });
        // A minute later by the right clock, the phone takes that copy, starts another set in its
        // place and selects an answer in it: both stamped after the copy it replaced.
        vi.setSystemTime(NOW + MINUTE);
        const phone = memoryStorage();
        const there = open(phone, cloud.transport, 'phone');
        await settle();
        const drawn = stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), phone);
        expect(drawn.startAt).toBe(left.updatedAt + 1);
        saveSet(phone, selectPracticeOption(drawn, P1, 3));
        await syncNow();
        const kept = setHere(phone)!;
        expect(kept).toMatchObject({ id: 'daily-2', drafts: { [P1]: 3 } });
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(kept);
        // The computer opens the site again: it takes the phone's set, and its own copy does not
        // go up again.
        vi.setSystemTime(NOW + 12 * MINUTE);
        const { report } = open(computer, cloud.transport);
        await settle();
        expect(setHere(computer)).toEqual(kept);
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(kept);
        expect(writesBy(cloud.write, 'device')).toHaveLength(1);
        synced(report);
        synced(there.report);
        done();
      }
    });

    it('keeps syncing while a tab of an older release saves the set without its change stamps, and sends the stamped copy', async () => {
      const { cloud, storage, report } = await bothOnTheSet();
      // The name this browser writes under, where all its tabs find it, as the bridge keeps it.
      storage.setItem(PROGRESS_WRITER_KEY, 'device');
      vi.setSystemTime(NOW + MINUTE);
      const selected = selectPracticeOption(setHere(storage)!, P2, 1);
      saveSet(storage, selected);
      // A tab of the older release hears that and saves the set as its parser keeps it: without
      // the change stamps, as a new version of this browser's.
      const key = PROGRESS_JOURNAL_KEY + 'user';
      const journal = JSON.parse(storage.getItem(key)!);
      const unstamped: Partial<PracticeSession> = { ...selected };
      delete unstamped.startAt;
      delete unstamped.changedAt;
      storage.setItem(
        key,
        JSON.stringify({
          ...journal,
          practice: {
            ...journal.practice,
            payload: JSON.stringify(unstamped),
            updatedAt: journal.practice.updatedAt + 1,
          },
        }),
      );
      window.dispatchEvent(new StorageEvent('storage', { key }));
      await syncNow();
      expect(report).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: 'error' }),
      );
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(selected);
      expect(cloud.records.practice.writer).toBe('device');
      expect(JSON.parse(readOwnProgress('practice', storage)!.payload!)).toEqual(
        selected,
      );
      synced(report);
    });

    it('keeps the set this device finished a second time, offline, finished over the phone’s copy from between the two, though the version it took was its first finish', async () => {
      const { cloud, storage, report } = await bothOnTheSet();
      // This device finishes the set online: the version it takes is that cleared copy.
      finish(storage);
      await syncNow();
      const finished = cloud.records.practice;
      expect(finished).toMatchObject({ updatedAt: NOW, writer: 'device' });
      expect(JSON.parse(finished.payload!)).toEqual(setHere(storage));
      const offline = dropWrites(cloud, 'device');
      // The phone, which had not read that, kept on with the set, and sent its copy built on the
      // finish.
      const theirs = selectPracticeOption(started, P2, 3, NOW + 2 * MINUTE);
      await cloud.write('practice', version(JSON.stringify(theirs), NOW + 2 * MINUTE), {
        updatedAt: finished.updatedAt,
        writer: finished.writer,
      });
      // Offline, this device answers the set again, still on its page, and finishes it again.
      vi.setSystemTime(NOW + 3 * MINUTE);
      saveSet(storage, selectPracticeOption(setHere(storage)!, P1, 1));
      await syncNow();
      vi.setSystemTime(NOW + 4 * MINUTE);
      const redone = resetPracticeAnswers(setHere(storage)!);
      expect([redone.answers, redone.drafts]).toEqual([{}, {}]);
      saveSet(storage, redone);
      await syncNow();
      // Back online: the second finish, after the phone's change, stays, and goes up over it.
      offline.delete('device');
      vi.setSystemTime(NOW + 5 * MINUTE);
      await online();
      expect(cloud.records.practice).toMatchObject({ writer: 'device' });
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(redone);
      // The page still holds the set as finished here, cleared to do again.
      expect(setHere(storage)).toEqual(redone);
      synced(report);
    });

    /**
     * Today's set, its first question answered an hour ago, taken by this computer and by the
     * phone, each a page of its own. The computer finishes the set, and that goes up; the phone,
     * which has not read that, then selects an answer to the second question and sends its copy;
     * then the computer reads. `taken`: the version the phone took, as this release keeps it, or
     * as a tab of the live release does, without its work or change stamps.
     */
    async function finishedHereAnsweredThere(taken: 'this release' | 'live release') {
      vi.useFakeTimers({ now: NOW });
      const answered = practice({
        answers: { [P1]: right },
        elapsedSeconds: { [P1]: 40 },
        changedAt: { [P1]: NOW - HOUR },
        startAt: NOW - 2 * HOUR,
      });
      const cloud = server({ practice: version(JSON.stringify(answered), NOW - HOUR) });
      const computer = memoryStorage();
      const phone = memoryStorage();
      const here = open(computer, cloud.transport);
      const there = open(phone, cloud.transport, 'phone');
      await settle();
      expect(setHere(phone)).toEqual(answered);
      if (taken === 'live release') {
        const key = 'shaneweb:progress-baseline:user';
        const { updatedAt, writer } = JSON.parse(phone.getItem(key)!).practice;
        phone.setItem(key, JSON.stringify({ practice: { updatedAt, writer } }));
      }
      // 完成練習 keeps the set, cleared.
      vi.setSystemTime(NOW + MINUTE);
      finish(computer);
      await syncNow();
      expect(cloud.records.practice).toMatchObject({
        updatedAt: NOW + MINUTE,
        writer: 'device',
      });
      vi.setSystemTime(NOW + 2 * MINUTE);
      saveSet(phone, selectPracticeOption(setHere(phone)!, P2, 3));
      await syncNow();
      await cloud.read();
      return { cloud, computer, phone, here, there, answered };
    }

    it('keeps, of the set this computer finished, only what the phone changed in it after that, there, here and in the cloud, though the phone sent its copy before reading the finish, whatever release kept the version it took', async () => {
      for (const taken of ['this release', 'live release'] as const) {
        const { cloud, computer, phone, here, there, answered } =
          await finishedHereAnsweredThere(taken);
        // The answer from before the finish stays cleared, the selection made after it stays.
        // That goes up from the phone, and the computer takes it.
        const kept = {
          ...answered,
          answers: {},
          drafts: { [P2]: 3 },
          elapsedSeconds: {},
          changedAt: { [P2]: NOW + 2 * MINUTE },
          resetAt: NOW + MINUTE,
        };
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(kept);
        expect(cloud.records.practice.writer).toBe('phone');
        expect(setHere(phone)).toEqual(kept);
        expect(setHere(computer)).toEqual(kept);
        synced(here.report);
        synced(there.report);
        done();
      }
    });

    it('keeps the set the phone drew offline in place of the one it took, though this computer finished that one after, whether a read brings the finish before or after the answer to the phone’s upload', async () => {
      for (const first of ['answer', 'read'] as const) {
        vi.useFakeTimers({ now: NOW });
        const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
        const net = network(cloud);
        const computer = memoryStorage();
        const phone = memoryStorage();
        const here = open(computer, net.transport('device'));
        const there = open(phone, net.transport('phone'), 'phone');
        await settle();
        // Offline, the phone draws another set in place of the one it took, and selects an answer.
        net.offline.add('phone');
        vi.setSystemTime(NOW + MINUTE);
        const drawn = stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), phone);
        const theirs = selectPracticeOption(drawn, P1, 3);
        saveSet(phone, theirs);
        await syncNow();
        // After that, this computer finishes the set they both took, and that goes up.
        vi.setSystemTime(NOW + 2 * MINUTE);
        finish(computer);
        await syncNow();
        expect(cloud.records.practice).toMatchObject({
          updatedAt: NOW + 2 * MINUTE,
          writer: 'device',
        });
        // Back online, the phone sends its set, and the answer takes a second: a read (the
        // bridge reading again, or a marker poll) can come in before it.
        vi.setSystemTime(NOW + 3 * MINUTE);
        const write = cloud.write.getMockImplementation()!;
        cloud.write.mockImplementation(async (id, record, base) => {
          const kept = await write(id, record, base);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          return kept;
        });
        await backOnline(net, 'phone');
        if (first === 'answer') await vi.advanceTimersByTimeAsync(1_000);
        await cloud.read();
        await vi.advanceTimersByTimeAsync(5_000);
        // The finished set counts from its start, the drawn one from its later work: that one
        // stays whole and goes up; the computer takes it.
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(theirs);
        expect(cloud.records.practice.writer).toBe('phone');
        expect(setHere(phone)).toEqual(theirs);
        await cloud.read();
        expect(setHere(computer)).toEqual(theirs);
        synced(here.report);
        synced(there.report);
        done();
      }
    });

    it('keeps the set the phone drew in place of the one it took, though a read brings this computer’s finish of that one while the phone’s upload is on its way', async () => {
      vi.useFakeTimers({ now: NOW });
      const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
      const phone = memoryStorage();
      const { report } = open(phone, cloud.transport, 'phone');
      await settle();
      // The phone draws another set in place of the one it took and selects an answer; the
      // answer to its next upload takes a second.
      vi.setSystemTime(NOW + MINUTE);
      const theirs = selectPracticeOption(
        stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), phone),
        P1,
        3,
      );
      saveSet(phone, theirs);
      const write = cloud.write.getMockImplementation()!;
      cloud.write.mockImplementation(async (id, record, base) => {
        const kept = await write(id, record, base);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return kept;
      });
      // Half a minute later this computer, which has not read that, finishes the set they both
      // took, and that goes up.
      await vi.advanceTimersByTimeAsync(30_000);
      const finishedAt = NOW + MINUTE + 30_000;
      await write(
        'practice',
        version(
          JSON.stringify(resetPracticeAnswers(started, finishedAt)),
          finishedAt,
          'device',
        ),
        { updatedAt: NOW - HOUR, writer: 'phone' },
      );
      // The phone's upload goes at its minute, and a marker poll's read brings the finish before
      // the answer.
      await vi.advanceTimersByTimeAsync(30_000 + 200);
      expect(writesBy(cloud.write, 'phone')).toHaveLength(1);
      await cloud.read();
      await vi.advanceTimersByTimeAsync(5_000);
      // The drawn set, worked on after the finished one was started, stays whole and goes up.
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(theirs);
      expect(cloud.records.practice.writer).toBe('phone');
      expect(setHere(phone)).toEqual(theirs);
      synced(report);
    });

    it('keeps the phone’s finish of a set this computer drew and sent, though this computer never took the answer to that upload: its tab was closed or hidden as it sent, closed before the answer, opened hidden and ended before it, or signed out', async () => {
      for (const left of [
        'closed as it sent',
        'hidden as it sent',
        'closed before the answer',
        'opened hidden, ended before the answer',
        'signed out before the answer',
      ] as const) {
        vi.useFakeTimers({ now: NOW });
        const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
        const computer = memoryStorage();
        // A tab opened in the background is hidden from the start, and the system may end it
        // without a word.
        const background =
          left === 'opened hidden, ended before the answer'
            ? vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
            : null;
        const first = open(computer, cloud.transport);
        await settle();
        // This computer draws another set in place of the one it took and selects an answer. Its
        // upload gets there, as the page is hidden or closed or before; the answer never comes,
        // or comes once the page signed out.
        vi.setSystemTime(NOW + MINUTE);
        const drawn = selectPracticeOption(
          stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), computer),
          P1,
          1,
        );
        let answer = () => {};
        cloud.write.mockImplementationOnce(async (id, record) => {
          cloud.records[id] = record;
          await new Promise<void>((resolve) => {
            if (left === 'signed out before the answer') answer = resolve;
          });
          return record;
        });
        saveSet(computer, drawn);
        if (left.endsWith('before the answer')) await syncNow();
        if (left === 'hidden as it sent') {
          const hidden = vi
            .spyOn(document, 'visibilityState', 'get')
            .mockReturnValue('hidden');
          document.dispatchEvent(new Event('visibilitychange'));
          hidden.mockRestore();
        } else if (left.startsWith('closed')) {
          window.dispatchEvent(new Event('pagehide'));
        }
        await settle();
        first.close();
        background?.mockRestore();
        answer();
        await settle();
        expect(JSON.parse(cloud.records.practice.payload!)).toEqual(drawn);
        // The phone takes that set and finishes it.
        vi.setSystemTime(NOW + 12 * MINUTE);
        const phone = memoryStorage();
        const there = open(phone, cloud.transport, 'phone');
        await settle();
        expect(setHere(phone)).toEqual(drawn);
        finish(phone);
        await syncNow();
        const finished = cloud.records.practice;
        expect(finished).toMatchObject({ updatedAt: NOW + 12 * MINUTE, writer: 'phone' });
        // The next day this computer opens the site: the finish was of the set it sent, which
        // stays finished, here too, and nothing goes up from here.
        vi.setSystemTime(NOW + 24 * HOUR);
        const { report } = open(computer, cloud.transport);
        await settle();
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(cloud.records.practice).toEqual(finished);
        expect(setHere(computer)).toEqual(JSON.parse(finished.payload!));
        expect(writesBy(cloud.write, 'device')).toHaveLength(1);
        synced(report);
        synced(there.report);
        done();
      }
    });

    it('keeps the set this phone drew while its browser said it was offline, and closed with the upload unanswered, though the computer finished the one it took after', async () => {
      vi.useFakeTimers({ now: NOW });
      const cloud = server({
        practice: version(JSON.stringify(started), NOW - HOUR, 'tablet'),
      });
      const phone = memoryStorage();
      const first = open(phone, cloud.transport, 'phone');
      await settle();
      // Its browser says it is offline: it draws another set in place of the one it took,
      // selects an answer and closes the tab, its upload never answered.
      const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      vi.setSystemTime(NOW + MINUTE);
      const drawn = selectPracticeOption(
        stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), phone),
        P1,
        3,
      );
      saveSet(phone, drawn);
      cloud.write.mockImplementationOnce(() => new Promise<ProgressRecord>(() => {}));
      window.dispatchEvent(new Event('pagehide'));
      await settle();
      first.close();
      onLine.mockRestore();
      // After that, the computer finishes the set they both took, and that goes up.
      vi.setSystemTime(NOW + 2 * MINUTE);
      await cloud.write(
        'practice',
        version(
          JSON.stringify(resetPracticeAnswers(started, NOW + 2 * MINUTE)),
          NOW + 2 * MINUTE,
          'computer',
        ),
        { updatedAt: NOW - HOUR, writer: 'tablet' },
      );
      // The phone opens the site again: the finished set counts from its start, the drawn one
      // from its later work, which stays whole and goes up.
      vi.setSystemTime(NOW + 3 * MINUTE);
      const { report } = open(phone, cloud.transport, 'phone');
      await settle();
      expect(setHere(phone)).toEqual(drawn);
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(drawn);
      expect(cloud.records.practice.writer).toBe('phone');
      synced(report);
    });

    it('keeps a later finish of the set over what this phone kept of it over an earlier finish and could not send, all changed before the later one', async () => {
      vi.useFakeTimers({ now: NOW });
      // Today's set, its first question answered an hour ago, taken by the tablet, this phone and
      // the computer.
      const answered = practice({
        answers: { [P1]: right },
        changedAt: { [P1]: NOW - HOUR },
        startAt: NOW - 2 * HOUR,
      });
      const cloud = server({
        practice: version(JSON.stringify(answered), NOW - HOUR, 'tablet'),
      });
      // This phone reads the cloud, but its uploads fail until it is back online.
      let isOnline = false;
      const phone = memoryStorage();
      const { report } = open(
        phone,
        {
          listen: cloud.transport.listen,
          write: (id, record, base) =>
            isOnline
              ? cloud.write(id, record, base)
              : Promise.reject({ code: 'unavailable' }),
        },
        'phone',
      );
      await settle();
      // The tablet finishes the set.
      vi.setSystemTime(NOW + MINUTE);
      const tablet = version(
        JSON.stringify(resetPracticeAnswers(answered, NOW + MINUTE)),
        NOW + MINUTE,
        'tablet',
      );
      await cloud.write('practice', tablet, { updatedAt: NOW - HOUR, writer: 'tablet' });
      // The phone, which has not read that, selects an answer to the second question; then it
      // reads the finish, and keeps that selection, made after it.
      vi.setSystemTime(NOW + 2 * MINUTE);
      const selected = selectPracticeOption(setHere(phone)!, P2, 3);
      saveSet(phone, selected);
      await syncNow();
      vi.setSystemTime(NOW + 3 * MINUTE);
      await cloud.read();
      expect(setHere(phone)).toEqual({
        ...selected,
        answers: {},
        changedAt: { [P2]: NOW + 2 * MINUTE },
        resetAt: NOW + MINUTE,
      });
      // The computer, offline, finished the set too, after that selection; its finish goes up
      // over the tablet's.
      const computer = version(
        JSON.stringify(resetPracticeAnswers(answered, NOW + 5 * MINUTE)),
        NOW + 5 * MINUTE,
        'computer',
      );
      await cloud.write('practice', computer, {
        updatedAt: tablet.updatedAt,
        writer: tablet.writer,
      });
      // Back online, the phone: its selection, made before the computer's finish, does not stay.
      vi.setSystemTime(NOW + 6 * MINUTE);
      isOnline = true;
      await online();
      expect(cloud.records.practice).toEqual(computer);
      expect(setHere(phone)).toEqual(JSON.parse(computer.payload!));
      synced(report);
    });

    it('keeps a later finish of a set this phone sent as its tab closed over what it kept of that set over an earlier finish and could not send, all changed before the later one', async () => {
      vi.useFakeTimers({ now: NOW });
      const cloud = server({
        practice: version(JSON.stringify(started), NOW - HOUR, 'tablet'),
      });
      const net = network(cloud);
      const phone = memoryStorage();
      const first = open(phone, net.transport('phone'), 'phone');
      await settle();
      // The phone draws another set in place of the one it took, selects an answer and closes
      // the tab: the upload on leaving gets there, its answer does not.
      vi.setSystemTime(NOW + MINUTE);
      const drawn = selectPracticeOption(
        stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), phone),
        P1,
        1,
      );
      saveSet(phone, drawn);
      cloud.write.mockImplementationOnce(async (id, record) => {
        cloud.records[id] = record;
        return new Promise<ProgressRecord>(() => {});
      });
      window.dispatchEvent(new Event('pagehide'));
      await settle();
      first.close();
      // The tablet takes that set and finishes it.
      const sent = cloud.records.practice;
      vi.setSystemTime(NOW + 2 * MINUTE);
      const tablet = version(
        JSON.stringify(resetPracticeAnswers(drawn, NOW + 2 * MINUTE)),
        NOW + 2 * MINUTE,
        'tablet',
      );
      await cloud.write('practice', tablet, {
        updatedAt: sent.updatedAt,
        writer: sent.writer,
      });
      // Offline, the phone opens the site again and selects an answer to the second question.
      net.offline.add('phone');
      vi.setSystemTime(NOW + 3 * MINUTE);
      const { report } = open(phone, net.transport('phone'), 'phone');
      await settle();
      const selected = selectPracticeOption(setHere(phone)!, P2, 3);
      saveSet(phone, selected);
      // Back online, it reads the tablet's finish and keeps that selection, made after it; its
      // upload of that fails.
      net.offline.delete('phone');
      cloud.write.mockImplementationOnce(async () => {
        throw { code: 'unavailable' };
      });
      vi.setSystemTime(NOW + 4 * MINUTE);
      await cloud.read();
      expect(setHere(phone)).toEqual({
        ...selected,
        drafts: { [P2]: 3 },
        changedAt: { [P2]: NOW + 3 * MINUTE },
        resetAt: NOW + 2 * MINUTE,
      });
      // The computer, which took that set too, finished it offline after that selection; its
      // finish goes up over the tablet's.
      const computer = version(
        JSON.stringify(resetPracticeAnswers(drawn, NOW + 5 * MINUTE)),
        NOW + 5 * MINUTE,
        'computer',
      );
      await cloud.write('practice', computer, {
        updatedAt: tablet.updatedAt,
        writer: tablet.writer,
      });
      // The phone sends again: its selection, made before the computer's finish, does not stay.
      vi.setSystemTime(NOW + 6 * MINUTE);
      await online();
      expect(cloud.records.practice).toEqual(computer);
      expect(setHere(phone)).toEqual(JSON.parse(computer.payload!));
      synced(report);
    });

    it('keeps the set finished, whichever device comes back first, when this computer answered it again offline after its own finish and the phone, which never saw that finish, finished its copy later', async () => {
      for (const first of ['phone', 'computer'] as const) {
        vi.useFakeTimers({ now: NOW });
        const cloud = server({ practice: version(JSON.stringify(started), NOW - HOUR) });
        const net = network(cloud);
        const computer = memoryStorage();
        const phone = memoryStorage();
        const here = open(computer, net.transport('device'));
        const there = open(phone, net.transport('phone'), 'phone');
        await settle();
        net.offline.add('phone');
        // This computer finishes the set, and that goes up.
        vi.setSystemTime(NOW + 2 * MINUTE);
        finish(computer);
        await syncNow();
        expect(cloud.records.practice).toMatchObject({
          updatedAt: NOW + 2 * MINUTE,
          writer: 'device',
        });
        // Offline, it selects an answer in the set again, still on its page.
        net.offline.add('device');
        vi.setSystemTime(NOW + 3 * MINUTE);
        saveSet(computer, selectPracticeOption(setHere(computer)!, P2, 1));
        await syncNow();
        // The phone, offline since before that finish, finishes its copy.
        vi.setSystemTime(NOW + 4 * MINUTE);
        finish(phone);
        await syncNow();
        vi.setSystemTime(NOW + 5 * MINUTE);
        if (first === 'phone') {
          // The phone's finish goes up at its next upload, over this computer's.
          await backOnline(net, 'phone');
          await vi.advanceTimersByTimeAsync(MINUTE);
          expect(cloud.records.practice.writer).toBe('phone');
          await backOnline(net, 'device');
        } else {
          // This computer's selection goes up over its own finish.
          await backOnline(net, 'device');
          expect(JSON.parse(cloud.records.practice.payload!)).toMatchObject({
            drafts: { [P2]: 1 },
          });
          await backOnline(net, 'phone');
          await cloud.read();
        }
        // Either way the set stays finished: this computer's selection, made before the phone's
        // finish, does not come back.
        const finished = JSON.parse(cloud.records.practice.payload!) as PracticeSession;
        expect(finished).toMatchObject({
          answers: {},
          drafts: {},
          resetAt: NOW + 4 * MINUTE,
        });
        expect(setHere(computer)).toEqual(finished);
        expect(setHere(phone)).toEqual(finished);
        synced(here.report);
        synced(there.report);
        done();
      }
    });

    it('keeps whole the set the phone worked on after this computer, offline, put it away for another it then finished or left as drawn', async () => {
      for (const drawn of ['finished', 'left as drawn'] as const) {
        vi.useFakeTimers({ now: NOW });
        // Today's set, its first question answered an hour ago, taken by this computer and the
        // phone.
        const answered = practice({
          answers: { [P1]: right },
          changedAt: { [P1]: NOW - HOUR },
          startAt: NOW - 2 * HOUR,
        });
        const cloud = server({ practice: version(JSON.stringify(answered), NOW - HOUR) });
        const net = network(cloud);
        const storage = memoryStorage();
        const { report } = open(storage, net.transport('device'));
        await settle();
        // Offline, this computer draws another set in its place (開始新題組, which keeps the set
        // with answers cleared first), and finishes it or leaves it as drawn, with no work.
        net.offline.add('device');
        vi.setSystemTime(NOW + MINUTE);
        finish(storage);
        const other = stampNewPracticeSet(drawnAt('daily-2', NOW + MINUTE), storage);
        saveSet(
          storage,
          drawn === 'finished' ? selectPracticeOption(other, P1, 1) : other,
        );
        await syncNow();
        if (drawn === 'finished') {
          vi.setSystemTime(NOW + 2 * MINUTE);
          finish(storage);
          await syncNow();
        }
        expect(JSON.parse(readOwnProgress('practice', storage)!.payload!).id).toBe(
          'daily-2',
        );
        // The phone kept on with the set they took, after that.
        const theirs = selectPracticeOption(answered, P2, 3, NOW + 3 * MINUTE);
        const sent = version(JSON.stringify(theirs), NOW + 3 * MINUTE);
        await cloud.write('practice', sent, { updatedAt: NOW - HOUR, writer: 'phone' });
        // Back online: of the two sets, the one worked on last stays, whole, with its answer from
        // before the draw; this computer takes it and sends nothing over it.
        vi.setSystemTime(NOW + 4 * MINUTE);
        await backOnline(net, 'device');
        expect(cloud.records.practice).toEqual(sent);
        expect(setHere(storage)).toEqual(theirs);
        synced(report);
        done();
      }
    });

    it('weighs a finish by a release that kept no finished set, none in the cloud or here, by time', async () => {
      // The finish at NOW + 2 minutes, by a tab of the release before: in the cloud, or here;
      // the set worked on, on the other side, a minute before it or after it.
      for (const [finishedBy, workedAt] of [
        ['phone', 1],
        ['phone', 3],
        ['this computer', 1],
        ['this computer', 3],
      ] as const) {
        const { cloud, storage, report, phoneSends } = await bothOnTheSet();
        const offline = dropWrites(cloud, 'device');
        const worked = selectPracticeOption(started, P2, 3, NOW + workedAt * MINUTE);
        if (finishedBy === 'phone') {
          vi.setSystemTime(NOW + workedAt * MINUTE);
          saveSet(storage, worked);
          await syncNow();
          await cloud.write('practice', version(null, NOW + 2 * MINUTE), {
            updatedAt: NOW - HOUR,
            writer: 'phone',
          });
        } else {
          vi.setSystemTime(NOW + 2 * MINUTE);
          storage.removeItem(PRACTICE_SESSION_STORAGE_KEY);
          notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
          await syncNow();
          await phoneSends(worked, NOW + workedAt * MINUTE);
        }
        offline.delete('device');
        vi.setSystemTime(NOW + 4 * MINUTE);
        await online();
        // Worked on after the finish: the set stays, whole. Before it: none stays.
        if (workedAt > 2) {
          expect(setHere(storage)).toEqual(worked);
          expect(JSON.parse(cloud.records.practice.payload!)).toEqual(worked);
        } else {
          expect(setHere(storage)).toBeNull();
          expect(cloud.records.practice.payload).toBeNull();
        }
        synced(report);
        done();
      }
    });

    it('sends each set as the server keeps it, byte for byte: one stamp per meaning, none at or before the clear', async () => {
      const { cloud, storage, report } = await bothOnTheSet();
      const steps: Array<(set: PracticeSession) => PracticeSession> = [
        (set) => selectPracticeOption(set, P1, 1),
        (set) => ({
          ...set,
          answers: { [P2]: right },
          changedAt: { ...set.changedAt, [P2]: Date.now() },
        }),
        (set) => resetPracticeAnswers(set),
        (set) => redoPracticeSet(set),
        (set) => selectPracticeOption(set, P2, 2),
      ];
      for (const [index, step] of steps.entries()) {
        vi.setSystemTime(NOW + (index + 1) * MINUTE);
        saveSet(storage, step(setHere(storage)!));
        await syncNow();
      }
      const sent = cloud.write.mock.calls.map(([, record]) => record.payload as string);
      expect(sent).toHaveLength(steps.length);
      for (const payload of sent) {
        expect(normalizeProgress('practice', payload)).toBe(payload);
        const set = JSON.parse(payload) as PracticeSession & { workAt?: number };
        expect(set.workAt).toBeUndefined();
        for (const stamp of Object.values(set.changedAt ?? {})) {
          expect(stamp).toBeGreaterThan(set.resetAt ?? 0);
        }
      }
      // The finish and 重做: one stamp each for the whole set, none per question.
      expect(JSON.parse(sent[2])).toMatchObject({
        resetAt: NOW + 3 * MINUTE,
        startAt: NOW - HOUR,
      });
      expect(JSON.parse(sent[2])).not.toHaveProperty('changedAt');
      expect(JSON.parse(sent[3])).toMatchObject({
        resetAt: NOW + 4 * MINUTE,
        startAt: NOW + 4 * MINUTE,
      });
      expect(JSON.parse(sent[3])).not.toHaveProperty('changedAt');
      synced(report);
    });
  });

  /** The phone's attempt begun at `at` after the 交卷 at `handedInAt`, its first question answered then. */
  const phoneAttempt = (handedInAt: number, at: number) => ({
    ...restartMockExamDraft(
      JSON.parse(handedIn(handedInAt)),
      [Q1, Q2, Q3],
      undefined,
      new Date(at).toISOString(),
      at,
    ),
    [Q1]: entry(2, at),
  });

  it('keeps this computer’s 交卷 of the attempt it began offline after an earlier 交卷 over the phone’s answer made before it, though in an attempt of the phone’s own, begun after the same earlier 交卷', async () => {
    vi.useFakeTimers({ now: NOW });
    // This computer handed the paper in an hour ago: the version it took is that cleared draft.
    const cloud = server({ [ID]: version(handedIn(NOW - HOUR), NOW - HOUR, 'device') });
    const net = network(cloud);
    const storage = memoryStorage();
    const { report } = open(storage, net.transport('device'));
    await settle();
    net.offline.add('device');
    // The phone starts the paper again and answers, built on that 交卷.
    await cloud.write(
      ID,
      version(paper(phoneAttempt(NOW - HOUR, NOW + 2 * MINUTE)), NOW + 2 * MINUTE),
      { updatedAt: NOW - HOUR, writer: 'device' },
    );
    // Offline, this computer starts it again too, answers, and hands it in again after that.
    vi.setSystemTime(NOW + MINUTE);
    saveDraft(storage, JSON.stringify(answer(startAgain(storage), Q2, 1)));
    await syncNow();
    vi.setSystemTime(NOW + 4 * MINUTE);
    handIn(storage);
    await syncNow();
    vi.setSystemTime(NOW + 5 * MINUTE);
    await backOnline(net, 'device');
    // No device asks whose attempt a 交卷 ended: the phone's answer, made before this 交卷, is
    // cleared like any other, and the 交卷 goes up over the phone's copy.
    const handedInHere = JSON.parse(handedIn(NOW + 4 * MINUTE));
    expect(draftHere(storage)).toEqual(handedInHere);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(handedInHere);
    expect(cloud.records[ID]).toMatchObject({
      updatedAt: NOW + 5 * MINUTE,
      writer: 'device',
    });
    expect(writesBy(cloud.write, 'device')).toHaveLength(2);
    synced(report);
  });

  it('keeps the phone’s later 交卷 over the attempt this computer began offline after the 交卷 it took, whether a read brings that 交卷 before or after the answer to this computer’s upload: the answer made before it is cleared', async () => {
    for (const first of ['answer', 'read'] as const) {
      vi.useFakeTimers({ now: NOW });
      // The paper was handed in an hour ago: the version this computer takes is that cleared draft.
      const cloud = server({ [ID]: version(handedIn(NOW - HOUR), NOW - HOUR) });
      const net = network(cloud);
      const storage = memoryStorage();
      const { report } = open(storage, net.transport('device'));
      await settle();
      // Offline, this computer starts the paper again and answers.
      net.offline.add('device');
      vi.setSystemTime(NOW + MINUTE);
      const mine = answer(startAgain(storage), Q2, 1);
      saveDraft(storage, JSON.stringify(mine));
      await syncNow();
      // The phone, built on the same 交卷, starts it again too, answers, and hands that attempt in.
      const attempt = phoneAttempt(NOW - HOUR, NOW + 2 * MINUTE);
      await cloud.write(ID, version(paper(attempt), NOW + 2 * MINUTE), {
        updatedAt: NOW - HOUR,
        writer: 'phone',
      });
      const theirs = version(
        JSON.stringify(handInMockExamDraft(attempt, [Q1, Q2, Q3], NOW + 3 * MINUTE)),
        NOW + 3 * MINUTE,
      );
      await cloud.write(ID, theirs, {
        updatedAt: NOW + 2 * MINUTE,
        writer: 'phone',
      });
      // Back online, this computer sends its attempt, and the answer takes a second: a read can
      // come in before it.
      vi.setSystemTime(NOW + 4 * MINUTE);
      const write = cloud.write.getMockImplementation()!;
      cloud.write.mockImplementation(async (id, record, base) => {
        const kept = await write(id, record, base);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return kept;
      });
      await backOnline(net, 'device');
      if (first === 'answer') await vi.advanceTimersByTimeAsync(1_000);
      await cloud.read();
      await vi.advanceTimersByTimeAsync(5_000);
      // No device asks whose attempt a 交卷 ended: this computer's answer, made before it, is
      // cleared like any other, here too, and nothing of this computer's goes up over it.
      expect(draftHere(storage)).toEqual(JSON.parse(theirs.payload!));
      expect(cloud.records[ID]).toEqual(theirs);
      expect(writesBy(cloud.write, 'device')).toHaveLength(1);
      synced(report);
      cleanups.splice(0).forEach((stop) => stop());
      vi.useRealTimers();
    }
  });

  it('keeps the phone’s 交卷 of the attempt this computer began after the 交卷 it took and sent as its tab closed, though the answer to that upload never came', async () => {
    vi.useFakeTimers({ now: NOW });
    // The paper was handed in an hour ago: the version this computer takes is that cleared draft.
    const cloud = server({ [ID]: version(handedIn(NOW - HOUR), NOW - HOUR) });
    const computer = memoryStorage();
    const first = open(computer, cloud.transport);
    await settle();
    // It starts the paper again, answers, and closes the tab: the upload on leaving gets there,
    // its answer does not.
    vi.setSystemTime(NOW + MINUTE);
    const mine = answer(startAgain(computer), Q1, 1);
    saveDraft(computer, JSON.stringify(mine));
    cloud.write.mockImplementationOnce(async (id, record) => {
      cloud.records[id] = record;
      return new Promise<ProgressRecord>(() => {});
    });
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    first.close();
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(mine);
    // The phone takes that attempt and hands it in.
    vi.setSystemTime(NOW + 12 * MINUTE);
    const phone = memoryStorage();
    const there = open(phone, cloud.transport, 'phone');
    await settle();
    expect(draftHere(phone)).toEqual(mine);
    handIn(phone);
    await syncNow();
    const handedInThere = cloud.records[ID];
    expect(handedInThere).toMatchObject({
      updatedAt: NOW + 12 * MINUTE,
      writer: 'phone',
    });
    expect(JSON.parse(handedInThere.payload!)).toEqual(
      JSON.parse(handedIn(NOW + 12 * MINUTE)),
    );
    // The next day this computer opens the site: the 交卷 was of the attempt it sent, which stays
    // handed in, here too, and nothing goes up from here.
    vi.setSystemTime(NOW + 24 * HOUR);
    const { report } = open(computer, cloud.transport);
    await settle();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(cloud.records[ID]).toEqual(handedInThere);
    expect(draftHere(computer)).toEqual(JSON.parse(handedInThere.payload!));
    expect(writesBy(cloud.write, 'device')).toHaveLength(1);
    synced(report);
    synced(there.report);
  });

  it('keeps, of the phone’s copy, only what it changed after the 交卷 this computer sent as its tab closed, though that upload never got there', async () => {
    vi.useFakeTimers({ now: NOW });
    // This computer and the phone took the draft: the first question answered an hour ago.
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(2, NOW - HOUR) }), NOW - HOUR),
    });
    const computer = memoryStorage();
    const first = open(computer, cloud.transport);
    await settle();
    // It hands the paper in and closes the tab: the upload on leaving never gets there.
    vi.setSystemTime(NOW + MINUTE);
    handIn(computer);
    cloud.write.mockImplementationOnce(() => new Promise<ProgressRecord>(() => {}));
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    first.close();
    // The phone, which saw no 交卷, answers the second question in that attempt.
    vi.setSystemTime(NOW + 2 * MINUTE);
    const theirs = version(
      paper({ [Q1]: entry(2, NOW - HOUR), [Q2]: entry(3, NOW + 2 * MINUTE) }),
      NOW + 2 * MINUTE,
    );
    await cloud.write(ID, theirs, { updatedAt: NOW - HOUR, writer: 'phone' });
    // This computer opens the site again: of the phone's copy, only what it changed after the
    // 交卷 stays, and that goes up from here.
    vi.setSystemTime(NOW + 3 * MINUTE);
    const { report } = open(computer, cloud.transport);
    await settle();
    const kept = {
      [Q1]: marked(NOW + MINUTE),
      [Q2]: entry(3, NOW + 2 * MINUTE),
      [Q3]: marked(NOW + MINUTE),
    };
    expect(draftHere(computer)).toEqual(kept);
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(kept);
    expect(cloud.records[ID].writer).toBe('device');
    synced(report);
  });

  it('keeps a later 交卷 over what this phone kept of the attempt over an earlier 交卷 and could not send, all changed before the later one', async () => {
    vi.useFakeTimers({ now: NOW });
    // The draft, its first question answered an hour ago, taken by the tablet, this phone and
    // the computer.
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(2, NOW - HOUR) }), NOW - HOUR, 'tablet'),
    });
    // This phone reads the cloud, but its uploads fail until it is back online.
    let online = false;
    const phone = memoryStorage();
    const { report } = open(
      phone,
      {
        listen: cloud.transport.listen,
        write: (id, record, base) =>
          online
            ? cloud.write(id, record, base)
            : Promise.reject({ code: 'unavailable' }),
      },
      'phone',
    );
    await settle();
    // The tablet hands the paper in.
    vi.setSystemTime(NOW + MINUTE);
    const tablet = version(handedIn(NOW + MINUTE), NOW + MINUTE, 'tablet');
    await cloud.write(ID, tablet, { updatedAt: NOW - HOUR, writer: 'tablet' });
    // The phone, which has not read that, answers the second question; then it reads the 交卷,
    // and keeps that answer, made after it.
    vi.setSystemTime(NOW + 2 * MINUTE);
    const answered = answer(draftHere(phone), Q2, 3);
    saveDraft(phone, JSON.stringify(answered));
    await syncNow();
    vi.setSystemTime(NOW + 3 * MINUTE);
    await cloud.read();
    expect(draftHere(phone)).toEqual({
      [Q1]: marked(NOW + MINUTE),
      [Q2]: answered[Q2],
      [Q3]: marked(NOW + MINUTE),
    });
    // The computer, offline, handed it in too, after that answer; its 交卷 goes up over the
    // tablet's.
    const computer = version(handedIn(NOW + 5 * MINUTE), NOW + 5 * MINUTE, 'computer');
    await cloud.write(ID, computer, {
      updatedAt: tablet.updatedAt,
      writer: tablet.writer,
    });
    // Back online, the phone: the computer's 交卷 was of the attempt it kept part of, all
    // changed before that 交卷, which stays handed in, here too.
    vi.setSystemTime(NOW + 6 * MINUTE);
    online = true;
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(cloud.records[ID]).toEqual(computer);
    expect(draftHere(phone)).toEqual(JSON.parse(computer.payload!));
    synced(report);
  });

  it('does not forget a 交卷 once a draft with a later answer goes up over it: what a tablet that never saw it changed before it stays cleared', async () => {
    vi.useFakeTimers({ now: NOW });
    // The draft, its first question answered an hour ago, taken by all three devices.
    const cloud = server({
      [ID]: version(paper({ [Q1]: entry(1, NOW - HOUR) }), NOW - HOUR),
    });
    const net = network(cloud);
    const [computer, phone, tablet] = [memoryStorage(), memoryStorage(), memoryStorage()];
    const pages = [
      open(computer, net.transport('device')),
      open(phone, net.transport('phone'), 'phone'),
      open(tablet, net.transport('tablet'), 'tablet'),
    ];
    await settle();
    // Offline, the tablet changes the first answer and answers the third question.
    net.offline.add('tablet');
    net.offline.add('phone');
    vi.setSystemTime(NOW + 30_000);
    saveDraft(tablet, JSON.stringify(answer(answer(draftHere(tablet), Q1, 2), Q3, 0)));
    await syncNow();
    // The computer hands the paper in. The phone, offline too, answers the second question
    // after that; back online, its merge with the 交卷 goes up.
    vi.setSystemTime(NOW + MINUTE);
    handIn(computer);
    await syncNow();
    vi.setSystemTime(NOW + 2 * MINUTE);
    const answered = answer(draftHere(phone), Q2, 3);
    saveDraft(phone, JSON.stringify(answered));
    await syncNow();
    await backOnline(net, 'phone');
    const merged = {
      [Q1]: marked(NOW + MINUTE),
      [Q2]: answered[Q2],
      [Q3]: marked(NOW + MINUTE),
    };
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(merged);
    expect(cloud.records[ID].writer).toBe('phone');
    // Back online, the tablet: the 交卷 still tells which of its changes came before it, and
    // none of them comes back, there, here or in the cloud.
    vi.setSystemTime(NOW + 3 * MINUTE);
    await backOnline(net, 'tablet');
    await cloud.read();
    for (const storage of [computer, phone, tablet]) {
      expect(draftHere(storage)).toEqual(merged);
    }
    expect(JSON.parse(cloud.records[ID].payload!)).toEqual(merged);
    expect(writesBy(cloud.write, 'tablet')).toHaveLength(1);
    for (const page of pages) synced(page.report);
  });

  describe('a guest’s drafts, at this browser’s first sign-in', () => {
    it('keeps the account’s set and paper draft over a set the guest finished or only drew here and a paper it handed in or only opened, and sends the paper the guest is still answering', async () => {
      // The guest's drafts as this release keeps them, or as a release before this one left
      // them: none after 完成練習 and 交卷.
      for (const guest of [
        'finished',
        'only drawn',
        'cleared by a release before',
      ] as const) {
        vi.useFakeTimers({ now: NOW });
        const DAY = 24 * HOUR;
        // On the account's phone: a daily set last worked on two days ago, saved before there
        // were change stamps, and the paper answered a week ago.
        const set = version(
          JSON.stringify(practice({ id: 'daily-account', currentIndex: 0 })),
          NOW - 2 * DAY,
        );
        const draft = version(paper({ [Q1]: entry(2, NOW - 7 * DAY) }), NOW - 7 * DAY);
        const cloud = server({ practice: set, [ID]: draft });
        const storage = memoryStorage();
        // Signed out on this browser, an hour ago, the guest finished a daily set of its own, or
        // only drew one, and handed in the same paper. It only opened another paper, and is
        // still answering a third.
        const opened = {
          'law-112-01': entry(undefined, undefined, { visitedAt: NOW - HOUR }),
        };
        const answering = { 'law-113-01': entry(1, NOW - HOUR) };
        const scopes: Record<string, object> = {
          'paper:law:112': opened,
          'paper:law:113': answering,
        };
        if (guest === 'cleared by a release before') {
          storage.setItem(
            PROGRESS_JOURNAL_KEY,
            JSON.stringify({
              practice: version(null, NOW - HOUR, 'device'),
              [ID]: version(null, NOW - HOUR, 'device'),
            }),
          );
        } else {
          const own = practice({ id: 'daily-guest', startAt: NOW - 2 * HOUR });
          saveSet(
            storage,
            guest === 'finished'
              ? resetPracticeAnswers(own, NOW - HOUR)
              : { ...own, answers: {} },
          );
          scopes['paper:law:114'] = handInMockExamDraft(
            { [Q1]: entry(3, NOW - 2 * HOUR) },
            [Q1, Q2, Q3],
            NOW - HOUR,
          );
        }
        storage.setItem('shaneweb:quiz-progress', JSON.stringify({ version: 2, scopes }));
        const { report } = open(storage, cloud.transport);
        await settle();
        // What the guest cleared or only drew or opened was none of the account's work, nor
        // work of its own: the account's copies stay, here too.
        expect(cloud.records.practice).toEqual(set);
        expect(cloud.records[ID]).toEqual(draft);
        expect(setHere(storage)).toEqual(JSON.parse(set.payload!));
        expect(draftHere(storage)).toEqual(JSON.parse(draft.payload!));
        const { scopes: kept } = JSON.parse(storage.getItem('shaneweb:quiz-progress')!);
        expect(kept['paper:law:112']).toBeUndefined();
        // The guest's work in progress joins the account.
        expect(cloud.write.mock.calls.map(([id]) => id)).toEqual(['paper-law-113']);
        expect(JSON.parse(cloud.records['paper-law-113'].payload!)).toEqual(answering);
        synced(report);
        cleanups.splice(0).forEach((stop) => stop());
        vi.useRealTimers();
      }
    });

    it('weighs the set and the paper a guest was answering against the account’s finish and 交卷 made after them like any copies, though the first read failed', async () => {
      // As this release keeps them, or as a release before this one left them: none.
      for (const release of ['this', 'before'] as const) {
        vi.useFakeTimers({ now: NOW });
        // On the account's phone, an hour ago: a daily set drawn three hours ago finished, and the
        // paper handed in.
        const finished = resetPracticeAnswers(
          practice({ id: 'daily-account', startAt: NOW - 3 * HOUR }),
          NOW - HOUR,
        );
        const records =
          release === 'this'
            ? {
                practice: version(JSON.stringify(finished), NOW - HOUR),
                [ID]: version(handedIn(NOW - HOUR), NOW - HOUR),
              }
            : { practice: version(null, NOW - HOUR), [ID]: version(null, NOW - HOUR) };
        const cloud = server(records);
        const storage = memoryStorage();
        // Signed out on this browser, two hours ago, a guest selected an answer in a set of its own
        // and answered the same paper.
        const set = selectPracticeOption(
          practice({ id: 'daily-guest', answers: {}, currentIndex: 0 }),
          Q1,
          1,
          NOW - 2 * HOUR,
        );
        const draft = { [Q1]: entry(3, NOW - 2 * HOUR) };
        storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(set));
        storage.setItem(
          'shaneweb:quiz-progress',
          JSON.stringify({ version: 2, scopes: { 'paper:law:114': draft } }),
        );
        // At sign-in the first read fails, and the page connects again, as the bridge does.
        const first = open(storage, {
          listen: (_receive, error) => {
            error({ code: 'unavailable' });
            return () => {};
          },
          write: cloud.write,
        });
        await settle();
        expect(first.report).toHaveBeenLastCalledWith(
          expect.objectContaining({ status: 'error' }),
        );
        first.close();
        const { report } = open(storage, cloud.transport);
        await settle();
        if (release === 'this') {
          // The guest's set, another one, was worked on after the account's was drawn: it stays,
          // and goes up. The 交卷 came after the guest's answer, which is cleared like any other:
          // the account's paper stays handed in.
          expect(setHere(storage)).toEqual(set);
          expect(JSON.parse(cloud.records.practice.payload!)).toEqual(set);
          expect(cloud.records.practice.writer).toBe('device');
          expect(draftHere(storage)).toEqual(JSON.parse(handedIn(NOW - HOUR)));
          expect(cloud.records[ID]).toEqual(records[ID]);
        } else {
          // None held tells nothing but its time: nothing the guest did was after it.
          expect(setHere(storage)).toBeNull();
          expect(draftHere(storage)).toBeNull();
          expect(cloud.records).toEqual(records);
        }
        synced(report);
        cleanups.splice(0).forEach((stop) => stop());
        vi.useRealTimers();
      }
    });

    it('keeps the set a guest was answering over the account’s set drawn before it and finished after it, though keeping the version taken failed once', async () => {
      vi.useFakeTimers({ now: NOW });
      // On the account's phone, an hour ago: a daily set drawn three hours ago finished.
      const finished = resetPracticeAnswers(
        practice({ id: 'daily-account', startAt: NOW - 3 * HOUR }),
        NOW - HOUR,
      );
      const cloud = server({ practice: version(JSON.stringify(finished), NOW - HOUR) });
      const storage = memoryStorage();
      // Signed out on this browser, two hours ago, a guest selected an answer in a set of its own.
      const set = selectPracticeOption(
        practice({ id: 'daily-guest', answers: {}, currentIndex: 0 }),
        Q1,
        1,
        NOW - 2 * HOUR,
      );
      storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(set));
      // At sign-in, keeping the version taken fails once, as when storage is full, and the page
      // connects again, as the bridge does.
      const setItem = storage.setItem;
      let full = true;
      storage.setItem = (key, value) => {
        if (full && key === 'shaneweb:progress-baseline:user') {
          full = false;
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        setItem(key, value);
      };
      const first = open(storage, cloud.transport);
      await settle();
      expect(first.report).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'error' }),
      );
      first.close();
      const { report } = open(storage, cloud.transport);
      await settle();
      // Of two different sets, the guest's was worked on last: it stays, and goes up.
      expect(setHere(storage)).toEqual(set);
      expect(JSON.parse(cloud.records.practice.payload!)).toEqual(set);
      synced(report);
    });

    it.each([
      ['this release, which keeps the set cleared', true],
      ['a release before this one, which kept none', false],
    ])(
      'weighs by time a finish of the account’s set it took in place of the guest’s, though keeping the version taken failed once: finished by %s',
      async (_, keepsSet) => {
        vi.useFakeTimers({ now: NOW });
        // On the account's phone, an hour ago: a selection in a set of its own.
        const account = selectPracticeOption(
          practice({ id: 'daily-account', answers: {}, currentIndex: 0 }),
          Q1,
          1,
          NOW - HOUR,
        );
        const cloud = server({ practice: version(JSON.stringify(account), NOW - HOUR) });
        const storage = memoryStorage();
        // Signed out on this browser, two hours ago, a guest selected an answer in a set of its own.
        const guest = selectPracticeOption(
          practice({ id: 'daily-guest', answers: {}, currentIndex: 0 }),
          Q1,
          2,
          NOW - 2 * HOUR,
        );
        storage.setItem(PRACTICE_SESSION_STORAGE_KEY, JSON.stringify(guest));
        // At sign-in the account's set, worked on last, takes the guest's place; keeping the
        // version taken fails once, as when storage is full.
        const setItem = storage.setItem;
        let full = true;
        storage.setItem = (key, value) => {
          if (full && key === 'shaneweb:progress-baseline:user') {
            full = false;
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
          }
          setItem(key, value);
        };
        const first = open(storage, cloud.transport);
        await settle();
        expect(setHere(storage)).toEqual(account);
        // This browser selects another answer in it, and its page closes.
        vi.setSystemTime(NOW + MINUTE);
        saveSet(storage, selectPracticeOption(setHere(storage)!, Q2, 3));
        first.close();
        // The phone then finishes that set.
        const finished = version(
          keepsSet
            ? JSON.stringify(resetPracticeAnswers(account, NOW + 2 * MINUTE))
            : null,
          NOW + 2 * MINUTE,
        );
        await cloud.write('practice', finished, {
          updatedAt: NOW - HOUR,
          writer: 'phone',
        });
        // The page connects again: the set here is the account's, built on its cloud copy, not on
        // nothing. The finish, made after this browser's selection, stands, as with no version
        // taken.
        vi.setSystemTime(NOW + 3 * MINUTE);
        const { report } = open(storage, cloud.transport);
        await settle();
        expect(cloud.records.practice).toEqual(finished);
        expect(
          JSON.parse(readOwnProgress('practice', storage)?.payload ?? 'null'),
        ).toEqual(JSON.parse(finished.payload ?? 'null'));
        synced(report);
      },
    );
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
    // this client does not upload then, ahead of the read that may take or merge the cloud's copy.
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
