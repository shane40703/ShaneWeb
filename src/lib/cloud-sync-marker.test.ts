import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const firebase = vi.hoisted(() => ({
  services: null as null | {
    auth: { currentUser: null | { uid: string; getIdToken: () => Promise<string> } };
  },
}));
vi.mock('@/lib/firebase-client', () => ({
  getFirebaseServices: () => firebase.services,
  firestoreDebugRequested: () => false,
}));

type MarkerModule = typeof import('./cloud-sync-marker');

const MINUTE = 60_000;
const empty = {
  attempts: null,
  notes: null,
  difficult: null,
  deletions: null,
  interface: null,
  progress: null,
};
let visibility: DocumentVisibilityState = 'visible';
/** What GET /sync/marker answers next: a marker, or an HTTP error status. */
let server: Record<string, number | null> | number = { ...empty };
/** A 200 answer with this body instead, when set. */
let rawAnswer: string | null = null;
const fetchMock = vi.fn<typeof fetch>();
let marker: MarkerModule;

function signIn(uid = 'user-1') {
  firebase.services = {
    auth: { currentUser: { uid, getIdToken: async () => `token-${uid}` } },
  };
}

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

function handlers() {
  return { onChange: vi.fn(), onError: vi.fn() };
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  server = { ...empty };
  rawAnswer = null;
  fetchMock
    .mockReset()
    .mockImplementation(async () =>
      rawAnswer !== null
        ? new Response(rawAnswer, { status: 200 })
        : typeof server === 'number'
          ? new Response(
              JSON.stringify({ error: { code: 'unavailable', message: 'down' } }),
              { status: server },
            )
          : new Response(JSON.stringify({ marker: server }), { status: 200 }),
    );
  vi.stubGlobal('fetch', fetchMock);
  signIn();
  vi.resetModules();
  marker = await import('./cloud-sync-marker');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sync marker poll', () => {
  it('reads one baseline for every subscriber, then reports only kinds that moved', async () => {
    server = { ...empty, attempts: 100 };
    const first = handlers();
    const second = handlers();
    const a = marker.subscribeSyncMarker('user-1', first);
    const b = marker.subscribeSyncMarker('user-1', second);
    await Promise.all([a.baseline, b.baseline]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/cloud/sync/marker');
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: 'Bearer token-user-1',
    });

    // Nothing moved: a poll costs its one read and reports nothing.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(first.onChange).not.toHaveBeenCalled();

    server = { ...empty, attempts: 200, notes: 150 };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(first.onChange).toHaveBeenCalledWith(['attempts', 'notes']);
    expect(second.onChange).toHaveBeenCalledWith(['attempts', 'notes']);
    a.unsubscribe();
    b.unsubscribe();
  });

  it('reports every kind on the first good poll after a failed baseline', async () => {
    server = 503;
    const subscriber = handlers();
    const subscription = marker.subscribeSyncMarker('user-1', subscriber);
    await subscription.baseline; // settles despite the failure
    expect(subscriber.onError).not.toHaveBeenCalled();
    server = { ...empty, difficult: 5 };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(subscriber.onChange).toHaveBeenCalledWith([
      'attempts',
      'notes',
      'difficult',
      'deletions',
      'interface',
      'progress',
    ]);
    subscription.unsubscribe();
  });

  it('polls when the tab comes back at least 30 s after the last poll, never while hidden', async () => {
    const subscription = marker.subscribeSyncMarker('user-1', handlers());
    await subscription.baseline;
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility('visible');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    subscription.unsubscribe();
  });

  it('does not poll again when the tab comes back right after the baseline', async () => {
    const subscription = marker.subscribeSyncMarker('user-1', handlers());
    await subscription.baseline;
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility('visible');
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    subscription.unsubscribe();
  });

  it('treats an answer without a marker as a failed poll, not as every kind changing', async () => {
    server = { ...empty, attempts: 100 };
    const subscriber = handlers();
    const subscription = marker.subscribeSyncMarker('user-1', subscriber);
    await subscription.baseline;
    for (const body of ['{}', '{"marker":null}', '{"marker":[1]}', '']) {
      rawAnswer = body;
      marker.pollSyncMarkerSoon();
      await settle();
    }
    expect(subscriber.onError).toHaveBeenCalledTimes(4);
    expect(subscriber.onError).toHaveBeenLastCalledWith(
      expect.objectContaining({ code: 'unavailable' }),
    );
    // The last good marker still counts: an unchanged one reports nothing.
    rawAnswer = null;
    marker.pollSyncMarkerSoon();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(subscriber.onChange).not.toHaveBeenCalled();
    subscription.unsubscribe();
  });

  it('tells every subscriber about failed polls and backs off', async () => {
    const first = handlers();
    const second = handlers();
    const a = marker.subscribeSyncMarker('user-1', first);
    const b = marker.subscribeSyncMarker('user-1', second);
    await a.baseline;
    server = 503;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(first.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'unavailable', status: 503 }),
    );
    expect(second.onError).toHaveBeenCalledTimes(1);
    // A passing failure retries after 1 minute, then 2.
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    a.unsubscribe();
    b.unsubscribe();
  });

  it('tells subscribers that asked about every poll that went through, changed or not', async () => {
    const subscriber = { ...handlers(), onSuccess: vi.fn() };
    const subscription = marker.subscribeSyncMarker('user-1', subscriber);
    await subscription.baseline;
    // The baseline is the subscriber's own load's business.
    expect(subscriber.onSuccess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(subscriber.onSuccess).toHaveBeenCalledTimes(1);
    server = 503;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(subscriber.onSuccess).toHaveBeenCalledTimes(1);
    server = { ...empty, notes: 3 };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(subscriber.onSuccess).toHaveBeenCalledTimes(2);
    expect(subscriber.onChange).toHaveBeenCalledWith(['notes']);
    subscription.unsubscribe();
  });

  it('polls at once when asked', async () => {
    const subscription = marker.subscribeSyncMarker('user-1', handlers());
    await subscription.baseline;
    marker.pollSyncMarkerSoon();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    subscription.unsubscribe();
  });

  it('stops when the last subscriber leaves', async () => {
    const a = marker.subscribeSyncMarker('user-1', handlers());
    const b = marker.subscribeSyncMarker('user-1', handlers());
    await a.baseline;
    a.unsubscribe();
    a.unsubscribe();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    b.unsubscribe();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    // A new subscriber starts over with its own baseline.
    const c = marker.subscribeSyncMarker('user-1', handlers());
    await c.baseline;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    c.unsubscribe();
  });

  it('forgets the old account when the uid changes', async () => {
    const old = handlers();
    const first = marker.subscribeSyncMarker('user-1', old);
    await first.baseline;
    signIn('user-2');
    const next = handlers();
    const second = marker.subscribeSyncMarker('user-2', next);
    await second.baseline;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    server = { ...empty, notes: 9 };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(old.onChange).not.toHaveBeenCalled();
    expect(next.onChange).toHaveBeenCalledWith(['notes']);
    // The old subscription leaving does not stop the new one.
    first.unsubscribe();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    second.unsubscribe();
  });

  it('asks nothing for an account that is no longer signed in', async () => {
    signIn('someone-else');
    const subscriber = handlers();
    const subscription = marker.subscribeSyncMarker('user-1', subscriber);
    await subscription.baseline;
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(subscriber.onChange).not.toHaveBeenCalled();
    subscription.unsubscribe();
  });

  it('never calls the API without Firebase', async () => {
    firebase.services = null;
    const subscription = marker.subscribeSyncMarker('user-1', handlers());
    await subscription.baseline;
    marker.pollSyncMarkerSoon();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(fetchMock).not.toHaveBeenCalled();
    subscription.unsubscribe();
  });

  it("keeps polling for the others when one subscriber's handler throws", async () => {
    const reported = vi.fn();
    vi.stubGlobal('reportError', reported);
    const broken = {
      onChange: vi.fn(() => {
        throw new Error('bug');
      }),
    };
    const healthy = handlers();
    const a = marker.subscribeSyncMarker('user-1', broken);
    const b = marker.subscribeSyncMarker('user-1', healthy);
    await a.baseline;
    server = { ...empty, progress: 1 };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(healthy.onChange).toHaveBeenCalledWith(['progress']);
    expect(healthy.onError).not.toHaveBeenCalled();
    // Reported on its own, as the browser reports any uncaught error.
    expect(reported).toHaveBeenCalledWith(expect.objectContaining({ message: 'bug' }));
    a.unsubscribe();
    b.unsubscribe();
  });
});
