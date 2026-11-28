/**
 * 介面偏好: the real <AccountPreferencesSync> (src/components/account-preferences-sync.tsx),
 * inside the real AppStateProvider and ThemeProvider, against the real GET and PUT
 * /api/cloud/sync/interface. One device uploads its preferences to an account that has none;
 * a second device takes the account's; a change from elsewhere arrives through the marker.
 */
import { act, render } from '@testing-library/react';
import { Timestamp } from 'firebase-admin/firestore';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AccountPreferencesSync } from '@/components/account-preferences-sync';
import { ThemeProvider, useTheme } from '@/components/theme-provider';
import { cloudFetch } from '@/lib/cloud-api';
import { pollSyncMarkerSoon } from '@/lib/cloud-sync-marker';
import { createDefaultState, STORAGE_KEY } from '@/lib/study';
import {
  DEFAULT_THEME_PALETTES,
  serializeStoredThemeColors,
  THEME_COLORS_STORAGE_KEY,
  THEME_MODE_STORAGE_KEY,
  THEME_PALETTE_FIELDS,
  type ThemeMode,
  type ThemePalette,
} from '@/lib/theme';
import { AppStateProvider, useAppState } from '@/state/app-state';
import { callsTo, signInAs, startedCalls } from './browser';
import { adminDb, signUp, type Account } from './environment';

interface Seen {
  ready: boolean;
  mode: ThemeMode;
  customPalettes: Partial<Record<ThemeMode, ThemePalette>>;
  questionFontSize: number;
  optionFontSize: number;
  setMode(mode: ThemeMode): void;
  setFonts(questionFontSize: number, optionFontSize: number): void;
}

const seen: { current: Seen | null } = { current: null };

/** What the device shows, and its controls, as the settings page would use them. */
function Probe() {
  const theme = useTheme();
  const app = useAppState();
  useEffect(() => {
    seen.current = {
      ready: theme.hydrated && app.hydrated,
      mode: theme.mode,
      customPalettes: theme.customPalettes,
      questionFontSize: app.state.readingPreferences.questionFontSize,
      optionFontSize: app.state.readingPreferences.optionFontSize,
      setMode: theme.setMode,
      setFonts: (questionFontSize, optionFontSize) =>
        app.dispatch({
          type: 'set-reading-preferences',
          questionFontSize,
          optionFontSize,
        }),
    };
  });
  return null;
}

function renderDevice() {
  return render(
    <AppStateProvider>
      <ThemeProvider>
        <AccountPreferencesSync />
        <Probe />
      </ThemeProvider>
    </AppStateProvider>,
  );
}

/** A device's own saved preferences, as the theme editor and the font buttons leave them. */
function deviceStorage(
  mode: ThemeMode,
  customPalettes: Partial<Record<ThemeMode, ThemePalette>>,
  questionFontSize: number,
  optionFontSize: number,
) {
  window.localStorage.clear();
  window.localStorage.setItem(THEME_MODE_STORAGE_KEY, mode);
  window.localStorage.setItem(
    THEME_COLORS_STORAGE_KEY,
    serializeStoredThemeColors(customPalettes),
  );
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      ...createDefaultState(),
      readingPreferences: { questionFontSize, optionFontSize },
    }),
  );
}

/** The palette in another key order: the upload must still be the canonical one. */
const shuffled = (palette: ThemePalette) =>
  Object.fromEntries(
    [...THEME_PALETTE_FIELDS].reverse().map((field) => [field, palette[field]]),
  ) as unknown as ThemePalette;

async function storedInterface(account: Account) {
  const snapshot = await adminDb().doc(`users/${account.uid}/settings/interface`).get();
  if (!snapshot.exists) return null;
  const { syncedAt, ...data } = snapshot.data() ?? {};
  expect(syncedAt).toBeInstanceOf(Timestamp);
  return data;
}

const waitLong = { timeout: 15_000, interval: 50 };

describe('介面偏好 (account-preferences-sync.tsx → /sync/interface)', () => {
  let account: Account;

  it('a device uploads its preferences to an account that has none, then each change', async () => {
    account = await signUp('preferences');
    signInAs(account);
    const dark = DEFAULT_THEME_PALETTES.dark;
    deviceStorage('dark', { dark: shuffled(dark) }, 20, 16);
    const device = renderDevice();

    const uploaded = {
      mode: 'dark',
      customPalettes: { dark },
      questionFontSize: 20,
      optionFontSize: 16,
    };
    // A call is logged once its answer arrived, which may be after the document is stored.
    await vi.waitFor(
      () => expect(callsTo('PUT', '/sync/interface')).toHaveLength(1),
      waitLong,
    );
    expect(await storedInterface(account)).toEqual({
      ...uploaded,
      updatedAt: expect.any(String),
    });
    expect(callsTo('GET', '/sync/interface')[0]).toMatchObject({ status: 200 });
    const [put] = callsTo('PUT', '/sync/interface');
    expect(put).toMatchObject({ status: 200, keepalive: false });
    expect(JSON.stringify(put.body)).toBe(JSON.stringify({ preferences: uploaded }));
    const stored = await storedInterface(account);
    expect(Date.parse(String(stored?.updatedAt))).not.toBeNaN();

    // A change goes up a second after the last of a burst.
    act(() => seen.current?.setMode('light'));
    await vi.waitFor(
      () => expect(callsTo('PUT', '/sync/interface')).toHaveLength(2),
      waitLong,
    );
    expect((await storedInterface(account))?.mode).toBe('light');

    // Leaving the page with a change still waiting: it goes at once, small enough to outlive it.
    act(() => seen.current?.setFonts(22, 16));
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await vi.waitFor(
      () => expect(callsTo('PUT', '/sync/interface')).toHaveLength(3),
      waitLong,
    );
    expect((await storedInterface(account))?.questionFontSize).toBe(22);
    expect(callsTo('PUT', '/sync/interface').at(-1)).toMatchObject({
      keepalive: true,
      status: 200,
      body: {
        preferences: {
          mode: 'light',
          customPalettes: { dark },
          questionFontSize: 22,
          optionFontSize: 16,
        },
      },
    });
    device.unmount();
  });

  it("another device takes the account's preferences, and later changes through the marker", async () => {
    signInAs(account);
    deviceStorage('dark', {}, 14, 14);
    const device = renderDevice();

    await vi.waitFor(() => {
      expect(seen.current).toMatchObject({
        ready: true,
        mode: 'light',
        customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
        questionFontSize: 22,
        optionFontSize: 16,
      });
    }, waitLong);
    expect(document.documentElement.dataset.theme).toBe('light');
    // The account's document won: nothing of this device's goes up, a write delay later either.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(startedCalls.filter((call) => call.startsWith('PUT '))).toEqual([]);

    // Another device stores new preferences; this one's next marker poll brings them.
    await cloudFetch('/sync/interface', {
      method: 'PUT',
      auth: true,
      body: {
        preferences: {
          mode: 'dark',
          customPalettes: {},
          questionFontSize: 16,
          optionFontSize: 24,
        },
      },
    });
    pollSyncMarkerSoon();
    await vi.waitFor(() => {
      expect(seen.current).toMatchObject({
        mode: 'dark',
        customPalettes: {},
        questionFontSize: 16,
        optionFontSize: 24,
      });
    }, waitLong);
    expect(callsTo('GET', '/sync/interface').length).toBeGreaterThan(1);
    expect(await storedInterface(account)).toEqual({
      mode: 'dark',
      customPalettes: {},
      questionFontSize: 16,
      optionFontSize: 24,
      updatedAt: expect.any(String),
    });
    device.unmount();
  });
});
