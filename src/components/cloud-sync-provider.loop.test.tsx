import { act, cleanup, render } from '@testing-library/react';
import { useEffect, type Dispatch } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncProvider } from '@/components/cloud-sync-provider';
import type { SyncKind } from '@/lib/cloud-sync-kinds';
import type { AttemptPushResult, NotePushResult, SyncPull } from '@/lib/sync-api';
import type { QuizAttempt, SyncedNote } from '@/lib/types';
import type { AppAction } from '@/state/app-reducer';
import { AppStateProvider, useAppState } from '@/state/app-state';

type Outcome = { kind: 'ack' | 'deny'; delay: number; code?: string } | { kind: 'never' };

// A stand-in for /api/cloud/sync that answers each upload the way the server can: after a
// while, never, by refusing the record (a deny without a code), or by failing the request
// with a code. What the server accepted comes back in the next read the marker asks for, with
// its map fields in Firestore's order, as this device's own writes always do.
const cloud = vi.hoisted(() => ({
  outcome: (() => ({ kind: 'ack', delay: 150 })) as (path: string) => Outcome,
  writes: new Map<string, number>(),
  deletes: new Map<string, number>(),
  server: new Map<string, Record<string, unknown>>(),
  // The account's deletion log: what each deletion the server accepted listed.
  log: [] as string[],
  clock: 1_000,
}));
const marker = vi.hoisted(() => ({
  subscribers: new Set<{ onChange(kinds: string[]): void }>(),
}));

vi.mock('@/lib/firebase-client', () => ({
  firebaseConfigurationAvailable: () => true,
  firestoreDebugRequested: () => false,
  getFirebaseServices: () => ({ auth: {} }),
}));
vi.mock('@/components/progress-sync-bridge', () => ({ ProgressSyncBridge: () => null }));
vi.mock('firebase/auth', () => ({
  GoogleAuthProvider: class {},
  getRedirectResult: () => Promise.resolve(null),
  onAuthStateChanged: (_auth: unknown, next: (user: unknown) => void) => {
    const timer = setTimeout(() => next({ uid: 'u1' }), 0);
    return () => clearTimeout(timer);
  },
  signInWithRedirect: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('@/lib/cloud-sync-marker', () => ({
  SYNC_MARKER_MIN_GAP_MS: 30_000,
  subscribeSyncMarker: (_uid: string, handlers: { onChange(kinds: string[]): void }) => {
    marker.subscribers.add(handlers);
    return {
      baseline: Promise.resolve(),
      unsubscribe: () => marker.subscribers.delete(handlers),
    };
  },
  pollSyncMarkerSoon: () => {},
}));
vi.mock('@/lib/sync-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sync-api')>();
  const { CloudApiError } = await import('@/lib/cloud-api');
  const parent = (path: string) => path.split('/').slice(0, -1).join('/');
  // Firestore hands map fields back in its own order, not in the order they were written.
  const reorder = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(reorder)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, item]) => [key, reorder(item)]),
          )
        : value;
  const pull = async (collection: string, request: SyncPull) => ({
    docs: [...cloud.server]
      .filter(([path, data]) => {
        if (parent(path) !== collection) return false;
        return request.mode !== 'since' || (data.syncedAt as number) >= request.after;
      })
      .map(([path, { syncedAt, ...data }]) => ({
        id: path.split('/').pop() ?? '',
        data: reorder(data) as Record<string, unknown>,
        syncedAt: syncedAt as number,
      })),
    readTime: cloud.clock,
  });
  const count = (path: string, into: Map<string, number>) =>
    into.set(path, (into.get(path) ?? 0) + 1);
  /** One request for the batch, answered as its first record's outcome says. */
  function send<T>(paths: string[], store: () => T[], refused: () => T[]) {
    const outcome = cloud.outcome(paths[0] ?? '');
    if (outcome.kind === 'never') return new Promise<T[]>(() => {});
    return new Promise<T[]>((resolve, reject) =>
      setTimeout(() => {
        if (outcome.kind === 'ack') resolve(store());
        else if (outcome.code) {
          reject(
            new CloudApiError({ code: outcome.code, message: 'Refused.', status: 400 }),
          );
        } else resolve(refused());
      }, outcome.delay),
    );
  }
  return {
    ...actual,
    readDeletionLog: async () => ({
      exists: cloud.log.length > 0,
      attemptIds: [...cloud.log],
      syncedAt: null,
    }),
    pullAttempts: (request: SyncPull) => pull('users/u1/attempts', request),
    pullNotes: (request: SyncPull) => pull('users/u1/notes', request),
    countAttempts: async () =>
      [...cloud.server.keys()].filter((path) => parent(path) === 'users/u1/attempts')
        .length,
    readDifficult: async () => ({
      exists: false,
      questionIds: [],
      updatedAt: null,
      syncedAt: null,
      valid: true,
    }),
    applyDifficult: async () => ({ questionIds: [], updatedAt: null, syncedAt: null }),
    pushAttempts: (attempts: QuizAttempt[]) => {
      const paths = attempts.map((attempt) => `users/u1/attempts/${attempt.id}`);
      paths.forEach((path) => count(path, cloud.writes));
      return send<AttemptPushResult>(
        paths,
        () =>
          attempts.map((attempt, index) => {
            cloud.server.set(paths[index], {
              ...attempt,
              syncedAt: (cloud.clock += 1_000),
            });
            return { id: attempt.id, status: 'written' as const };
          }),
        () =>
          attempts.map((attempt) => ({
            id: attempt.id,
            status: 'rejected' as const,
            reason: 'invalid-count',
          })),
      );
    },
    pushNotes: (notes: SyncedNote[]) => {
      const paths = notes.map((note) => `users/u1/notes/${note.questionId}`);
      paths.forEach((path) => count(path, cloud.writes));
      return send<NotePushResult>(
        paths,
        () =>
          notes.map((note, index) => {
            cloud.server.set(paths[index], { ...note, syncedAt: (cloud.clock += 1_000) });
            return { questionId: note.questionId, status: 'written' as const };
          }),
        () =>
          notes.map((note) => ({
            questionId: note.questionId,
            status: 'rejected' as const,
            reason: 'invalid-content',
          })),
      );
    },
    // Deleting attempts: the server answers as it would the first one deleted.
    deleteAttempts: (ids: string[]) => {
      const paths = ids.map((id) => `users/u1/attempts/${id}`);
      paths.forEach((path) => count(path, cloud.deletes));
      return send<string>(
        paths,
        () => {
          paths.forEach((path) => cloud.server.delete(path));
          cloud.log.push(...ids.filter((id) => !cloud.log.includes(id)));
          return [...ids];
        },
        () => [],
      );
    },
  };
});

const controls: { dispatch: Dispatch<AppAction> } = { dispatch: () => {} };

function Controls() {
  const { dispatch } = useAppState();
  useEffect(() => {
    controls.dispatch = dispatch;
  }, [dispatch]);
  return null;
}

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

/** Lets fake time pass in small steps, so React renders and runs effects between them. */
async function pass(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 20) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
  }
}

async function signIn() {
  render(
    <AppStateProvider>
      <CloudSyncProvider>
        <Controls />
      </CloudSyncProvider>
    </AppStateProvider>,
  );
  await pass(200);
  expect(marker.subscribers.size).toBe(1);
}

const writesTo = (path: string) => cloud.writes.get(path) ?? 0;
const deletesOf = (path: string) => cloud.deletes.get(path) ?? 0;

/** The marker poll reports these kinds changed: this page reads what is new. */
async function changed(...kinds: SyncKind[]) {
  await act(async () =>
    marker.subscribers.forEach((handlers) => handlers.onChange(kinds)),
  );
  await pass(100);
}

/** A change another device made, as the server holds it and the marker reports it. */
async function serverChange(path: string, data: Record<string, unknown>) {
  cloud.server.set(path, { ...data, syncedAt: (cloud.clock += 1_000) });
  await changed(path.includes('/notes/') ? 'notes' : 'attempts');
}

async function saveNote(questionId: string, content: string, updatedAt: string) {
  await act(async () =>
    controls.dispatch({ type: 'save-note', questionId, content, updatedAt }),
  );
}

async function save(attempt: QuizAttempt) {
  await act(async () =>
    controls.dispatch({
      type: 'save-attempt',
      attempt,
      results: { 'law-114-01': true },
    }),
  );
}

describe('CloudSyncProvider write echoes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    cloud.outcome = () => ({ kind: 'ack', delay: 150 });
    cloud.writes.clear();
    cloud.deletes.clear();
    cloud.server.clear();
    cloud.log = [];
    cloud.clock = 1_000;
    marker.subscribers.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('writes a saved attempt once when the server accepts it, and once its echo comes back', async () => {
    await signIn();
    await save(savedAttempt('attempt-a'));
    await pass(3_000);
    expect(writesTo('users/u1/attempts/attempt-a')).toBe(1);
    expect(cloud.server.has('users/u1/attempts/attempt-a')).toBe(true);
    // The write moved the marker: the next read brings the record back, fields reordered.
    await changed('attempts');
    await pass(3_000);
    expect(writesTo('users/u1/attempts/attempt-a')).toBe(1);
  });

  it('writes a saved attempt once while the server never answers', async () => {
    cloud.outcome = () => ({ kind: 'never' });
    await signIn();
    await save(savedAttempt('attempt-a'));
    await pass(5_000);
    expect(writesTo('users/u1/attempts/attempt-a')).toBe(1);
    // A later attempt is sent on its own; the first is still on its way.
    await save(savedAttempt('attempt-b'));
    await pass(2_000);
    expect(writesTo('users/u1/attempts/attempt-a')).toBe(1);
    expect(writesTo('users/u1/attempts/attempt-b')).toBe(1);
  });

  it('does not send an attempt the server refused again on later changes', async () => {
    cloud.outcome = () => ({ kind: 'deny', delay: 150 });
    await signIn();
    await save(savedAttempt('attempt-a'));
    await pass(2_000);
    expect(writesTo('users/u1/attempts/attempt-a')).toBe(1);
    await save(savedAttempt('attempt-b'));
    await act(async () =>
      controls.dispatch({ type: 'toggle-difficult', questionId: 'law-114-01' }),
    );
    await act(async () => window.dispatchEvent(new Event('online')));
    await pass(2_000);
    expect(writesTo('users/u1/attempts/attempt-a')).toBe(1);
    expect(writesTo('users/u1/attempts/attempt-b')).toBe(1);
    // Local work stays.
    expect(
      JSON.parse(localStorage.getItem('shaneweb:state') ?? '{"attempts":[]}').attempts,
    ).toHaveLength(2);
  });

  // A refused version stays refused, even when a read then shows the server's older one.
  it.each(['permission-denied', 'failed-precondition'])(
    'does not send a note version refused with %s again',
    async (code) => {
      cloud.server.set('users/u1/notes/law-114-01', {
        questionId: 'law-114-01',
        content: '舊筆記',
        updatedAt: '2026-11-01T00:00:00.000Z',
        syncedAt: 500,
      });
      cloud.outcome = (path) =>
        path.includes('/notes/')
          ? { kind: 'deny', delay: 150, code }
          : { kind: 'ack', delay: 150 };
      await signIn();
      await act(async () =>
        controls.dispatch({
          type: 'save-note',
          questionId: 'law-114-01',
          content: '新筆記',
          updatedAt: '2026-11-12T00:00:00.000Z',
        }),
      );
      await pass(3_000);
      expect(writesTo('users/u1/notes/law-114-01')).toBe(1);
      await changed('notes');
      await pass(1_000);
      expect(writesTo('users/u1/notes/law-114-01')).toBe(1);
      // A later edit is a new version and is tried again.
      await act(async () =>
        controls.dispatch({
          type: 'save-note',
          questionId: 'law-114-01',
          content: '再改一次',
          updatedAt: '2026-11-12T00:05:00.000Z',
        }),
      );
      await pass(1_000);
      expect(writesTo('users/u1/notes/law-114-01')).toBe(2);
    },
  );

  it('does not send a note version again while its write is on its way', async () => {
    cloud.outcome = () => ({ kind: 'never' });
    await signIn();
    await act(async () =>
      controls.dispatch({
        type: 'save-note',
        questionId: 'law-114-01',
        content: '筆記',
        updatedAt: '2026-11-12T00:00:00.000Z',
      }),
    );
    await pass(2_000);
    await act(async () =>
      controls.dispatch({
        type: 'save-note',
        questionId: 'law-114-02',
        content: '另一題',
        updatedAt: '2026-11-12T00:01:00.000Z',
      }),
    );
    await pass(2_000);
    expect(writesTo('users/u1/notes/law-114-01')).toBe(1);
    expect(writesTo('users/u1/notes/law-114-02')).toBe(1);
  });

  it('sends a newer note again when another device takes the server back to an older one', async () => {
    const note = 'users/u1/notes/law-114-01';
    await signIn();
    await saveNote('law-114-01', '桌機新版', '2026-11-12T10:30:00.000Z');
    await pass(1_000);
    expect(writesTo(note)).toBe(1);
    // The phone's offline edit from 10:00, written by an older app straight to Firestore,
    // reaches the server last.
    await serverChange(note, {
      questionId: 'law-114-01',
      content: '手機舊版',
      updatedAt: '2026-11-12T10:00:00.000Z',
    });
    await pass(1_000);
    expect(writesTo(note)).toBe(2);
    expect(cloud.server.get(note)).toMatchObject({
      content: '桌機新版',
      updatedAt: '2026-11-12T10:30:00.000Z',
    });
    await changed('notes');
    await pass(3_000);
    expect(writesTo(note)).toBe(2);
  });

  it('sends each attempt deletion once while others are still on their way', async () => {
    const path = (id: string) => `users/u1/attempts/${id}`;
    await signIn();
    for (const id of ['attempt-a', 'attempt-b', 'attempt-c']) {
      await save(savedAttempt(id));
    }
    await pass(1_000);
    const remove = (attemptId: string) =>
      act(async () => controls.dispatch({ type: 'delete-attempt', attemptId }));
    // Two deletions the server never answers, then one it accepts.
    cloud.outcome = () => ({ kind: 'never' });
    await remove('attempt-a');
    await pass(200);
    await remove('attempt-b');
    await pass(200);
    cloud.outcome = () => ({ kind: 'ack', delay: 150 });
    await remove('attempt-c');
    await pass(2_000);
    expect(deletesOf(path('attempt-a'))).toBe(1);
    expect(deletesOf(path('attempt-b'))).toBe(1);
    expect(deletesOf(path('attempt-c'))).toBe(1);
  });

  it('deletes an attempt once, though the marker then reports its deletion', async () => {
    const path = 'users/u1/attempts/attempt-a';
    await signIn();
    await save(savedAttempt('attempt-a'));
    await pass(1_000);
    expect(writesTo(path)).toBe(1);
    await act(async () =>
      controls.dispatch({ type: 'delete-attempt', attemptId: 'attempt-a' }),
    );
    await pass(1_000);
    expect(deletesOf(path)).toBe(1);
    expect(cloud.log).toEqual(['attempt-a']);
    // The deletion moved the deletions and attempts markers: this page reads its own echo.
    await changed('deletions', 'attempts');
    await pass(3_000);
    await changed('deletions', 'attempts');
    await pass(3_000);
    expect(deletesOf(path)).toBe(1);
    expect(writesTo(path)).toBe(1);
  });

  it('sends a deletion that failed offline again with the next one, but not one refused for good', async () => {
    const path = (id: string) => `users/u1/attempts/${id}`;
    await signIn();
    for (const id of ['attempt-a', 'attempt-b', 'attempt-c']) {
      await save(savedAttempt(id));
    }
    await pass(1_000);
    const remove = (attemptId: string) =>
      act(async () => controls.dispatch({ type: 'delete-attempt', attemptId }));
    cloud.outcome = () => ({ kind: 'deny', delay: 150, code: 'unavailable' });
    await remove('attempt-a');
    await pass(500);
    expect(deletesOf(path('attempt-a'))).toBe(1);
    // attempt-a goes again with attempt-b, and both are refused for good.
    cloud.outcome = () => ({ kind: 'deny', delay: 150, code: 'invalid-argument' });
    await remove('attempt-b');
    await pass(500);
    expect(deletesOf(path('attempt-a'))).toBe(2);
    expect(deletesOf(path('attempt-b'))).toBe(1);
    cloud.outcome = () => ({ kind: 'ack', delay: 150 });
    await remove('attempt-c');
    await pass(1_000);
    expect(deletesOf(path('attempt-a'))).toBe(2);
    expect(deletesOf(path('attempt-b'))).toBe(1);
    expect(deletesOf(path('attempt-c'))).toBe(1);
  });
});
