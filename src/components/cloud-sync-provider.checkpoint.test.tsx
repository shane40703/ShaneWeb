import { act, cleanup, render } from '@testing-library/react';
import { useEffect, type Dispatch } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncProvider, useCloudSync } from '@/components/cloud-sync-provider';
import { CloudApiError } from '@/lib/cloud-api';
import {
  CLOUD_SYNC_CHECKPOINT_PREFIX,
  OTHER_ATTEMPTS_RECHECK_MS,
} from '@/lib/cloud-sync-checkpoint';
import type { SyncKind } from '@/lib/cloud-sync-kinds';
import { createDefaultState, STORAGE_KEY } from '@/lib/study';
import type { SyncPull } from '@/lib/sync-api';
import type { AppState, QuizAttempt, SyncedNote } from '@/lib/types';
import type { AppAction } from '@/state/app-reducer';
import { AppStateProvider, useAppState } from '@/state/app-state';

type Data = Record<string, unknown>;

// A stand-in for /api/cloud/sync that keeps what the checkpoint relies on: a since-read holds
// the records whose server syncedAt is at or after its bound, an accepted write gets the
// server's clock (stored to the sub-millisecond, answered rounded down), a count or a full
// read sees every record, a deletion lands together with its log entry, and an upload of a
// record the log lists is answered as deleted instead of written.
const cloud = vi.hoisted(() => ({
  clock: 10_000,
  server: new Map<string, Record<string, unknown>>(),
  reads: [] as { path: string; after: number | null; ids?: string[] }[],
  // The reason each whole-collection read gave the server, in order.
  fullReads: [] as { path: string; reason?: string }[],
  documentsReturned: [] as number[],
  // Documents read on their own: the deletion log and 難題標記.
  docReads: [] as string[],
  counts: [] as string[],
  countFails: false,
  // More records than the server counts for one load.
  countUnknown: false,
  // A page of a whole-collection read fails, after the reads before it went through.
  fullReadFails: false,
  // What the next reads of the deletion log fail with, if anything.
  logError: null as unknown,
  // What reads fail with, by collection and request, if anything.
  readError: null as null | ((path: string, request: SyncPull) => unknown),
  // When a read says it was read, instead of the server's clock.
  readTime: null as number | null,
  // Held before 難題標記 is read, the last read of a load.
  difficultHold: null as Promise<void> | null,
  // Every record sent up, once per request that carried it.
  writes: [] as string[],
  writeDelay: 100 as number | null,
  pushError: null as unknown,
  // Ids the next pushes answer as refused.
  refuse: new Set<string>(),
  deleteCalls: 0,
  // The ids each deletion request carried, in order, failed ones included.
  deleteRequests: [] as string[][],
  // Attempts deleted by a request that went through.
  deleted: [] as string[],
  deleteDelay: 100,
  deleteError: null as unknown,
}));
// The page's one marker poll: tests say when a kind changed.
const marker = vi.hoisted(() => ({
  subscriptions: 0,
  subscribers: new Set<{
    onChange(kinds: string[]): void;
    onError?(error: unknown): void;
    onSuccess?(): void;
  }>(),
  baseline: Promise.resolve() as Promise<void>,
}));
const auth = vi.hoisted(() => ({ next: null as null | ((user: unknown) => void) }));

vi.mock('@/lib/firebase-client', () => ({
  firebaseConfigurationAvailable: () => true,
  firestoreDebugRequested: () => false,
  getFirebaseServices: () => ({ auth: {} }),
}));
vi.mock('@/components/progress-sync-bridge', () => ({ ProgressSyncBridge: () => null }));
vi.mock('@/lib/note-image-storage', () => ({
  readStoredNoteImages: async () => null,
  writeStoredNoteImages: async () => {},
  stateWithoutNoteImages: (state: object) => state,
}));
vi.mock('firebase/auth', () => ({
  GoogleAuthProvider: class {},
  getRedirectResult: () => Promise.resolve(null),
  onAuthStateChanged: (_auth: unknown, next: (user: unknown) => void) => {
    auth.next = next;
    const timer = setTimeout(() => next({ uid: 'u1' }), 0);
    return () => clearTimeout(timer);
  },
  signInWithRedirect: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('@/lib/cloud-sync-marker', () => ({
  SYNC_MARKER_MIN_GAP_MS: 30_000,
  subscribeSyncMarker: (
    _uid: string,
    handlers: typeof marker.subscribers extends Set<infer H> ? H : never,
  ) => {
    marker.subscriptions += 1;
    marker.subscribers.add(handlers);
    return {
      baseline: marker.baseline,
      unsubscribe: () => marker.subscribers.delete(handlers),
    };
  },
  pollSyncMarkerSoon: () => {},
}));
vi.mock('@/lib/sync-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sync-api')>();
  const { CloudApiError: ApiError } = await import('@/lib/cloud-api');
  const offline = () =>
    new ApiError({ code: 'unavailable', message: 'Offline', network: true });
  const parent = (path: string) => path.split('/').slice(0, -1).join('/');
  const idOf = (path: string) => path.split('/').pop() ?? '';
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const millis = (value: unknown) =>
    typeof value === 'number' ? Math.floor(value) : null;
  const rawDoc = ([path, data]: [string, Data]) => {
    const { syncedAt, ...stored } = data;
    return { id: idOf(path), data: structuredClone(stored), syncedAt: millis(syncedAt) };
  };
  const view = (collection: string, after: number | null, ids?: readonly string[]) =>
    [...cloud.server].filter(
      ([path, data]) =>
        parent(path) === collection &&
        (after === null ||
          (typeof data.syncedAt === 'number' && data.syncedAt >= after)) &&
        (!ids || ids.includes(idOf(path))),
    );
  // The server's clock is past every commit.
  const serverNow = () =>
    Math.max(
      cloud.clock,
      ...[...cloud.server.values()].map((data) => millis(data.syncedAt) ?? 0),
    );
  const pull = async (collection: string, request: SyncPull) => {
    const after = request.mode === 'since' ? request.after : null;
    const ids = request.mode === 'ids' ? [...request.ids] : undefined;
    cloud.reads.push({ path: collection, after, ...(ids && { ids }) });
    if (request.mode === 'all') {
      cloud.fullReads.push({ path: collection, reason: request.reason });
    }
    const failure = cloud.readError?.(collection, request);
    if (failure) throw failure;
    if (request.mode === 'all' && cloud.fullReadFails) throw offline();
    const docs = view(collection, after, ids).map(rawDoc);
    cloud.documentsReturned.push(docs.length);
    return {
      docs,
      readTime: cloud.readTime ?? serverNow(),
    };
  };
  // A request that fails, offline or refused, fails at once; one that goes through takes
  // `delay`, or never answers.
  const answer = async <T,>(delay: number | null, error: unknown, settle: () => T) => {
    if (error) throw error;
    if (delay === null) return new Promise<T>(() => {});
    await wait(delay);
    return settle();
  };
  const logPath = 'users/u1/deletions/attempts';
  const loggedIds = () => (cloud.server.get(logPath)?.attemptIds ?? []) as string[];
  return {
    ...actual,
    pullAttempts: (request: SyncPull) => pull('users/u1/attempts', request),
    pullNotes: (request: SyncPull) => pull('users/u1/notes', request),
    countAttempts: async () => {
      cloud.counts.push('users/u1/attempts');
      if (cloud.countFails) throw offline();
      return cloud.countUnknown ? null : view('users/u1/attempts', null).length;
    },
    readDeletionLog: async () => {
      cloud.docReads.push(logPath);
      if (cloud.logError) throw cloud.logError;
      const data = cloud.server.get(logPath);
      return {
        exists: Boolean(data),
        attemptIds: loggedIds(),
        syncedAt: millis(data?.syncedAt),
      };
    },
    readDifficult: async () => {
      const path = 'users/u1/settings/difficult';
      if (cloud.difficultHold) await cloud.difficultHold;
      cloud.docReads.push(path);
      const data = cloud.server.get(path);
      return {
        exists: Boolean(data),
        questionIds: (data?.questionIds as string[] | undefined) ?? [],
        updatedAt: null,
        syncedAt: null,
        valid: true,
      };
    },
    pushAttempts: (attempts: QuizAttempt[]) => {
      attempts.forEach((attempt) => cloud.writes.push(`users/u1/attempts/${attempt.id}`));
      return answer(cloud.writeDelay, cloud.pushError, () => {
        const logged = new Set(loggedIds());
        return attempts.map((attempt) => {
          if (cloud.refuse.has(attempt.id)) {
            return {
              id: attempt.id,
              status: 'rejected' as const,
              reason: 'invalid-count',
            };
          }
          if (logged.has(attempt.id))
            return { id: attempt.id, status: 'deleted' as const };
          cloud.clock += 1_000;
          cloud.server.set(`users/u1/attempts/${attempt.id}`, {
            ...attempt,
            syncedAt: cloud.clock + 0.5,
          });
          return { id: attempt.id, status: 'written' as const };
        });
      });
    },
    pushNotes: (notes: SyncedNote[]) => {
      notes.forEach((note) => cloud.writes.push(`users/u1/notes/${note.questionId}`));
      return answer(cloud.writeDelay, cloud.pushError, () =>
        notes.map((note) => {
          const path = `users/u1/notes/${note.questionId}`;
          const stored = cloud.server.get(path);
          if (
            typeof stored?.updatedAt === 'string' &&
            stored.updatedAt > note.updatedAt
          ) {
            return {
              questionId: note.questionId,
              status: 'kept-newer' as const,
              server: rawDoc([path, stored]),
            };
          }
          cloud.clock += 1_000;
          cloud.server.set(path, { ...note, syncedAt: cloud.clock + 0.5 });
          return { questionId: note.questionId, status: 'written' as const };
        }),
      );
    },
    deleteAttempts: (ids: string[]) => {
      cloud.deleteCalls += 1;
      cloud.deleteRequests.push([...ids]);
      return answer(cloud.deleteDelay, cloud.deleteError, () => {
        // Deleted and logged in one commit, on the server's clock.
        cloud.clock += 1_000;
        ids.forEach((id) => {
          cloud.deleted.push(`users/u1/attempts/${id}`);
          cloud.server.delete(`users/u1/attempts/${id}`);
        });
        cloud.server.set(logPath, {
          attemptIds: [...loggedIds().filter((id) => !ids.includes(id)), ...ids].slice(
            -1000,
          ),
          syncedAt: cloud.clock + 0.5,
        });
        return [...ids];
      });
    },
    applyDifficult: async (changes: Record<string, boolean>) => ({
      questionIds: Object.entries(changes)
        .filter(([, marked]) => marked)
        .map(([id]) => id)
        .sort(),
      updatedAt: null,
      syncedAt: null,
    }),
  };
});

const controls: {
  state: AppState | null;
  dispatch: Dispatch<AppAction>;
  status?: string;
  error?: string;
  pausedUntil?: number | null;
} = {
  state: null,
  dispatch: () => {},
};
// Pages open side by side, by name.
const tabs: Record<string, typeof controls> = {};

function Controls({ tab }: { tab?: string }) {
  const { state, dispatch } = useAppState();
  const { status, error, pausedUntil } = useCloudSync();
  useEffect(() => {
    if (tab) {
      tabs[tab] = { state, dispatch, status, error, pausedUntil };
      return;
    }
    controls.state = state;
    controls.dispatch = dispatch;
    controls.status = status;
    controls.error = error;
    controls.pausedUntil = pausedUntil;
  }, [tab, state, dispatch, status, error, pausedUntil]);
  return null;
}

const NOTE = 'law-114-01';
const OTHER_NOTE = 'law-114-02';
const V1 = '2026-11-12T10:00:00.000Z';
const V2 = '2026-11-12T10:30:00.000Z';
const CHECKPOINT_KEY = `${CLOUD_SYNC_CHECKPOINT_PREFIX}u1`;
const attemptsPath = 'users/u1/attempts';
const notesPath = 'users/u1/notes';
const logPath = 'users/u1/deletions/attempts';
const difficultPath = 'users/u1/settings/difficult';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const offline = () =>
  new CloudApiError({ code: 'unavailable', message: 'Offline', network: true });
const budgetSpent = (retryAt: number) =>
  new CloudApiError({
    code: 'resource-exhausted',
    message: 'The daily budget is spent',
    status: 503,
    reason: 'daily-budget',
    retryAt,
  });

function savedAttempt(id: string): QuizAttempt {
  return {
    id,
    mode: 'practice',
    subject: 'law',
    year: null,
    questionIds: ['law-114-01'],
    answers: { 'law-114-01': 1 },
    startedAt: '2026-11-12T00:00:00.000Z',
    submittedAt: '2026-11-12T00:01:00.000Z',
    elapsedSeconds: 60,
    correctCount: 1,
    wrongCount: 0,
    unansweredCount: 0,
  };
}

/** Synced at `syncedAt` ms, plus a fraction the answers round down. */
function onServer(id: string, syncedAt: number) {
  cloud.server.set(`${attemptsPath}/${id}`, {
    ...savedAttempt(id),
    syncedAt: syncedAt + 0.5,
  });
}

function noteOnServer(questionId: string, updatedAt: string, syncedAt: number) {
  cloud.server.set(`${notesPath}/${questionId}`, {
    questionId,
    content: `筆記 ${updatedAt}`,
    updatedAt,
    syncedAt: syncedAt + 0.5,
  });
}

function onThisDevice(attemptIds: string[], notes: Record<string, string> = {}) {
  const state = createDefaultState();
  state.attempts = attemptIds.map(savedAttempt);
  for (const [questionId, updatedAt] of Object.entries(notes)) {
    state.notes[questionId] = `筆記 ${updatedAt}`;
    state.noteUpdatedAt[questionId] = updatedAt;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

/** Deleted on some device and added to the account's deletion log, oldest first. */
function logged(...attemptIds: string[]) {
  const previous = (cloud.server.get(logPath)?.attemptIds ?? []) as string[];
  attemptIds.forEach((id) => cloud.server.delete(`${attemptsPath}/${id}`));
  cloud.server.set(logPath, {
    attemptIds: [...previous, ...attemptIds],
    syncedAt: (cloud.clock += 1_000) + 0.5,
  });
}

const serverLog = () => cloud.server.get(logPath)?.attemptIds;

function checkpoint(values: {
  attemptsAfter?: number;
  notesAfter?: number;
  attemptIds?: string[];
  otherAttemptIds?: string[];
  otherCheckedAt?: number;
  deletedAttemptIds?: string[];
  noteVersions?: Record<string, string>;
}) {
  localStorage.setItem(
    CHECKPOINT_KEY,
    JSON.stringify({
      version: 1,
      attemptsAfter: 0,
      notesAfter: 0,
      attemptIds: [],
      noteVersions: {},
      ...values,
    }),
  );
}

const savedCheckpoint = () => JSON.parse(localStorage.getItem(CHECKPOINT_KEY) ?? 'null');
const sorted = (ids: string[]) => [...ids].sort();
const localAttemptIds = () =>
  sorted(controls.state?.attempts.map((attempt) => attempt.id) ?? []);
const tabAttemptIds = (tab: string) =>
  sorted(tabs[tab]?.state?.attempts.map((attempt) => attempt.id) ?? []);
const writesTo = (path: string) => cloud.writes.filter((write) => write === path).length;

/** Lets fake time pass in small steps, so React renders and runs effects between them. */
async function pass(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 20) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
  }
}

async function load() {
  render(
    <AppStateProvider>
      <CloudSyncProvider>
        <Controls />
      </CloudSyncProvider>
    </AppStateProvider>,
  );
  await pass(500);
  expect(marker.subscribers.size).toBeGreaterThan(0);
}

/** Pages of one browser open at once: they share its storage, each with its own reads. */
async function openTabs(...names: string[]) {
  names.forEach((name) =>
    render(
      <AppStateProvider>
        <CloudSyncProvider>
          <Controls tab={name} />
        </CloudSyncProvider>
      </AppStateProvider>,
    ),
  );
  await pass(500);
}

/** A page closed and opened again in the same browser. */
async function reload() {
  cleanup();
  cloud.reads = [];
  cloud.counts = [];
  cloud.docReads = [];
  await load();
}

/** The marker poll reports that these kinds changed on the server. */
async function changed(...kinds: SyncKind[]) {
  await act(async () => {
    marker.subscribers.forEach((handlers) => handlers.onChange(kinds));
  });
  await pass(100);
}

/** The reads a change of these kinds makes this page do. */
async function readsAfter(...kinds: SyncKind[]) {
  const before = cloud.reads.length;
  await changed(...kinds);
  return cloud.reads.slice(before);
}

/** Another device writes this record, and the marker says so. */
async function elsewhere(path: string, data: Data) {
  cloud.server.set(path, data);
  await changed(path.startsWith(`${notesPath}/`) ? 'notes' : 'attempts');
}

/** Another device deletes these and logs them, and the marker says so. */
async function deletedElsewhere(...attemptIds: string[]) {
  logged(...attemptIds);
  await changed('deletions', 'attempts');
}

describe('CloudSyncProvider checkpoint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    localStorage.clear();
    cloud.clock = 10_000;
    cloud.documentsReturned = [];
    cloud.server.clear();
    cloud.reads = [];
    cloud.fullReads = [];
    cloud.docReads = [];
    cloud.counts = [];
    cloud.countFails = false;
    cloud.countUnknown = false;
    cloud.fullReadFails = false;
    cloud.logError = null;
    cloud.readError = null;
    cloud.readTime = null;
    cloud.difficultHold = null;
    cloud.writes = [];
    cloud.writeDelay = 100;
    cloud.pushError = null;
    cloud.refuse.clear();
    cloud.deleteCalls = 0;
    cloud.deleteRequests = [];
    cloud.deleted = [];
    cloud.deleteDelay = 100;
    cloud.deleteError = null;
    marker.subscriptions = 0;
    marker.subscribers.clear();
    marker.baseline = Promise.resolve();
    controls.state = null;
    Object.keys(tabs).forEach((tab) => delete tabs[tab]);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads only what was synced since the checkpoint, plus one count', async () => {
    onServer('a1', 1_000);
    onServer('a2', 2_000);
    // Synced from another device after this browser last read.
    onServer('a3', 3_000);
    noteOnServer(NOTE, V1, 1_500);
    onThisDevice(['a1', 'a2'], { [NOTE]: V1 });
    checkpoint({
      attemptsAfter: 2_000,
      notesAfter: 1_500,
      attemptIds: ['a1', 'a2'],
      noteVersions: { [NOTE]: V1 },
    });
    await load();
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: 2_000 },
      { path: notesPath, after: 1_500 },
    ]);
    expect(cloud.counts).toEqual([attemptsPath]);
    // The deletion log and 難題標記, and one marker poll for the whole page.
    expect(cloud.docReads).toEqual([logPath, difficultPath]);
    expect(marker.subscriptions).toBe(1);
    expect(cloud.writes).toEqual([]);
    expect(localAttemptIds()).toEqual(['a1', 'a2', 'a3']);
    expect(savedCheckpoint()).toMatchObject({
      attemptsAfter: 10_000,
      notesAfter: 10_000,
    });
    expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a2', 'a3']);
    // Later reads start from what this page has read.
    expect(await readsAfter('attempts', 'notes')).toEqual([
      { path: attemptsPath, after: 10_000 },
      { path: notesPath, after: 10_000 },
    ]);
  });

  it('reads nothing before the marker has its first answer', async () => {
    let answer!: () => void;
    marker.baseline = new Promise((resolve) => {
      answer = resolve;
    });
    onThisDevice([]);
    render(
      <AppStateProvider>
        <CloudSyncProvider>
          <Controls />
        </CloudSyncProvider>
      </AppStateProvider>,
    );
    await pass(500);
    expect(marker.subscriptions).toBe(1);
    expect(cloud.docReads).toEqual([]);
    expect(cloud.reads).toEqual([]);
    await act(async () => answer());
    await pass(100);
    expect(cloud.docReads).toEqual([logPath, difficultPath]);
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: null },
      { path: notesPath, after: null },
    ]);
  });

  it('reads what the marker reported while the load ran once the load is done', async () => {
    let release!: () => void;
    cloud.difficultHold = new Promise((resolve) => {
      release = resolve;
    });
    noteOnServer(NOTE, V1, 1_500);
    onThisDevice([]);
    await load();
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: null },
      { path: notesPath, after: null },
    ]);
    await changed('notes');
    // Nothing more until the load is done.
    expect(cloud.reads).toHaveLength(2);
    await act(async () => release());
    await pass(100);
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: null },
      { path: notesPath, after: null },
      { path: notesPath, after: 10_000 },
    ]);
    expect(controls.status).toBe('synced');
  });

  describe('when the count differs from the checkpoint', () => {
    beforeEach(() => {
      // a2 is gone from the server; a9 was made here and never uploaded.
      onServer('a1', 1_000);
      onThisDevice(['a1', 'a2', 'a9']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1', 'a2'] });
    });

    it('takes a record gone from the server that the log does not list for lost, and sends it again', async () => {
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 1_000 },
        { path: attemptsPath, after: null },
        { path: notesPath, after: 0 },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a2', 'a9']);
      expect(sorted(cloud.writes)).toEqual([`${attemptsPath}/a2`, `${attemptsPath}/a9`]);
      expect(cloud.server.has(`${attemptsPath}/a2`)).toBe(true);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a2', 'a9']);
      expect(savedCheckpoint().deletedAttemptIds).toEqual([]);
    });

    it('needs no full read when the log lists it: it only leaves this device', async () => {
      logged('a2');
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 1_000 },
        { path: notesPath, after: 0 },
      ]);
      expect(cloud.counts).toEqual([attemptsPath]);
      expect(localAttemptIds()).toEqual(['a1', 'a9']);
      expect(cloud.writes).toEqual([`${attemptsPath}/a9`]);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a9']);
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['a2']);
    });

    it('removes the missing records the log lists and sends the others again', async () => {
      // a3 is gone too, and no device logged it.
      onThisDevice(['a1', 'a2', 'a3', 'a9']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1', 'a2', 'a3'] });
      logged('a2');
      await load();
      expect(cloud.reads).toContainEqual({ path: attemptsPath, after: null });
      expect(localAttemptIds()).toEqual(['a1', 'a3', 'a9']);
      expect(sorted(cloud.writes)).toEqual([`${attemptsPath}/a3`, `${attemptsPath}/a9`]);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a3', 'a9']);
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['a2']);
    });

    it('removes nothing when a page of the full read fails, and loads again a minute later', async () => {
      cloud.fullReadFails = true;
      await load();
      expect(cloud.reads).toContainEqual({ path: attemptsPath, after: null });
      // The load stops there: nothing removed, nothing sent, the checkpoint as it was.
      expect(localAttemptIds()).toEqual(['a1', 'a2', 'a9']);
      expect(cloud.writes).toEqual([]);
      expect(savedCheckpoint().attemptIds).toEqual(['a1', 'a2']);
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('作答紀錄同步失敗，請檢查網路連線。');
      cloud.fullReadFails = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      await pass(500);
      expect(sorted(cloud.writes)).toEqual([`${attemptsPath}/a2`, `${attemptsPath}/a9`]);
      expect(controls.status).toBe('synced');
    });

    it('checks nothing for this load when the count fails', async () => {
      cloud.countFails = true;
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 1_000 },
        { path: notesPath, after: 0 },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a2', 'a9']);
      expect(cloud.writes).toEqual([`${attemptsPath}/a9`]);
    });

    it('checks nothing for this load when there are too many records to count', async () => {
      cloud.countUnknown = true;
      await load();
      expect(cloud.reads).not.toContainEqual({ path: attemptsPath, after: null });
      expect(localAttemptIds()).toEqual(['a1', 'a2', 'a9']);
      expect(cloud.writes).toEqual([`${attemptsPath}/a9`]);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a2', 'a9']);
    });
  });

  it('still uploads local attempts the server does not have', async () => {
    onServer('a1', 1_000);
    onThisDevice(['a1', 'a9']);
    checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
    await load();
    expect(cloud.reads).not.toContainEqual({ path: attemptsPath, after: null });
    expect(cloud.writes).toEqual([`${attemptsPath}/a9`]);
    expect(cloud.server.has(`${attemptsPath}/a9`)).toBe(true);
    // The server's answer alone adds it to the checkpoint, not a later read.
    expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a9']);
    expect(savedCheckpoint().attemptsAfter).toBe(10_000);
  });

  it('adds later writes to the checkpoint once the server accepts them', async () => {
    onServer('a1', 1_000);
    onThisDevice(['a1']);
    checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
    cloud.writeDelay = 1_000;
    await load();
    await act(async () => {
      controls.dispatch({
        type: 'save-attempt',
        attempt: savedAttempt('a5'),
        results: { 'law-114-01': true },
      });
      controls.dispatch({
        type: 'save-note',
        questionId: NOTE,
        content: '新筆記',
        updatedAt: V2,
      });
    });
    await pass(500);
    // Sent, but not yet accepted.
    expect(cloud.writes).toEqual([`${attemptsPath}/a5`, `${notesPath}/${NOTE}`]);
    expect(savedCheckpoint()).toMatchObject({ attemptIds: ['a1'], noteVersions: {} });
    expect(controls.status).toBe('syncing');
    await pass(1_000);
    expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a5']);
    expect(savedCheckpoint().noteVersions).toEqual({ [NOTE]: V2 });
    // An answer never moves where reads start: only reads do.
    expect(savedCheckpoint()).toMatchObject({
      attemptsAfter: 10_000,
      notesAfter: 10_000,
    });
    expect(controls.status).toBe('synced');
  });

  it.each([
    [
      'an attempt this browser no longer holds',
      { attemptsAfter: 9_000, attemptIds: ['a1', 'a-gone'] },
      {},
      // Confirmed on the server once and gone from it since, but no log lists it: lost, and
      // this browser has no copy to send again.
      [],
    ],
    [
      'a newer note than this browser holds',
      { attemptsAfter: 9_000, attemptIds: ['a1'], noteVersions: { [NOTE]: V2 } },
      { [NOTE]: V1 },
      [],
    ],
  ])(
    'reads in full with a checkpoint listing %s, and starts it over',
    async (_name, stale, localNotes, deletedAttemptIds) => {
      onServer('a1', 1_000);
      onServer('a2', 2_000);
      noteOnServer(NOTE, V2, 1_500);
      onThisDevice(['a1'], localNotes);
      checkpoint(stale);
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: null },
        { path: notesPath, after: null },
      ]);
      expect(cloud.counts).toEqual([]);
      expect(localAttemptIds()).toEqual(['a1', 'a2']);
      expect(controls.state?.noteUpdatedAt[NOTE]).toBe(V2);
      expect({
        ...savedCheckpoint(),
        attemptIds: sorted(savedCheckpoint().attemptIds),
      }).toEqual({
        version: 1,
        attemptsAfter: 10_000,
        notesAfter: 10_000,
        attemptIds: ['a1', 'a2'],
        otherAttemptIds: [],
        otherCheckedAt: expect.any(Number),
        deletedAttemptIds,
        noteVersions: { [NOTE]: V2 },
      });
    },
  );

  it('starts later reads no later than the first page of a full read, so a record written meanwhile is read', async () => {
    onServer('a1', 1_000);
    // Written while the whole collection was read page by page, after its first page: a
    // record written then may be missing from the pages before, and is newer than that.
    onServer('a2', 30_000);
    cloud.readTime = 20_000;
    await load();
    expect(savedCheckpoint().attemptsAfter).toBe(20_000);
    expect(await readsAfter('attempts')).toEqual([{ path: attemptsPath, after: 20_000 }]);
  });

  it('stops rereading a batch with a shared timestamp and includes a late commit in the checkpoint millisecond', async () => {
    const ids = Array.from({ length: 128 }, (_, i) => `batch-${i}`);
    ids.forEach((id) => onServer(id, 1_000));
    onThisDevice(ids);
    checkpoint({ attemptsAfter: 1_000, attemptIds: ids });
    await load();
    expect(cloud.documentsReturned).toEqual([128, 0]);
    expect(savedCheckpoint().attemptsAfter).toBe(10_000);

    // Written after the first page snapshot, but its commit rounds to the same ms.
    onServer('late', 10_000);
    cloud.clock = 20_000;
    await changed('attempts');
    expect(cloud.documentsReturned.at(-1)).toBe(1);
    expect(localAttemptIds()).toContain('late');
    await reload();
    expect(cloud.documentsReturned.slice(-2)).toEqual([0, 0]);
    expect(cloud.reads[0]).toEqual({ path: attemptsPath, after: 20_000 });
  });

  describe('when the checkpoint no longer stands', () => {
    beforeEach(() => {
      // a3 came through another page's read, then a page with older data saved over it: this
      // browser no longer covers the checkpoint. a2 is gone from the server; a9 was made here
      // and never uploaded.
      onServer('a1', 1_000);
      onServer('a3', 3_000);
      onThisDevice(['a1', 'a2', 'a9']);
      checkpoint({ attemptsAfter: 3_000, attemptIds: ['a1', 'a2', 'a3'] });
    });

    it('still removes what the log lists, and never sends it', async () => {
      logged('a2');
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: null },
        { path: notesPath, after: null },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a3', 'a9']);
      expect(cloud.writes).toEqual([`${attemptsPath}/a9`]);
      expect(cloud.server.has(`${attemptsPath}/a2`)).toBe(false);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a3', 'a9']);
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['a2']);
    });

    it('sends again what is gone from the server when no log lists it', async () => {
      await load();
      expect(localAttemptIds()).toEqual(['a1', 'a2', 'a3', 'a9']);
      expect(sorted(cloud.writes)).toEqual([`${attemptsPath}/a2`, `${attemptsPath}/a9`]);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a2', 'a3', 'a9']);
      expect(savedCheckpoint().deletedAttemptIds).toEqual([]);
    });

    it('removes nothing when the full read fails part-way', async () => {
      cloud.fullReadFails = true;
      await load();
      expect(localAttemptIds()).toEqual(['a1', 'a2', 'a9']);
      expect(cloud.writes).toEqual([]);
      // Left as it was: the load saved nothing.
      expect(savedCheckpoint()).toEqual({
        version: 1,
        attemptsAfter: 3_000,
        notesAfter: 0,
        attemptIds: ['a1', 'a2', 'a3'],
        noteVersions: {},
      });
      expect(controls.status).toBe('error');
    });

    it('takes many gone at once for lost server data: removes none and sends them again', async () => {
      const all = Array.from({ length: 24 }, (_, index) => `b${index + 10}`);
      cloud.server.clear();
      onServer('b10', 1_000);
      onServer('b11', 2_000);
      onThisDevice(all);
      // Lists one this browser no longer holds, so it no longer stands.
      checkpoint({ attemptsAfter: 2_000, attemptIds: [...all, 'b99'] });
      await load();
      expect(cloud.reads).toContainEqual({ path: attemptsPath, after: null });
      expect(localAttemptIds()).toEqual(all);
      expect(sorted(cloud.writes)).toEqual(
        all.slice(2).map((id) => `${attemptsPath}/${id}`),
      );
      expect(savedCheckpoint().deletedAttemptIds).toEqual([]);
    });
  });

  describe('telling the server why it reads in full', () => {
    it('says this browser has no checkpoint, for both collections', async () => {
      onServer('a1', 1_000);
      await load();
      expect(cloud.fullReads).toEqual([
        { path: attemptsPath, reason: 'no-checkpoint' },
        { path: notesPath, reason: 'no-checkpoint' },
      ]);
    });

    it.each([
      ['attempt-not-held', { attemptsAfter: 9_000, attemptIds: ['a1', 'a-gone'] }, {}],
      [
        'note-not-held',
        { attemptsAfter: 9_000, attemptIds: ['a1'], noteVersions: { [NOTE]: V2 } },
        { [NOTE]: V1 },
      ],
    ])(
      'says %s when its data no longer covers the checkpoint',
      async (reason, stale, notes) => {
        onServer('a1', 1_000);
        onThisDevice(['a1'], notes);
        checkpoint(stale);
        await load();
        expect(cloud.fullReads).toEqual([
          { path: attemptsPath, reason },
          { path: notesPath, reason },
        ]);
      },
    );

    it('says the count differs, for the attempts alone', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1', 'a2'] });
      await load();
      expect(cloud.reads).toContainEqual({ path: notesPath, after: 0 });
      expect(cloud.fullReads).toEqual([{ path: attemptsPath, reason: 'count-differs' }]);
    });

    it('reads nothing in full with a checkpoint this browser covers', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
      await load();
      expect(cloud.fullReads).toEqual([]);
    });

    it('says there is no checkpoint while one holds only deletions saved before a read finished', async () => {
      onServer('a1', 1_000);
      onServer('a2', 2_000);
      noteOnServer(NOTE, V1, 1_500);
      logged('a0');
      cloud.fullReadFails = true;
      await load();
      // The load saved the log's deletions, then its full read failed.
      expect(savedCheckpoint()).toMatchObject({
        attemptsAfter: 0,
        notesAfter: 0,
        attemptIds: [],
        deletedAttemptIds: ['a0'],
      });
      cloud.fullReadFails = false;
      cloud.fullReads = [];
      await reload();
      // Read in full and said so, not read since 0 without a reason.
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: null },
        { path: notesPath, after: null },
      ]);
      expect(cloud.fullReads).toEqual([
        { path: attemptsPath, reason: 'no-checkpoint' },
        { path: notesPath, reason: 'no-checkpoint' },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a2']);
      expect(controls.state?.noteUpdatedAt[NOTE]).toBe(V1);
      // The deletions stay, and the next load reads from where this one ended.
      expect(savedCheckpoint()).toMatchObject({
        attemptsAfter: cloud.clock,
        notesAfter: cloud.clock,
        deletedAttemptIds: ['a0'],
      });
    });
  });

  it('starts a checkpoint at a first full read, so the next load reads only what is new', async () => {
    onServer('a1', 1_000);
    noteOnServer(NOTE, V1, 1_500);
    await load();
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: null },
      { path: notesPath, after: null },
    ]);
    expect(savedCheckpoint()).toEqual({
      version: 1,
      attemptsAfter: 10_000,
      notesAfter: 10_000,
      attemptIds: ['a1'],
      otherAttemptIds: [],
      // The full read has read every record this app cannot read: none.
      otherCheckedAt: expect.any(Number),
      deletedAttemptIds: [],
      noteVersions: { [NOTE]: V1 },
    });
    onServer('a2', 20_000);
    await reload();
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: 10_000 },
      { path: notesPath, after: 10_000 },
    ]);
    expect(cloud.counts).toEqual([attemptsPath]);
    expect(localAttemptIds()).toEqual(['a1', 'a2']);
    expect(cloud.writes).toEqual([]);
  });

  describe('deleting an attempt', () => {
    beforeEach(() => {
      onServer('a1', 1_000);
      onServer('a2', 2_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1', 'a2'] });
    });
    const remove = (...attemptIds: string[]) =>
      act(async () =>
        attemptIds.forEach((attemptId) =>
          controls.dispatch({ type: 'delete-attempt', attemptId }),
        ),
      );

    it('deletes it and logs it in one request, then drops it from the checkpoint', async () => {
      cloud.deleteDelay = 1_000;
      await load();
      await remove('a1');
      await pass(500);
      // On its way: the server has neither change yet.
      expect(cloud.deleteCalls).toBe(1);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(true);
      expect(serverLog()).toBeUndefined();
      expect(savedCheckpoint().attemptIds).toEqual(['a1', 'a2']);
      await pass(1_000);
      expect(cloud.deleted).toEqual([`${attemptsPath}/a1`]);
      expect(serverLog()).toEqual(['a1']);
      expect(cloud.server.get(logPath)?.syncedAt).toBe(cloud.clock + 0.5);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a2'],
        deletedAttemptIds: ['a1'],
      });
      expect(controls.state?.deletedAttemptIds).toEqual([]);
      expect(controls.status).toBe('synced');
    });

    it('sends every pending deletion in one request, oldest first', async () => {
      logged('a0');
      await load();
      await remove('a1', 'a2');
      await pass(500);
      expect(cloud.deleteCalls).toBe(1);
      expect(serverLog()).toEqual(['a0', 'a1', 'a2']);
      expect(sorted(cloud.deleted)).toEqual([`${attemptsPath}/a1`, `${attemptsPath}/a2`]);
      expect(controls.state?.deletedAttemptIds).toEqual([]);
    });

    it('keeps it pending when the request fails offline, and sends it again once online', async () => {
      await load();
      cloud.deleteError = offline();
      await remove('a1');
      await pass(500);
      expect(cloud.deleteCalls).toBe(1);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(true);
      expect(controls.state?.deletedAttemptIds).toEqual(['a1']);
      expect(localAttemptIds()).toEqual(['a2']);
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('紀錄已從本機移除，恢復連線後會自動刪除雲端紀錄。');
      // A timer tries again too, in case the browser never says it was offline: after
      // 1 min, then 2 min more, each wait twice the last.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      expect(cloud.deleteCalls).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      expect(cloud.deleteCalls).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      expect(cloud.deleteCalls).toBe(3);
      cloud.deleteError = null;
      await act(async () => window.dispatchEvent(new Event('online')));
      await pass(500);
      expect(cloud.deleteCalls).toBe(4);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(false);
      expect(serverLog()).toEqual(['a1']);
      expect(controls.state?.deletedAttemptIds).toEqual([]);
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['a1']);
    });

    it('sends a deletion that failed offline again when the tab comes back', async () => {
      await load();
      cloud.deleteError = offline();
      await remove('a1');
      await pass(500);
      cloud.deleteError = null;
      // Not right after the failure: a phone switching apps would send it at every switch.
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(cloud.deleteCalls).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(cloud.deleteCalls).toBe(2);
      expect(serverLog()).toEqual(['a1']);
      // Nothing waits any more: the tab coming back again sends nothing.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(cloud.deleteCalls).toBe(2);
    });

    it('tries again once at most while the tab comes and goes quickly after a failure', async () => {
      await load();
      cloud.deleteError = new CloudApiError({
        code: 'unavailable',
        message: 'Busy',
        status: 503,
      });
      await remove('a1');
      await pass(200);
      expect(cloud.deleteCalls).toBe(1);
      const tabBack = async () => {
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
        await pass(200);
      };
      // Five returns within a second send nothing more.
      for (let index = 0; index < 5; index += 1) await tabBack();
      expect(cloud.deleteCalls).toBe(1);
      // Half a minute after the failure the next return tries once, and that failure waits
      // its own half minute.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await tabBack();
      await tabBack();
      await tabBack();
      expect(cloud.deleteCalls).toBe(2);
      expect(controls.state?.deletedAttemptIds).toEqual(['a1']);
    });

    it('sends a deletion that failed offline again at the next load', async () => {
      await load();
      cloud.deleteError = offline();
      await remove('a1');
      await pass(500);
      expect(controls.state?.deletedAttemptIds).toEqual(['a1']);
      cloud.deleteError = null;
      await reload();
      await pass(500);
      expect(cloud.deleteCalls).toBe(2);
      expect(serverLog()).toEqual(['a1']);
      expect(controls.state?.deletedAttemptIds).toEqual([]);
      expect(localAttemptIds()).toEqual(['a2']);
    });

    it('does not send a deletion the server refused for good again this session', async () => {
      await load();
      cloud.deleteError = new CloudApiError({
        code: 'invalid-argument',
        message: 'Refused',
        status: 400,
      });
      await remove('a1');
      await pass(500);
      expect(controls.error).toBe(
        '紀錄已從本機移除，恢復連線後請重新登入以刪除雲端紀錄。',
      );
      cloud.deleteError = null;
      await act(async () => window.dispatchEvent(new Event('online')));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOUR);
      });
      expect(cloud.deleteCalls).toBe(1);
      expect(controls.state?.deletedAttemptIds).toEqual(['a1']);
    });

    it('waits without an error while the day’s budget is spent, then sends it by itself', async () => {
      await load();
      const retryAt = Date.now() + 10 * MINUTE;
      cloud.deleteError = budgetSpent(retryAt);
      await remove('a1');
      await pass(500);
      expect(controls.status).toBe('paused');
      expect(controls.pausedUntil).toBe(retryAt);
      expect(controls.error).toBe('');
      expect(controls.state?.deletedAttemptIds).toEqual(['a1']);
      cloud.deleteError = null;
      // Neither the connection nor a read that goes through ends a pause of writes.
      await act(async () => window.dispatchEvent(new Event('online')));
      await act(async () => {
        marker.subscribers.forEach((handlers) => handlers.onSuccess?.());
      });
      await pass(500);
      expect(cloud.deleteCalls).toBe(1);
      expect(controls.status).toBe('paused');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
      });
      await pass(500);
      expect(cloud.deleteCalls).toBe(2);
      expect(serverLog()).toEqual(['a1']);
      expect(controls.status).toBe('synced');
      expect(controls.pausedUntil).toBeNull();
    });

    it('tries a held deletion again every half hour when the reset is hours away', async () => {
      await load();
      const retryAt = Date.now() + 5 * HOUR;
      cloud.deleteError = budgetSpent(retryAt);
      await remove('a1');
      await pass(500);
      expect(controls.status).toBe('paused');
      expect(controls.pausedUntil).toBe(retryAt);
      // Still spent at the first recheck: paused again, until the same time.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31 * MINUTE);
      });
      await pass(500);
      expect(cloud.deleteCalls).toBe(2);
      expect(controls.status).toBe('paused');
      expect(controls.pausedUntil).toBe(retryAt);
      // The owner lifted the pause meanwhile: the next recheck goes through.
      cloud.deleteError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31 * MINUTE);
      });
      await pass(500);
      expect(cloud.deleteCalls).toBe(3);
      expect(serverLog()).toEqual(['a1']);
      expect(controls.status).toBe('synced');
      expect(controls.pausedUntil).toBeNull();
      expect(Date.now()).toBeLessThan(retryAt);
    });

    describe('past one request’s worth', () => {
      // Synced attempts, deleted in this order: one more than a request carries.
      const ids = Array.from({ length: 101 }, (_, index) => `b${index}`);
      const storedDeletions = () =>
        (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as AppState)
          .deletedAttemptIds;
      beforeEach(() => {
        ids.forEach((id) => onServer(id, 1_500));
        onThisDevice(['a1', 'a2', ...ids]);
        checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1', 'a2', ...ids] });
      });

      it('keeps every deletion made offline and sends them all after a reload, oldest first', async () => {
        await load();
        cloud.deleteError = offline();
        await remove(...ids);
        await pass(500);
        expect(cloud.deleteRequests).toEqual([ids.slice(0, 100)]);
        expect(localAttemptIds()).toEqual(['a1', 'a2']);
        expect(storedDeletions()).toHaveLength(101);
        cloud.deleteError = null;
        await reload();
        // The oldest 100, then the last one once those are confirmed.
        expect(cloud.deleteRequests.slice(1)).toEqual([
          ids.slice(0, 100),
          ids.slice(100),
        ]);
        expect(serverLog()).toEqual(ids);
        expect(ids.filter((id) => cloud.server.has(`${attemptsPath}/${id}`))).toEqual([]);
        expect(controls.state?.deletedAttemptIds).toEqual([]);
        expect(controls.status).toBe('synced');
        // Another device that still holds them drops them at its next load.
        cleanup();
        localStorage.clear();
        onThisDevice(['a1', 'a2', ...ids]);
        checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1', 'a2', ...ids] });
        await load();
        expect(localAttemptIds()).toEqual(['a1', 'a2']);
        expect(cloud.writes).toEqual([]);
        expect(cloud.deleteRequests).toHaveLength(3);
      });

      it('keeps the deletions a failed second request leaves, and sends them at the next try', async () => {
        cloud.deleteDelay = 1_000;
        await load();
        await remove(...ids);
        // The connection drops while the first request is on its way.
        cloud.deleteError = offline();
        await pass(1_500);
        expect(cloud.deleteRequests).toEqual([ids.slice(0, 100), ids.slice(100)]);
        expect(serverLog()).toEqual(ids.slice(0, 100));
        expect(cloud.server.has(`${attemptsPath}/${ids[100]}`)).toBe(true);
        expect(controls.state?.deletedAttemptIds).toEqual(ids.slice(100));
        expect(storedDeletions()).toEqual(ids.slice(100));
        expect(controls.status).toBe('error');
        cloud.deleteError = null;
        await act(async () => window.dispatchEvent(new Event('online')));
        await pass(1_500);
        expect(cloud.deleteRequests.slice(2)).toEqual([ids.slice(100)]);
        expect(serverLog()).toEqual(ids);
        expect(controls.state?.deletedAttemptIds).toEqual([]);
        expect(controls.status).toBe('synced');
      });
    });
  });

  describe('with a deletion log on the server', () => {
    it('drops at load the attempts it lists, and never sends them', async () => {
      onServer('a2', 2_000);
      // a3 is a copy a stale tab saved back here before it was ever uploaded.
      onThisDevice(['a1', 'a2', 'a3']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1', 'a2'] });
      logged('a3', 'a1');
      await load();
      // The count leaves out what the log lists: no full read.
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 2_000 },
        { path: notesPath, after: 0 },
      ]);
      expect(localAttemptIds()).toEqual(['a2']);
      expect(cloud.writes).toEqual([]);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a2'],
        deletedAttemptIds: ['a3', 'a1'],
      });
    });

    it('drops them at a first load in this browser too', async () => {
      onServer('a2', 2_000);
      onThisDevice(['a1', 'a2']);
      logged('a1');
      await load();
      expect(cloud.reads).toContainEqual({ path: attemptsPath, after: null });
      expect(localAttemptIds()).toEqual(['a2']);
      expect(cloud.writes).toEqual([]);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a2'],
        deletedAttemptIds: ['a1'],
      });
    });

    it('does not merge a listed record the server holds again, and deletes it again', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1'] });
      logged('a5');
      // A device that missed the deletion sent it back; a6 is new from another device, so
      // later reads start after a5 and only the load sees it.
      onServer('a5', 3_000);
      onServer('a6', 4_000);
      await load();
      // The since-read found it, so the count expects it: no full read.
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 2_000 },
        { path: notesPath, after: 0 },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a6']);
      expect(cloud.deleteCalls).toBe(1);
      expect(cloud.deleted).toEqual([`${attemptsPath}/a5`]);
      expect(serverLog()).toEqual(['a5']);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a6']);
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['a5']);
      expect(await readsAfter('attempts')).toEqual([
        { path: attemptsPath, after: 11_000 },
      ]);
      await reload();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 12_000 },
        { path: notesPath, after: 11_000 },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a6']);
      expect(cloud.deleteCalls).toBe(1);
    });

    it('logs a copy sent back of a deletion only this browser knows, while deleting it again', async () => {
      onServer('a1', 1_000);
      onServer('a5', 3_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1'], deletedAttemptIds: ['a5'] });
      await load();
      expect(localAttemptIds()).toEqual(['a1']);
      expect(cloud.deleteCalls).toBe(1);
      expect(cloud.deleted).toEqual([`${attemptsPath}/a5`]);
      expect(serverLog()).toEqual(['a5']);
      expect(cloud.writes).toEqual([]);
      expect(savedCheckpoint().attemptIds).toEqual(['a1']);
    });

    it('does not merge a deleted record a later read finds again', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
      logged('a7');
      await load();
      await elsewhere(`${attemptsPath}/a7`, {
        ...savedAttempt('a7'),
        syncedAt: 20_000.5,
      });
      expect(localAttemptIds()).toEqual(['a1']);
      expect(savedCheckpoint().attemptIds).toEqual(['a1']);
      await pass(500);
      expect(cloud.deleted).toEqual([`${attemptsPath}/a7`]);
      expect(cloud.server.has(`${attemptsPath}/a7`)).toBe(false);
    });

    it('drops from an open page an older attempt deleted on another device', async () => {
      onServer('a1', 1_000);
      onServer('a2', 2_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1', 'a2'] });
      await load();
      // a1 is older than where reads of what is new start: only the log tells.
      await deletedElsewhere('a1');
      expect(cloud.docReads).toEqual([logPath, difficultPath, logPath]);
      expect(localAttemptIds()).toEqual(['a2']);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a2'],
        deletedAttemptIds: ['a1'],
      });
      await pass(500);
      expect(cloud.writes).toEqual([]);
      expect(cloud.deleteCalls).toBe(0);
    });

    it('deletes again a copy this page wrote just as another device deleted the record', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
      await load();
      expect(cloud.server.has(`${attemptsPath}/a2`)).toBe(true);
      // Another device deleted a2 and logged it between this page's upload reading the log
      // and its write landing: the server holds the copy again. The deletion moved both
      // markers, and the copy the attempts marker once more.
      cloud.server.set(logPath, {
        attemptIds: ['a2'],
        syncedAt: (cloud.clock += 1_000) + 0.5,
      });
      await changed('deletions', 'attempts');
      await pass(500);
      expect(localAttemptIds()).toEqual(['a1']);
      expect(cloud.deleted).toEqual([`${attemptsPath}/a2`]);
      expect(cloud.server.has(`${attemptsPath}/a2`)).toBe(false);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a1'],
        deletedAttemptIds: ['a2'],
      });
    });

    it('sends nothing when another device deletes an attempt this page wrote', async () => {
      onThisDevice([]);
      await load();
      await act(async () =>
        controls.dispatch({
          type: 'save-attempt',
          attempt: savedAttempt('x2'),
          results: { 'law-114-01': true },
        }),
      );
      await pass(500);
      expect(cloud.server.has(`${attemptsPath}/x2`)).toBe(true);
      // Its deletion took the server's copy with it: nothing is left to delete again.
      await deletedElsewhere('x2');
      await pass(500);
      expect(localAttemptIds()).toEqual([]);
      expect(cloud.deleteCalls).toBe(0);
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['x2']);
    });

    it('waits with a copy to delete again while the write budget is spent', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
      logged('a7');
      await load();
      const retryAt = Date.now() + 10 * MINUTE;
      cloud.deleteError = budgetSpent(retryAt);
      // A device that missed the deletion sends a7 back; deleting it again finds the budget
      // spent, which pauses every write.
      await elsewhere(`${attemptsPath}/a7`, {
        ...savedAttempt('a7'),
        syncedAt: 20_000.5,
      });
      await pass(500);
      expect(cloud.deleteCalls).toBe(1);
      expect(controls.status).toBe('paused');
      expect(controls.pausedUntil).toBe(retryAt);
      // Reads go on meanwhile, and find the copy again, but nothing is sent.
      cloud.deleteError = null;
      await elsewhere(`${attemptsPath}/a9`, {
        ...savedAttempt('a9'),
        syncedAt: 21_000.5,
      });
      await pass(500);
      expect(cloud.deleteCalls).toBe(1);
      expect(localAttemptIds()).toEqual(['a1', 'a9']);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
      });
      // The first read after the pause, of whatever, deletes it.
      await changed('notes');
      await pass(500);
      expect(cloud.deleteCalls).toBe(2);
      expect(cloud.deleted).toEqual([`${attemptsPath}/a7`]);
      expect(cloud.server.has(`${attemptsPath}/a7`)).toBe(false);
      expect(controls.status).toBe('synced');
    });
  });

  describe('when the deletion log cannot be read', () => {
    beforeEach(() => {
      cloud.logError = offline();
    });

    it('loads as before, without an error, and reads the log again only when it changes', async () => {
      onServer('a1', 1_000);
      onServer('a3', 3_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 1_000 },
        { path: notesPath, after: 0 },
      ]);
      expect(localAttemptIds()).toEqual(['a1', 'a3']);
      expect(controls.status).toBe('synced');
      expect(cloud.docReads).toEqual([logPath, difficultPath]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(24 * HOUR);
      });
      expect(cloud.docReads).toEqual([logPath, difficultPath]);
      expect(controls.status).toBe('synced');
    });

    it('still removes the deletions this browser saw', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'], deletedAttemptIds: ['a2'] });
      await load();
      expect(localAttemptIds()).toEqual(['a1']);
      expect(cloud.writes).toEqual([]);
    });

    it('drops a record it takes for lost when the upload answers that the log lists it', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1', 'a2'] });
      // Another device deleted a2 and logged it; this load cannot read the log.
      logged('a2');
      await load();
      // Without the log, a2 gone from the server looks lost: it is sent, and refused.
      expect(cloud.reads).toContainEqual({ path: attemptsPath, after: null });
      expect(cloud.writes).toEqual([`${attemptsPath}/a2`]);
      expect(cloud.server.has(`${attemptsPath}/a2`)).toBe(false);
      expect(localAttemptIds()).toEqual(['a1']);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a1'],
        deletedAttemptIds: ['a2'],
      });
      expect(cloud.deleteCalls).toBe(0);
      expect(controls.status).toBe('synced');
      await reload();
      expect(cloud.writes).toEqual([`${attemptsPath}/a2`]);
    });
  });

  describe('when a read the marker asked for fails', () => {
    const rateLimited = () =>
      new CloudApiError({
        code: 'resource-exhausted',
        message: 'Too many requests',
        status: 429,
        reason: 'rate-limited',
      });

    it('reads it again later, less often each time, and says so only after three failures', async () => {
      await load();
      cloud.logError = rateLimited();
      await changed('deletions');
      expect(cloud.docReads).toEqual([logPath, difficultPath, logPath]);
      expect(controls.status).toBe('synced');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
      });
      expect(cloud.docReads.filter((path) => path === logPath)).toHaveLength(3);
      expect(controls.status).toBe('synced');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
      });
      expect(cloud.docReads.filter((path) => path === logPath)).toHaveLength(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
      });
      expect(cloud.docReads.filter((path) => path === logPath)).toHaveLength(4);
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('無法讀取雲端作答紀錄，請稍後再試。');
      // The next read that works takes the error back.
      cloud.logError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20 * MINUTE);
      });
      await pass(100);
      expect(cloud.docReads.filter((path) => path === logPath)).toHaveLength(5);
      expect(controls.status).toBe('synced');
    });

    it('says so at once for a failure no retry fixes, and tries again only when the tab comes back', async () => {
      await load();
      cloud.readError = (path) =>
        path === notesPath
          ? new CloudApiError({ code: 'permission-denied', message: 'No', status: 403 })
          : null;
      await changed('notes');
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('無法讀取雲端筆記，請稍後再試。');
      const reads = cloud.reads.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOUR);
      });
      expect(cloud.reads).toHaveLength(reads);
      cloud.readError = null;
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(100);
      expect(cloud.reads).toHaveLength(reads + 1);
      expect(controls.status).toBe('synced');
    });

    it('says the marker poll failed only after three failures in a row', async () => {
      await load();
      const fail = () =>
        act(async () => {
          marker.subscribers.forEach((handlers) => handlers.onError?.(offline()));
        });
      await fail();
      await fail();
      // A poll that went through in between: the count starts over.
      await act(async () => {
        marker.subscribers.forEach((handlers) => handlers.onSuccess?.());
      });
      await fail();
      await fail();
      expect(controls.status).toBe('synced');
      await fail();
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('作答紀錄同步失敗，請檢查網路連線。');
      await act(async () => {
        marker.subscribers.forEach((handlers) => handlers.onSuccess?.());
      });
      expect(controls.status).toBe('synced');
    });

    it('pauses reads while the marker says the budget is spent, until a read goes through', async () => {
      await load();
      const retryAt = Date.now() + 30 * MINUTE;
      await act(async () => {
        marker.subscribers.forEach((handlers) =>
          handlers.onError?.(budgetSpent(retryAt)),
        );
      });
      expect(controls.status).toBe('paused');
      expect(controls.pausedUntil).toBe(retryAt);
      await act(async () => {
        marker.subscribers.forEach((handlers) => handlers.onSuccess?.());
      });
      expect(controls.status).toBe('synced');
      expect(controls.pausedUntil).toBeNull();
    });
  });

  it('keeps the checkpoint up to date from the reads the marker asks for', async () => {
    onServer('a1', 1_000);
    onThisDevice(['a1']);
    checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
    await load();
    await elsewhere(`${attemptsPath}/a4`, { ...savedAttempt('a4'), syncedAt: 20_000.5 });
    expect(localAttemptIds()).toEqual(['a1', 'a4']);
    expect(savedCheckpoint()).toMatchObject({ attemptsAfter: 20_000 });
    expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'a4']);
    await deletedElsewhere('a4');
    expect(localAttemptIds()).toEqual(['a1']);
    expect(savedCheckpoint()).toMatchObject({
      attemptIds: ['a1'],
      deletedAttemptIds: ['a4'],
    });
    await elsewhere(`${notesPath}/${OTHER_NOTE}`, {
      questionId: OTHER_NOTE,
      content: '另一台的筆記',
      updatedAt: V2,
      syncedAt: 21_000.5,
    });
    expect(controls.state?.noteUpdatedAt[OTHER_NOTE]).toBe(V2);
    expect(savedCheckpoint()).toMatchObject({
      notesAfter: 21_000,
      noteVersions: { [OTHER_NOTE]: V2 },
    });
    // Each read starts where the last ended.
    expect(await readsAfter('attempts', 'notes')).toEqual([
      { path: attemptsPath, after: 20_000 },
      { path: notesPath, after: 21_000 },
    ]);
  });

  it('offers a newer note again after the server went back to an older one', async () => {
    // V2 was confirmed earlier; then another device's late write took the server back to V1.
    noteOnServer(NOTE, V1, 2_000);
    noteOnServer(OTHER_NOTE, V1, 3_000);
    onThisDevice([], { [NOTE]: V2, [OTHER_NOTE]: V1 });
    checkpoint({ notesAfter: 1_000, noteVersions: { [NOTE]: V2, [OTHER_NOTE]: V1 } });
    // The page closes before the server answers the resend.
    cloud.writeDelay = null;
    await load();
    expect(writesTo(`${notesPath}/${NOTE}`)).toBe(1);
    expect(savedCheckpoint()).toMatchObject({
      notesAfter: 10_000,
      noteVersions: { [NOTE]: V1, [OTHER_NOTE]: V1 },
    });
    // The next load no longer reads that note, but still knows the server has the older one.
    cloud.writeDelay = 100;
    await reload();
    expect(cloud.reads).toContainEqual({ path: notesPath, after: 10_000 });
    expect(writesTo(`${notesPath}/${NOTE}`)).toBe(2);
    expect(cloud.server.get(`${notesPath}/${NOTE}`)).toMatchObject({ updatedAt: V2 });
    expect(savedCheckpoint().noteVersions[NOTE]).toBe(V2);
  });

  it('adopts a newer note the server kept instead of the version this device sent', async () => {
    onThisDevice([]);
    await load();
    // Another device saved a later version while this one was offline.
    noteOnServer(NOTE, V2, 30_000);
    await act(async () =>
      controls.dispatch({
        type: 'save-note',
        questionId: NOTE,
        content: '舊的一版',
        updatedAt: V1,
      }),
    );
    await pass(500);
    expect(writesTo(`${notesPath}/${NOTE}`)).toBe(1);
    expect(controls.state?.noteUpdatedAt[NOTE]).toBe(V2);
    expect(controls.state?.notes[NOTE]).toBe(`筆記 ${V2}`);
    expect(savedCheckpoint().noteVersions).toEqual({ [NOTE]: V2 });
    // The kept version is this device's now: nothing to send again.
    await pass(2_000);
    expect(writesTo(`${notesPath}/${NOTE}`)).toBe(1);
  });

  it('sends nothing for a note saved again unchanged, and still sends an edit waiting to go', async () => {
    const path = `${notesPath}/${NOTE}`;
    const picture = {
      id: 'note-image',
      name: 'note.png',
      type: 'image/png',
      dataUrl: 'data:image/png;base64,dGVzdA==',
    };
    noteOnServer(NOTE, V1, 9_000);
    onThisDevice([], { [NOTE]: V1 });
    checkpoint({ notesAfter: 10_000, noteVersions: { [NOTE]: V1 } });
    await load();
    // Another device saved a later version, which this page has not read yet.
    noteOnServer(NOTE, V2, 30_000);
    // The same text again, with an image added: nothing goes up to replace it.
    await act(async () =>
      controls.dispatch({
        type: 'save-note',
        questionId: NOTE,
        content: `筆記 ${V1} `,
        images: [picture],
      }),
    );
    await pass(500);
    expect(writesTo(path)).toBe(0);
    await changed('notes');
    expect(controls.state?.notes[NOTE]).toBe(`筆記 ${V2}`);
    expect(controls.state?.noteImages[NOTE]).toEqual([picture]);
    // An edit that failed on its way keeps its version when saved again unchanged.
    cloud.pushError = offline();
    await act(async () =>
      controls.dispatch({ type: 'save-note', questionId: NOTE, content: '新筆記' }),
    );
    await pass(500);
    expect(writesTo(path)).toBe(1);
    const edit = controls.state?.noteUpdatedAt[NOTE];
    cloud.pushError = null;
    await act(async () =>
      controls.dispatch({ type: 'save-note', questionId: NOTE, content: '新筆記' }),
    );
    await act(async () => window.dispatchEvent(new Event('online')));
    await pass(500);
    expect(controls.state?.noteUpdatedAt[NOTE]).toBe(edit);
    expect(writesTo(path)).toBe(2);
    expect(cloud.server.get(path)).toMatchObject({ content: '新筆記', updatedAt: edit });
  });

  it('counts server records this app cannot read, so they cost no full read', async () => {
    onServer('a1', 1_000);
    // Saved by another version of the app, with a subject this one does not know.
    cloud.server.set(`${attemptsPath}/x1`, {
      ...savedAttempt('x1'),
      subject: 'future',
      syncedAt: 1_500.5,
    });
    await load();
    expect(localAttemptIds()).toEqual(['a1']);
    expect(savedCheckpoint()).toMatchObject({
      attemptIds: ['a1'],
      otherAttemptIds: ['x1'],
    });
    await reload();
    expect(cloud.reads).toEqual([
      { path: attemptsPath, after: 10_000 },
      { path: notesPath, after: 10_000 },
    ]);
    expect(cloud.counts).toEqual([attemptsPath]);
    expect(localAttemptIds()).toEqual(['a1']);
    expect(cloud.writes).toEqual([]);
  });

  describe('with server records listed as unreadable', () => {
    const idReads = () => cloud.reads.filter((read) => read.ids);
    const unreadable = (id: string, syncedAt: number) =>
      cloud.server.set(`${attemptsPath}/${id}`, {
        ...savedAttempt(id),
        subject: 'future',
        syncedAt: syncedAt + 0.5,
      });

    it('reads them again by id when unchecked, and takes the ones this version reads', async () => {
      onServer('a1', 1_000);
      // A page open since before the version that wrote x1 could not read it, and listed it.
      onServer('x1', 1_500);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1'], otherAttemptIds: ['x1'] });
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 2_000 },
        { path: attemptsPath, after: null, ids: ['x1'] },
        { path: notesPath, after: 0 },
      ]);
      expect(cloud.counts).toEqual([attemptsPath]);
      expect(localAttemptIds()).toEqual(['a1', 'x1']);
      expect(cloud.writes).toEqual([]);
      expect(savedCheckpoint().otherAttemptIds).toEqual([]);
      expect(sorted(savedCheckpoint().attemptIds)).toEqual(['a1', 'x1']);
    });

    it('reads the ones still unreadable again only once a day, or when a page lists a new one', async () => {
      onServer('a1', 1_000);
      unreadable('x1', 1_500);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1'], otherAttemptIds: ['x1'] });
      await load();
      expect(idReads()).toEqual([{ path: attemptsPath, after: null, ids: ['x1'] }]);
      expect(localAttemptIds()).toEqual(['a1']);
      expect(savedCheckpoint().otherAttemptIds).toEqual(['x1']);
      expect(savedCheckpoint().otherCheckedAt).toBeGreaterThan(0);
      await reload();
      expect(idReads()).toEqual([]);
      vi.setSystemTime(Date.now() + OTHER_ATTEMPTS_RECHECK_MS);
      await reload();
      expect(idReads()).toEqual([{ path: attemptsPath, after: null, ids: ['x1'] }]);
      // This page's read lists one it cannot read: the next load reads them at once.
      await elsewhere(`${attemptsPath}/x2`, {
        ...savedAttempt('x2'),
        subject: 'future',
        syncedAt: 20_000.5,
      });
      expect(savedCheckpoint()).toMatchObject({
        otherAttemptIds: ['x1', 'x2'],
        otherCheckedAt: 0,
      });
      await reload();
      // x2 is in the since-read already.
      expect(idReads()).toEqual([{ path: attemptsPath, after: null, ids: ['x1'] }]);
      expect(cloud.writes).toEqual([]);
    });

    it('reads them 30 to a request, and no more than that', async () => {
      const others = Array.from({ length: 31 }, (_, index) => `x${index + 10}`);
      onServer('a1', 1_000);
      others.forEach((id, index) => unreadable(id, 1_100 + index));
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1'], otherAttemptIds: others });
      await load();
      expect(cloud.reads).toEqual([
        { path: attemptsPath, after: 2_000 },
        { path: attemptsPath, after: null, ids: others.slice(0, 30) },
        { path: attemptsPath, after: null, ids: others.slice(30) },
        { path: notesPath, after: 0 },
      ]);
      expect(sorted(savedCheckpoint().otherAttemptIds)).toEqual(sorted(others));
    });

    it('keeps the list unchecked when one of those reads fails', async () => {
      onServer('a1', 1_000);
      unreadable('x1', 1_500);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1'], otherAttemptIds: ['x1'] });
      cloud.readError = (_path, request) => (request.mode === 'ids' ? offline() : null);
      await load();
      expect(cloud.reads).toContainEqual({
        path: attemptsPath,
        after: null,
        ids: ['x1'],
      });
      expect(savedCheckpoint()).toMatchObject({
        otherAttemptIds: ['x1'],
        otherCheckedAt: 0,
      });
      expect(controls.status).toBe('synced');
    });
  });

  describe('when confirmed attempts are missing from the server and no log lists them', () => {
    const ids = (count: number) =>
      Array.from(
        { length: count },
        (_, index) => `a${String(index + 1).padStart(2, '0')}`,
      );

    // However many are missing, and whatever share of the whole.
    it.each([
      [1, 3],
      [21, 84],
      [22, 24],
    ])(
      'takes %i of %i for lost server data: removes none here and sends them again',
      async (missing, total) => {
        const all = ids(total);
        all.slice(missing).forEach((id, index) => onServer(id, 1_000 + index));
        onThisDevice(all);
        checkpoint({ attemptsAfter: 1_000, attemptIds: all });
        await load();
        expect(cloud.reads).toContainEqual({ path: attemptsPath, after: null });
        expect(localAttemptIds()).toEqual(all);
        expect(sorted(cloud.writes)).toEqual(
          all.slice(0, missing).map((id) => `${attemptsPath}/${id}`),
        );
        expect(sorted(savedCheckpoint().attemptIds)).toEqual(all);
        expect(savedCheckpoint().deletedAttemptIds).toEqual([]);
      },
    );

    it('still removes the ones the log lists among them', async () => {
      const all = ids(24);
      onServer('a01', 1_000);
      onServer('a02', 2_000);
      onThisDevice(all);
      checkpoint({ attemptsAfter: 2_000, attemptIds: all });
      logged('a03', 'a04');
      await load();
      expect(localAttemptIds()).toEqual(all.filter((id) => id !== 'a03' && id !== 'a04'));
      expect(sorted(cloud.writes)).toEqual(
        all.slice(4).map((id) => `${attemptsPath}/${id}`),
      );
      expect(savedCheckpoint().deletedAttemptIds).toEqual(['a03', 'a04']);
    });
  });

  describe('when an upload fails', () => {
    const save = (id: string) =>
      act(async () =>
        controls.dispatch({
          type: 'save-attempt',
          attempt: savedAttempt(id),
          results: { 'law-114-01': true },
        }),
      );

    beforeEach(() => {
      onThisDevice([]);
    });

    it('sends it again a minute later, then two, without asking for a new sign-in', async () => {
      await load();
      cloud.pushError = offline();
      await save('a1');
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(1);
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('最新作答仍保存在本機，恢復連線後會自動同步。');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      expect(writesTo(`${attemptsPath}/a1`)).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      expect(writesTo(`${attemptsPath}/a1`)).toBe(2);
      cloud.pushError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(3);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(true);
      expect(controls.status).toBe('synced');
      expect(savedCheckpoint().attemptIds).toEqual(['a1']);
    });

    it('sends it again at once when the connection comes back, and when the tab does half a minute after the failure', async () => {
      await load();
      cloud.pushError = offline();
      await save('a1');
      await pass(500);
      await act(async () => window.dispatchEvent(new Event('online')));
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(2);
      cloud.pushError = null;
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(3);
      expect(controls.status).toBe('synced');
    });

    it('sends nothing before the time a throttle names, online or back on the tab', async () => {
      await load();
      const retryAt = Date.now() + 2 * MINUTE;
      cloud.pushError = new CloudApiError({
        code: 'resource-exhausted',
        message: 'Too many requests',
        status: 429,
        reason: 'rate-limited',
        retryAt,
      });
      await save('a1');
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(1);
      cloud.pushError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      await act(async () => window.dispatchEvent(new Event('online')));
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(1);
      // The time comes: it goes by itself.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(2);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(true);
      expect(controls.status).toBe('synced');
    });

    it('takes a 404 no route gave on purpose for a deployment without it, and tries again', async () => {
      await load();
      cloud.pushError = new CloudApiError({
        code: 'not-found',
        message: 'No such cloud route',
        status: 404,
        reason: 'no-route',
      });
      await save('a1');
      await pass(500);
      cloud.pushError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MINUTE);
      });
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(2);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(true);
    });

    it('keeps the others when the server refuses one record, and says so', async () => {
      await load();
      cloud.refuse.add('a1');
      await act(async () => {
        for (const id of ['a1', 'a2']) {
          controls.dispatch({
            type: 'save-attempt',
            attempt: savedAttempt(id),
            results: { 'law-114-01': true },
          });
        }
      });
      await pass(500);
      expect(cloud.server.has(`${attemptsPath}/a2`)).toBe(true);
      expect(savedCheckpoint().attemptIds).toEqual(['a2']);
      expect(controls.status).toBe('error');
      expect(controls.error).toBe('部分作答紀錄暫時無法同步到雲端，已保存在本機。');
      await act(async () => window.dispatchEvent(new Event('online')));
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(1);
      expect(localAttemptIds()).toEqual(['a1', 'a2']);
    });

    it('sends nothing more after a refusal no retry fixes', async () => {
      await load();
      cloud.pushError = new CloudApiError({
        code: 'permission-denied',
        message: 'No',
        status: 403,
      });
      await save('a1');
      await pass(500);
      expect(controls.error).toBe('最新作答仍保存在本機，恢復連線後請重新登入同步。');
      cloud.pushError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOUR);
      });
      await act(async () => window.dispatchEvent(new Event('online')));
      await pass(500);
      expect(writesTo(`${attemptsPath}/a1`)).toBe(1);
    });

    it('waits while the budget is spent and goes on by itself when it comes back', async () => {
      await load();
      const retryAt = Date.now() + 10 * MINUTE;
      cloud.pushError = budgetSpent(retryAt);
      await save('a1');
      await pass(500);
      expect(controls.status).toBe('paused');
      expect(controls.pausedUntil).toBe(retryAt);
      // Nothing more is sent meanwhile, a new record included.
      await save('a2');
      await act(async () => window.dispatchEvent(new Event('online')));
      await pass(500);
      expect(cloud.writes).toEqual([`${attemptsPath}/a1`]);
      cloud.pushError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
      });
      await pass(500);
      expect(sorted(cloud.writes)).toEqual([
        `${attemptsPath}/a1`,
        `${attemptsPath}/a1`,
        `${attemptsPath}/a2`,
      ]);
      expect(controls.status).toBe('synced');
      expect(controls.pausedUntil).toBeNull();
    });

    it('goes on by itself when the timer for the pause runs while the clock reads just before it', async () => {
      await load();
      const retryAt = Date.now() + 10 * MINUTE;
      cloud.pushError = budgetSpent(retryAt);
      await save('a1');
      await pass(500);
      expect(controls.status).toBe('paused');
      cloud.pushError = null;
      // A timer and Date.now() round differently, and a clock being corrected can fall behind, so
      // the timer for the end of the pause can run while the clock still reads just before it.
      const clock = Date.now;
      const behind = vi.spyOn(Date, 'now').mockImplementation(() => clock() - 1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(retryAt - clock());
      });
      expect(controls.status).toBe('paused');
      behind.mockRestore();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      await pass(500);
      expect(cloud.writes).toEqual([`${attemptsPath}/a1`, `${attemptsPath}/a1`]);
      expect(controls.status).toBe('synced');
      expect(controls.pausedUntil).toBeNull();
    });

    it('is not left on 同步中 when a pause ends with nothing left to send', async () => {
      await load();
      cloud.pushError = budgetSpent(Date.now() + 10 * MINUTE);
      await act(async () =>
        controls.dispatch({
          type: 'save-note',
          questionId: NOTE,
          content: '舊的',
          updatedAt: V1,
        }),
      );
      await pass(500);
      expect(controls.status).toBe('paused');
      // Another device's later version arrives meanwhile: this one is no longer to send.
      cloud.pushError = null;
      noteOnServer(NOTE, V2, 30_000);
      await changed('notes');
      expect(controls.state?.noteUpdatedAt[NOTE]).toBe(V2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * MINUTE);
      });
      await pass(500);
      expect(controls.status).toBe('synced');
      expect(writesTo(`${notesPath}/${NOTE}`)).toBe(1);
    });

    it('drops an answer that arrives after the account signed out', async () => {
      cloud.writeDelay = 1_000;
      await load();
      await save('a1');
      await pass(100);
      expect(cloud.writes).toEqual([`${attemptsPath}/a1`]);
      await act(async () => auth.next?.(null));
      await pass(2_000);
      expect(controls.status).toBe('signed-out');
      expect(savedCheckpoint().attemptIds).toEqual([]);
    });
  });

  it('says so once, and starts no timer, on a deployment without the server key', async () => {
    onThisDevice([]);
    cloud.readError = () =>
      new CloudApiError({
        code: 'failed-precondition',
        message: 'Cloud is not configured on this deployment',
        status: 503,
        reason: 'not-configured',
      });
    await load();
    expect(controls.status).toBe('error');
    expect(controls.error).toBe('雲端同步暫時無法使用，紀錄都保存在這台裝置。');
    const reads = cloud.reads.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(24 * HOUR);
    });
    expect(cloud.reads).toHaveLength(reads);
  });

  describe('when the load fails', () => {
    const busy = () =>
      new CloudApiError({ code: 'unavailable', message: 'Busy', status: 503 });
    const requests = () =>
      cloud.docReads.length + cloud.reads.length + cloud.counts.length;

    it('loads again when the tab comes back, but not within half a minute of the failure', async () => {
      onServer('a1', 1_000);
      onThisDevice(['a1']);
      checkpoint({ attemptsAfter: 1_000, attemptIds: ['a1'] });
      // The notes read fails, after the log, the attempts and the count went through.
      cloud.readError = (path) => (path === notesPath ? busy() : null);
      await load();
      expect(controls.error).toBe('作答紀錄同步失敗，請檢查網路連線。');
      const before = requests();
      for (let index = 0; index < 5; index += 1) {
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
        await pass(200);
      }
      expect(requests()).toBe(before);
      cloud.readError = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(cloud.counts).toHaveLength(2);
      expect(controls.status).toBe('synced');
    });

    it('loads nothing while the tab is hidden, and loads once it comes back', async () => {
      onThisDevice([]);
      cloud.readError = () => offline();
      let visibility: DocumentVisibilityState = 'visible';
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
      await load();
      expect(controls.status).toBe('error');
      const before = requests();
      visibility = 'hidden';
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      // Neither the timer nor going online reads anything in a hidden tab.
      await act(async () => window.dispatchEvent(new Event('online')));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2 * HOUR);
      });
      expect(requests()).toBe(before);
      cloud.readError = null;
      visibility = 'visible';
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await pass(500);
      expect(requests()).toBeGreaterThan(before);
      expect(controls.status).toBe('synced');
    });
  });

  describe('with two pages of this browser open', () => {
    beforeEach(() => {
      // a1 is older than where either page's reads of what is new start.
      onServer('a1', 1_000);
      onServer('a2', 2_000);
      onThisDevice(['a1', 'a2']);
      checkpoint({ attemptsAfter: 2_000, attemptIds: ['a1', 'a2'] });
    });

    async function deleteInPageB() {
      await openTabs('A', 'B');
      await act(async () => tabs.B.dispatch({ type: 'delete-attempt', attemptId: 'a1' }));
      await pass(500);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(false);
      expect(savedCheckpoint()).toMatchObject({
        attemptIds: ['a2'],
        deletedAttemptIds: ['a1'],
      });
      // Page A has not polled since, so it has not heard of the deletion.
      expect(tabAttemptIds('A')).toEqual(['a1', 'a2']);
    }

    it('drops an attempt deleted in one page from the other when told', async () => {
      await deleteInPageB();
      // The browser tells every other page that the checkpoint changed.
      await act(async () =>
        window.dispatchEvent(new StorageEvent('storage', { key: CHECKPOINT_KEY })),
      );
      expect(tabAttemptIds('A')).toEqual(['a2']);
    });

    it('drops it at the next load after the other page saved it back, and never sends it', async () => {
      await deleteInPageB();
      // Page A missed the news and saves its data, a1 included, over page B's.
      await act(async () =>
        tabs.A.dispatch({
          type: 'save-answer',
          questionId: 'law-114-03',
          selected: 1,
          correct: true,
          answeredAt: '2026-11-13T00:00:00.000Z',
        }),
      );
      await pass(100);
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as AppState;
      expect(saved.attempts.map((attempt) => attempt.id)).toContain('a1');
      await reload();
      expect(localAttemptIds()).toEqual(['a2']);
      expect(cloud.writes).toEqual([]);
      expect(cloud.server.has(`${attemptsPath}/a1`)).toBe(false);
    });

    it('drops it from the other page through the log once the marker moves', async () => {
      await deleteInPageB();
      await changed('deletions', 'attempts');
      expect(serverLog()).toEqual(['a1']);
      // No storage event: page A read the log from the server.
      expect(tabAttemptIds('A')).toEqual(['a2']);
      expect(cloud.writes).toEqual([]);
      // Neither page wrote that copy, so neither deletes it again.
      expect(cloud.deleteCalls).toBe(1);
    });
  });
});
