import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountPreferencesSync,
  parseCloudAccountPreferences,
} from '@/components/account-preferences-sync';
import { DEFAULT_THEME_PALETTES, type ThemeMode, type ThemePalette } from '@/lib/theme';
import { settleCloud, stubCloudFetch, type CloudFetchStub } from '@/test/cloud-fetch';

type User = { uid: string; getIdToken: () => Promise<string> };
const account = vi.hoisted(() => ({ user: { uid: 'user-1' } as null | { uid: string } }));
const theme = vi.hoisted(() => ({
  mode: 'light' as 'light' | 'dark',
  customPalettes: {} as Record<string, unknown>,
  hydrated: true,
  replacePreferences: vi.fn(),
}));
const app = vi.hoisted(() => ({
  readingPreferences: { questionFontSize: 18, optionFontSize: 20 },
  hydrated: true,
  dispatch: vi.fn(),
}));
const firebase = vi.hoisted(() => ({
  services: null as null | { auth: { currentUser: User | null } },
}));
const marker = vi.hoisted(() => ({
  subscribers: new Set<{ uid: string; onChange(kinds: string[]): void }>(),
  unsubscribe: vi.fn(),
}));

vi.mock('@/components/cloud-sync-provider', () => ({
  useCloudSync: () => ({ user: account.user }),
}));
vi.mock('@/components/theme-provider', () => ({
  useTheme: () => ({ ...theme }),
}));
vi.mock('@/state/app-state', () => ({
  useAppState: () => ({
    state: { readingPreferences: app.readingPreferences },
    dispatch: app.dispatch,
    hydrated: app.hydrated,
  }),
}));
vi.mock('@/lib/firebase-client', () => ({
  getFirebaseServices: () => firebase.services,
  firestoreDebugRequested: () => false,
}));
vi.mock('@/lib/cloud-sync-marker', () => ({
  subscribeSyncMarker: (uid: string, handlers: { onChange(kinds: string[]): void }) => {
    const entry = { uid, onChange: handlers.onChange };
    marker.subscribers.add(entry);
    return {
      baseline: Promise.resolve(),
      unsubscribe: () => {
        if (marker.subscribers.delete(entry)) marker.unsubscribe();
      },
    };
  },
}));

describe('parseCloudAccountPreferences', () => {
  it('accepts valid account theme and reading preferences', () => {
    expect(parseCloudAccountPreferences({
      mode: 'dark',
      customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
      questionFontSize: 22,
      optionFontSize: 20,
    })).toEqual({
      mode: 'dark',
      customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
      questionFontSize: 22,
      optionFontSize: 20,
    });
  });

  it('rejects unsupported sizes and malformed palettes', () => {
    expect(parseCloudAccountPreferences({
      mode: 'dark',
      customPalettes: {},
      questionFontSize: 15,
      optionFontSize: 18,
    })).toBeNull();
    expect(parseCloudAccountPreferences({
      mode: 'light',
      customPalettes: { light: { accent: '#000000' } },
      questionFontSize: 18,
      optionFontSize: 18,
    })).toBeNull();
  });
});

const PREFS = '/sync/interface';
const HOUR = 3_600_000;
let cloud: CloudFetchStub;
let visibility: DocumentVisibilityState = 'visible';

const local = () => ({
  mode: theme.mode,
  customPalettes: theme.customPalettes,
  ...app.readingPreferences,
});
const remote = {
  mode: 'dark',
  customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
  questionFontSize: 24,
  optionFontSize: 16,
};
const stored = (data: unknown) => ({
  exists: true,
  data: { ...(data as object), updatedAt: '2026-11-27T10:00:00.000Z' },
  syncedAt: 1,
});
const missing = { exists: false, data: null, syncedAt: null };

function signIn(uid: string) {
  firebase.services = {
    auth: { currentUser: { uid, getIdToken: async () => `token-${uid}` } },
  };
}
const reads = () => cloud.callsTo('GET', PREFS).length;
const puts = () => cloud.callsTo('PUT', PREFS);
const sent = (index = -1) =>
  (puts().at(index)!.body as { preferences: unknown }).preferences;
const settle = () => act(() => settleCloud());
const advance = async (ms: number) => {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await settle();
};
const answer = (method: string, body: unknown, status = 200) =>
  act(() => cloud.answer(method, PREFS, body, status));
const fail = (
  method: string,
  status: number,
  error: { code: string; reason?: string; retryAt?: number },
) => act(() => cloud.fail(method, PREFS, status, error));
const drop = (method: string) => act(() => cloud.drop(method, PREFS));
const markerChanged = (kinds: string[]) =>
  act(async () => {
    for (const subscriber of [...marker.subscribers]) subscriber.onChange(kinds);
    await settleCloud();
  });
const setVisibility = async (next: DocumentVisibilityState) => {
  visibility = next;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await settleCloud();
  });
};
const dispatchEvent = async (event: Event) => {
  await act(async () => {
    window.dispatchEvent(event);
    await settleCloud();
  });
};

async function mount() {
  const view = render(<AccountPreferencesSync />);
  await settle();
  return {
    ...view,
    /** The providers render again with what they hold now. */
    refresh: async () => {
      view.rerender(<AccountPreferencesSync />);
      await settle();
    },
  };
}
/** The person changes the font sizes; the providers render again. */
async function setFonts(
  view: { refresh(): Promise<void> },
  questionFontSize: number,
  optionFontSize = app.readingPreferences.optionFontSize,
) {
  app.readingPreferences = { questionFontSize, optionFontSize };
  await view.refresh();
}

beforeEach(() => {
  vi.clearAllMocks();
  marker.subscribers.clear();
  account.user = { uid: 'user-1' };
  theme.mode = 'light';
  theme.customPalettes = {};
  theme.hydrated = true;
  app.readingPreferences = { questionFontSize: 18, optionFontSize: 20 };
  app.hydrated = true;
  // The stores take what the sync applies, as the real providers do.
  theme.replacePreferences.mockImplementation(
    (mode: ThemeMode, palettes: Partial<Record<ThemeMode, ThemePalette>>) => {
      theme.mode = mode;
      theme.customPalettes = palettes;
    },
  );
  app.dispatch.mockImplementation(
    (action: { type: string; questionFontSize: number; optionFontSize: number }) => {
      if (action.type === 'set-reading-preferences') {
        app.readingPreferences = {
          questionFontSize: action.questionFontSize,
          optionFontSize: action.optionFontSize,
        };
      }
    },
  );
  signIn('user-1');
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(Math, 'random').mockReturnValue(0);
  cloud = stubCloudFetch();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AccountPreferencesSync', () => {
  it('applies an existing account preference document to the device', async () => {
    await mount();
    expect(cloud.calls).toEqual([
      {
        method: 'GET',
        path: PREFS,
        body: undefined,
        authorization: 'Bearer token-user-1',
      },
    ]);
    await answer('GET', stored(remote));
    expect(app.dispatch).toHaveBeenCalledWith({
      type: 'set-reading-preferences',
      questionFontSize: 24,
      optionFontSize: 16,
    });
    expect(theme.replacePreferences).toHaveBeenCalledWith('dark', {
      dark: DEFAULT_THEME_PALETTES.dark,
    });
    expect(puts()).toHaveLength(0);
  });

  it('creates account preferences from the current device on first sign-in', async () => {
    await mount();
    await answer('GET', missing);
    expect(puts()).toHaveLength(1);
    expect(puts()[0].authorization).toBe('Bearer token-user-1');
    expect(sent()).toEqual({
      mode: 'light',
      customPalettes: {},
      questionFontSize: 18,
      optionFontSize: 20,
    });
    expect(app.dispatch).not.toHaveBeenCalled();
  });

  it('replaces a document this version cannot apply with the device’s preferences', async () => {
    await mount();
    await answer('GET', stored({ ...remote, questionFontSize: 26 }));
    expect(app.dispatch).not.toHaveBeenCalled();
    expect(sent()).toEqual(local());
  });

  it('calls the cloud only after both stores load, for a signed-in account, where Firebase runs', async () => {
    app.hydrated = false;
    const view = await mount();
    theme.hydrated = false;
    app.hydrated = true;
    await view.refresh();
    theme.hydrated = true;
    account.user = null;
    await view.refresh();
    account.user = { uid: 'user-1' };
    firebase.services = null;
    await view.refresh();
    expect(cloud.calls).toEqual([]);
    expect(marker.subscribers.size).toBe(0);
    // Where Firebase runs at all is settled for the page; a new page finds it.
    signIn('user-1');
    view.unmount();
    await mount();
    expect(cloud.waiting()).toEqual(['GET /sync/interface']);
  });

  it('never sends an applied document back, and sends a burst of changes once, a second after the last', async () => {
    vi.useFakeTimers();
    const view = await mount();
    await answer('GET', stored(remote));
    // The stores now hold the account's preferences: that render is no change of the person's.
    await view.refresh();
    await advance(5_000);
    expect(puts()).toHaveLength(0);
    await setFonts(view, 20);
    await advance(500);
    // Nothing else that runs the sync meanwhile sends half a burst.
    await dispatchEvent(new Event('online'));
    await markerChanged(['interface']);
    await answer('GET', stored(remote));
    await setFonts(view, 22);
    await advance(999);
    expect(puts()).toHaveLength(0);
    await advance(1);
    expect(puts()).toHaveLength(1);
    expect(sent()).toEqual({ ...remote, questionFontSize: 22 });
    await answer('PUT', { data: { ...remote, questionFontSize: 22 }, syncedAt: null });
    // Back to what the account holds: nothing to send.
    await setFonts(view, 22);
    await advance(5_000);
    expect(puts()).toHaveLength(1);
    expect(marker.unsubscribe).not.toHaveBeenCalled();
    view.unmount();
    expect(marker.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('reads again when the marker says the preferences changed, and applies them', async () => {
    const view = await mount();
    await answer('GET', stored(local()));
    await markerChanged(['notes', 'progress']);
    expect(reads()).toBe(1);
    await markerChanged(['interface']);
    expect(reads()).toBe(2);
    await answer('GET', stored(remote));
    expect(theme.replacePreferences).toHaveBeenCalledWith('dark', {
      dark: DEFAULT_THEME_PALETTES.dark,
    });
    await view.refresh();
    // A document with the same colours in another order is the same document.
    const reordered = Object.fromEntries(
      Object.entries(DEFAULT_THEME_PALETTES.dark).reverse(),
    );
    await markerChanged(['interface']);
    await answer('GET', stored({ ...remote, customPalettes: { dark: reordered } }));
    expect(theme.replacePreferences).toHaveBeenCalledTimes(1);
    expect(puts()).toHaveLength(0);
  });

  it('never lets a read that was on its way undo a change made meanwhile', async () => {
    vi.useFakeTimers();
    const view = await mount();
    await answer('GET', stored(local()));
    // A change not sent yet.
    await markerChanged(['interface']);
    await setFonts(view, 24);
    await answer('GET', stored({ ...local(), questionFontSize: 18 }));
    expect(app.dispatch).not.toHaveBeenCalled();
    await advance(1_000);
    expect(sent()).toMatchObject({ questionFontSize: 24 });
    // A read that runs while the write is on its way.
    await markerChanged(['interface']);
    await answer('PUT', { data: sent(), syncedAt: null });
    expect(cloud.waiting()).toEqual(['GET /sync/interface']);
    await answer('GET', stored({ ...local(), questionFontSize: 16 }));
    expect(app.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ questionFontSize: 16 }),
    );
    await view.refresh();
    expect(app.readingPreferences.questionFontSize).toBe(16);
    // A write that starts and lands while a read is out: the read may hold the older document.
    await markerChanged(['interface']);
    await setFonts(view, 14);
    await setVisibility('hidden');
    expect(puts()).toHaveLength(2);
    await answer('PUT', { data: sent(), syncedAt: null });
    await answer('GET', stored({ ...local(), questionFontSize: 20 }));
    await view.refresh();
    expect(app.readingPreferences.questionFontSize).toBe(14);
    // A read that starts and answers while a write is still out.
    await setFonts(view, 16);
    await setVisibility('hidden');
    expect(puts()).toHaveLength(3);
    await setVisibility('visible');
    await markerChanged(['interface']);
    await answer('GET', stored({ ...local(), questionFontSize: 22 }));
    await answer('PUT', { data: sent(), syncedAt: null });
    await view.refresh();
    expect(app.readingPreferences.questionFontSize).toBe(16);
    expect(app.dispatch).toHaveBeenCalledTimes(1);
  });

  it('sends a change back made while a write was out, and keeps a read meanwhile from undoing it', async () => {
    vi.useFakeTimers();
    const view = await mount();
    await answer('GET', stored(local()));
    await setFonts(view, 16);
    await setVisibility('hidden');
    expect(sent()).toMatchObject({ questionFontSize: 16 });
    await setVisibility('visible');
    // Back to what the account held before, while 16 is on its way.
    await setFonts(view, 18);
    await markerChanged(['interface']);
    await answer('GET', stored({ ...local(), questionFontSize: 22 }));
    await answer('PUT', { data: sent(), syncedAt: null });
    expect(puts()).toHaveLength(2);
    expect(sent()).toMatchObject({ questionFontSize: 18 });
    await answer('PUT', { data: sent(), syncedAt: null });
    await view.refresh();
    expect(app.readingPreferences.questionFontSize).toBe(18);
    expect(app.dispatch).not.toHaveBeenCalled();
  });

  it('tries a failed first read again on online, on the tab coming back, or at the next marker change', async () => {
    vi.useFakeTimers();
    await mount();
    await drop('GET');
    await dispatchEvent(new Event('online'));
    expect(reads()).toBe(2);
    await drop('GET');
    await setVisibility('hidden');
    await setVisibility('visible');
    expect(reads()).toBe(2);
    await advance(30_000);
    await setVisibility('hidden');
    await setVisibility('visible');
    expect(reads()).toBe(3);
    await drop('GET');
    await markerChanged(['attempts']);
    expect(reads()).toBe(4);
    await answer('GET', missing);
    expect(puts()).toHaveLength(1);
  });

  it('tries a failed write again after a pause, and a refused one only when going online', async () => {
    vi.useFakeTimers();
    const view = await mount();
    await answer('GET', missing);
    // The first write failed: the first read runs again, so a document written meanwhile still wins.
    await drop('PUT');
    await advance(59_999);
    expect(reads()).toBe(1);
    await advance(1);
    expect(reads()).toBe(2);
    await answer('GET', missing);
    await answer('PUT', { data: local(), syncedAt: null });
    await setFonts(view, 16);
    await advance(1_000);
    await fail('PUT', 403, { code: 'permission-denied' });
    await advance(HOUR);
    expect(puts()).toHaveLength(3);
    await dispatchEvent(new Event('online'));
    expect(puts()).toHaveLength(4);
    expect(sent()).toMatchObject({ questionFontSize: 16 });
  });

  it('keeps preferences the server refused off the wire until they change', async () => {
    vi.useFakeTimers();
    const view = await mount();
    await answer('GET', stored(local()));
    await setFonts(view, 16);
    await advance(1_000);
    await fail('PUT', 400, { code: 'invalid-argument', reason: 'invalid-preferences' });
    await dispatchEvent(new Event('online'));
    await advance(30_000);
    await setVisibility('hidden');
    await setVisibility('visible');
    await advance(HOUR);
    expect(puts()).toHaveLength(1);
    await setFonts(view, 20);
    await advance(1_000);
    expect(puts()).toHaveLength(2);
  });

  it('sends a change still waiting when the page goes away, small enough to outlive it', async () => {
    vi.useFakeTimers();
    const view = await mount();
    await answer('GET', stored(local()));
    const keepalive = () =>
      (vi.mocked(fetch).mock.calls.at(-1)?.[1] as RequestInit | undefined)?.keepalive;
    await setFonts(view, 22);
    await advance(300);
    await dispatchEvent(new Event('pagehide'));
    expect(puts()).toHaveLength(1);
    expect(keepalive()).toBe(true);
    await answer('PUT', { data: sent(), syncedAt: null });
    await advance(5_000);
    expect(puts()).toHaveLength(1);
    await setFonts(view, 24);
    await setVisibility('hidden');
    expect(puts()).toHaveLength(2);
    expect(keepalive()).toBe(true);
    // Back before it landed, with another change: it goes once the first is in.
    await setVisibility('visible');
    await setFonts(view, 14);
    await advance(1_000);
    expect(puts()).toHaveLength(2);
    await answer('PUT', { data: sent(), syncedAt: null });
    expect(puts()).toHaveLength(3);
    expect(sent()).toMatchObject({ questionFontSize: 14 });
    expect(keepalive()).toBe(false);
  });

  it('waits for a spent daily budget, asking again within half an hour, and stops for good where the cloud is not set up', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
    const resetAt = Date.parse('2026-11-28T08:00:00Z');
    const first = await mount();
    await fail('GET', 503, {
      code: 'resource-exhausted',
      reason: 'daily-budget',
      retryAt: resetAt,
    });
    await dispatchEvent(new Event('online'));
    await markerChanged(['attempts']);
    await advance(30_000);
    await setVisibility('hidden');
    await setVisibility('visible');
    // Half an hour after the refusal (and its spread of up to a minute), hours before the
    // reset: the owner may have lifted the pause or raised the limit meanwhile.
    await advance(HOUR / 2 - 30_000 - 1);
    expect(reads()).toBe(1);
    await advance(HOUR / 60 + 1);
    expect(reads()).toBe(2);
    expect(Date.now()).toBeLessThan(resetAt);
    first.unmount();

    const view = await mount();
    await fail('GET', 503, { code: 'unavailable', reason: 'not-configured' });
    await dispatchEvent(new Event('online'));
    await advance(HOUR);
    await setVisibility('hidden');
    await setVisibility('visible');
    await setFonts(view, 22);
    await advance(HOUR);
    await markerChanged(['interface']);
    expect(cloud.waiting()).toEqual([]);
    expect(reads()).toBe(3);
  });

  it('never calls the cloud for an account that is not the one signed in here', async () => {
    signIn('someone-else');
    const view = await mount();
    await setFonts(view, 22);
    await markerChanged(['interface']);
    await dispatchEvent(new Event('pagehide'));
    expect(cloud.calls).toEqual([]);
  });
});
