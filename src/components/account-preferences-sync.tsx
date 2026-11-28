import { useEffect, useMemo, useRef } from 'react';
import { useCloudSync } from '@/components/cloud-sync-provider';
import { useTheme } from '@/components/theme-provider';
import {
  parseCloudAccountPreferences,
  type AccountPreferences,
} from '@/lib/account-preferences';
import { CloudApiError, cloudFetch } from '@/lib/cloud-api';
import { createVisiblePoller, defaultPollBackoff } from '@/lib/cloud-poll';
import { subscribeSyncMarker } from '@/lib/cloud-sync-marker';
import { getFirebaseServices } from '@/lib/firebase-client';
import { firestoreErrorCode } from '@/lib/firestore-error-code';
import { THEME_PALETTE_FIELDS, type ThemeMode, type ThemePalette } from '@/lib/theme';
import { useAppState } from '@/state/app-state';

export {
  parseCloudAccountPreferences,
  type AccountPreferences,
} from '@/lib/account-preferences';

/**
 * Palette editing and the font buttons change several times in a row, and every write also
 * moves the account's sync marker (one more write): one upload for the lot.
 */
const PREFERENCES_WRITE_DELAY_MS = 1_000;
/** A tab coming back tries a failed call again only this long after the last try. */
const RETRY_MIN_GAP_MS = 30_000;
/** Nothing runs on a timer while all is well: changes and the sync marker start every call. */
const IDLE_MS = 24 * 60 * 60_000;

function canonicalPalettes(palettes: Partial<Record<ThemeMode, ThemePalette>>) {
  const canonical: Partial<Record<ThemeMode, ThemePalette>> = {};
  for (const mode of ['light', 'dark'] as const) {
    const palette = palettes[mode];
    if (palette) {
      canonical[mode] = Object.fromEntries(
        THEME_PALETTE_FIELDS.map((field) => [field, palette[field]]),
      ) as unknown as ThemePalette;
    }
  }
  return canonical;
}

/** Exactly what the account document holds, colours in one order whatever order they came in. */
function canonical(preferences: AccountPreferences): AccountPreferences {
  return {
    mode: preferences.mode,
    customPalettes: canonicalPalettes(preferences.customPalettes),
    questionFontSize: preferences.questionFontSize,
    optionFontSize: preferences.optionFontSize,
  };
}

function signature(preferences: AccountPreferences) {
  return JSON.stringify(canonical(preferences));
}

function signedInAs(uid: string) {
  return getFirebaseServices()?.auth.currentUser?.uid === uid;
}

/** Only an answer the route gives on purpose means anything; any 404 (a rollback) is passing. */
function backoffCause(error: unknown) {
  return firestoreErrorCode(error) === 'not-found' ? { code: 'unavailable' } : error;
}

/** The stored document as the server read it; null when another account is signed in by now. */
async function readInterface(uid: string, signal: AbortSignal) {
  if (!signedInAs(uid)) return null;
  const answer = await cloudFetch<unknown>('/sync/interface', { auth: true, signal });
  const { exists, data } = (answer && typeof answer === 'object' ? answer : {}) as Record<
    string,
    unknown
  >;
  if (typeof exists !== 'boolean') {
    throw new CloudApiError({
      code: 'unavailable',
      message: 'The preferences answer could not be read',
      status: 200,
    });
  }
  return exists ? (parseCloudAccountPreferences(data) ?? 'unreadable') : 'missing';
}

interface PreferencesDevice {
  /** The device's preferences now. */
  local(): AccountPreferences;
  /** Puts the account's preferences on the device. */
  apply(preferences: AccountPreferences): void;
}

/**
 * One signed-in account's 介面偏好: the account's document wins when the session starts (or the
 * device's preferences become the account's when it has none it can apply), then each local
 * change goes up a second after the last of a burst, and the account's document comes down
 * again whenever the sync marker says it changed. Whole-document last-writer-wins.
 */
function startPreferencesSync(uid: string, device: PreferencesDevice) {
  let closed = false;
  /** The first read went through (and the repair write when there was nothing to apply). */
  let loaded = false;
  /** What the account holds, as far as this tab knows. */
  let synced = '';
  /** An account document on its way into the device's state: renders until then are not changes. */
  let applying = '';
  /** Preferences the server refused to store: not sent again until they change. */
  let refused = '';
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  let writing = false;
  /** Counts writes that started: a read that began before one may hold the older document. */
  let writesStarted = 0;
  let readWanted = false;
  /** The last call failed with this, until a run goes through. */
  let failure: unknown = null;
  /** A deployment without the cloud: nothing more to try on this page. */
  let unavailable = false;

  const dirty = () => {
    const current = signature(device.local());
    return current !== synced && current !== refused;
  };

  function applyRemote(preferences: AccountPreferences) {
    const remote = signature(preferences);
    synced = remote;
    if (signature(device.local()) === remote) return;
    applying = remote;
    device.apply(preferences);
  }

  async function write(keepalive: boolean) {
    if (!signedInAs(uid)) return;
    const preferences = canonical(device.local());
    const sent = signature(preferences);
    writing = true;
    writesStarted += 1;
    try {
      await cloudFetch('/sync/interface', {
        method: 'PUT',
        auth: true,
        body: { preferences },
        keepalive,
      });
    } catch (error) {
      // Preferences the server will never store (a palette from before the contrast check):
      // the device keeps them, and the next change is sent instead.
      if (firestoreErrorCode(error) !== 'invalid-argument') throw error;
      refused = sent;
      return;
    } finally {
      writing = false;
    }
    if (closed) return;
    synced = sent;
    // A change made while this was on its way, a change back included, goes next.
    if (writeTimer === undefined && !applying && dirty()) poller.now();
  }

  async function run(signal: AbortSignal) {
    if (closed || unavailable) return;
    if (!loaded) {
      const remote = await readInterface(uid, signal);
      if (closed || remote === null) return;
      if (typeof remote === 'object') applyRemote(remote);
      // No document, or one this version cannot apply: the device's preferences become the account's.
      else await write(false);
      if (closed) return;
      loaded = true;
      readWanted = false;
    }
    if (!applying && writeTimer === undefined && !writing && dirty()) await write(false);
    if (readWanted && !closed) {
      readWanted = false;
      const started = writesStarted;
      let remote: Awaited<ReturnType<typeof readInterface>>;
      try {
        remote = await readInterface(uid, signal);
      } catch (error) {
        readWanted = true;
        throw error;
      }
      // An older answer than this device's own preferences may be: a change not sent yet, a
      // write on its way, or one that started during the read. The marker brings the next.
      if (
        closed ||
        typeof remote !== 'object' ||
        remote === null ||
        writing ||
        writesStarted !== started ||
        writeTimer !== undefined ||
        dirty()
      ) {
        return;
      }
      applyRemote(remote);
    }
  }

  const poller = createVisiblePoller({
    intervalMs: IDLE_MS,
    minGapMs: RETRY_MIN_GAP_MS,
    async run(signal) {
      await run(signal);
      failure = null;
    },
    onError(error, failures) {
      failure = error;
      if (error instanceof CloudApiError && error.reason === 'not-configured') {
        unavailable = true;
        return null;
      }
      return defaultPollBackoff(backoffCause(error), failures);
    },
  });

  // The tab is going away: a change still waiting goes now, small enough to outlive the page.
  const flushNow = () => {
    if (closed || unavailable || !loaded || writing || applying || !dirty()) return;
    clearTimeout(writeTimer);
    writeTimer = undefined;
    void write(true).catch(() => {
      // Still unsent: the tab's next visible moment tries again.
    });
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flushNow();
    // Coming back with a change still unsent: no need to wait for the retry gap.
    else if (document.visibilityState === 'visible' && loaded && !writing && dirty())
      poller.now();
  };
  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', onVisibility);

  const subscription = subscribeSyncMarker(uid, {
    onChange(kinds) {
      if (kinds.includes('interface')) readWanted = true;
      // Any poll that finds a change is also the next chance for a failed call, except one a
      // spent budget refused: a read proves nothing about the write budget.
      const held = firestoreErrorCode(failure) === 'resource-exhausted';
      if (readWanted || (failure !== null && !held)) poller.now();
    },
  });
  // Changes after the marker's first read are reported by a later poll; earlier ones are in the first read.
  void subscription.baseline.then(() => {
    if (!closed) poller.start();
  });

  return {
    /** The device's preferences changed: from the person, or as an applied account document. */
    changed() {
      if (closed || !loaded) return;
      const current = signature(device.local());
      if (applying) {
        if (current === applying) {
          synced = current;
          applying = '';
        }
        return;
      }
      clearTimeout(writeTimer);
      writeTimer = undefined;
      if (current === synced || current === refused) return;
      writeTimer = setTimeout(() => {
        writeTimer = undefined;
        poller.now();
      }, PREFERENCES_WRITE_DELAY_MS);
    },
    stop() {
      closed = true;
      clearTimeout(writeTimer);
      poller.stop();
      subscription.unsubscribe();
      window.removeEventListener('pagehide', flushNow);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

/** Synchronizes account-scoped visual preferences after all local providers hydrate. */
export function AccountPreferencesSync() {
  const cloud = useCloudSync();
  const { state, dispatch, hydrated } = useAppState();
  const {
    mode,
    customPalettes,
    hydrated: themeHydrated,
    replacePreferences,
  } = useTheme();
  const currentPreferences = useMemo<AccountPreferences>(
    () => ({
      mode,
      customPalettes,
      ...state.readingPreferences,
    }),
    [customPalettes, mode, state.readingPreferences],
  );
  const latest = useRef(currentPreferences);
  const session = useRef<ReturnType<typeof startPreferencesSync> | null>(null);
  const userId = cloud.user?.uid ?? null;

  useEffect(() => {
    latest.current = currentPreferences;
    session.current?.changed();
  }, [currentPreferences]);

  useEffect(() => {
    // Defaults must never overwrite the account: wait for both stores. Crawlers, Storybook and
    // a site without Firebase never call the cloud.
    if (!userId || !hydrated || !themeHydrated || !getFirebaseServices()) return;
    const started = startPreferencesSync(userId, {
      local: () => latest.current,
      apply(preferences) {
        dispatch({
          type: 'set-reading-preferences',
          questionFontSize: preferences.questionFontSize,
          optionFontSize: preferences.optionFontSize,
        });
        replacePreferences(preferences.mode, preferences.customPalettes);
      },
    });
    session.current = started;
    return () => {
      started.stop();
      if (session.current === started) session.current = null;
    };
  }, [dispatch, hydrated, replacePreferences, themeHydrated, userId]);

  return null;
}
