import { firestoreErrorCode } from '@/lib/firestore-error-code';
import { listenRetryDelay } from '@/lib/listen-retry';

/**
 * Polling in place of realtime listeners: only a visible tab asks, never two runs at once,
 * and failures back off instead of retrying on a fixed beat.
 */

const MINUTE = 60_000;

/** Passing failures wait 1 minute doubling to 30; an exhausted budget starts at 5 minutes. */
export const POLL_BACKOFF = { base: MINUTE, quota: 5 * MINUTE, max: 30 * MINUTE };

/**
 * A spent budget names when it resets, up to a day away, but the owner can lift a pause or
 * raise the limit before then: whatever waits for it asks again at least this often.
 */
export const PAUSE_RECHECK_MS = 30 * MINUTE;

/**
 * The wait after `failures` failures in a row (this one included): null for permanent
 * problems (rules, sign-in, setup), which wait for going online or the tab coming back.
 */
export function defaultPollBackoff(error: unknown, failures: number, now = Date.now()) {
  const delay = listenRetryDelay(error, Math.max(0, failures - 1), POLL_BACKOFF);
  if (delay === null || firestoreErrorCode(error) !== 'resource-exhausted') return delay;
  const retryAt = (error as { retryAt?: unknown }).retryAt;
  if (typeof retryAt !== 'number' || !Number.isFinite(retryAt) || retryAt <= now)
    return delay;
  // Until the budget resets or half an hour, plus a little spread so tabs do not all return
  // at the same second.
  const wait = Math.min(retryAt - now, PAUSE_RECHECK_MS);
  return wait + Math.round(Math.random() * Math.min(MINUTE, wait / 10));
}

export interface VisiblePollerOptions {
  intervalMs: number;
  /** A tab coming back runs at once only when at least this long passed since the last run. */
  minGapMs: number;
  run(signal: AbortSignal): Promise<void> | void;
  /** The wait before the next run after a failure, or null to wait for online or the tab coming back. */
  onError?(error: unknown, failures: number): number | null;
  /** Spread of the interval, ± this fraction. */
  jitter?: number;
  /** Run as soon as started (default) instead of after the first interval. */
  immediate?: boolean;
  /** When the caller last did what run() does (a first load), counted for the minimum gap. */
  lastRunAt?: number;
}

export interface VisiblePoller {
  start(): void;
  /** Aborts a run in flight and clears every timer. */
  stop(): void;
  /** Runs at once (once more after a run in flight), whatever the interval or backoff says. */
  now(): void;
}

type Trigger = 'start' | 'timer' | 'visible' | 'online' | 'now';

export function createVisiblePoller({
  intervalMs,
  minGapMs,
  run,
  onError = defaultPollBackoff,
  jitter = 0.1,
  immediate = true,
  lastRunAt: initialRunAt = -Infinity,
}: VisiblePollerOptions): VisiblePoller {
  let started = false;
  /** Changes on every start and stop, so a run from an earlier start cannot schedule anything. */
  let generation = 0;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRunAt = initialRunAt;
  /** An exhausted budget holds every trigger but now() until it resets. */
  let holdUntil = 0;
  let failures = 0;
  /** A run came due while the tab was hidden. */
  let due = false;
  /** now() during a run: run again right after it. */
  let again = false;

  const visible = () => document.visibilityState === 'visible';
  const spread = (ms: number) => ms * (1 + jitter * (Math.random() * 2 - 1));

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function schedule(delay: number) {
    clearTimer();
    timer = setTimeout(
      () => {
        timer = null;
        trigger('timer');
      },
      Math.max(0, delay),
    );
  }

  function trigger(kind: Trigger) {
    if (!started) return;
    if (controller) {
      if (kind === 'now') again = true;
      return;
    }
    if (!visible()) {
      // Hidden tabs never ask; the next visibilitychange runs what came due.
      due = true;
      return;
    }
    const at = Date.now();
    if (kind === 'visible' || kind === 'online') {
      if (at < holdUntil) {
        if (timer === null) schedule(holdUntil - at);
        return;
      }
      if (kind === 'visible' && !due && at - lastRunAt < minGapMs) return;
    }
    void execute(at);
  }

  async function execute(at: number) {
    const runGeneration = generation;
    clearTimer();
    due = false;
    again = false;
    lastRunAt = at;
    const current = new AbortController();
    controller = current;
    let next: number | null;
    try {
      await run(current.signal);
      failures = 0;
      holdUntil = 0;
      next = spread(intervalMs);
    } catch (error) {
      if (runGeneration !== generation) return;
      failures += 1;
      try {
        next = onError(error, failures);
      } catch {
        next = null;
      }
      holdUntil =
        next !== null && firestoreErrorCode(error) === 'resource-exhausted'
          ? Date.now() + next
          : 0;
    } finally {
      if (controller === current) controller = null;
    }
    if (runGeneration !== generation) return;
    if (again) trigger('now');
    else if (next !== null) schedule(next);
  }

  const onVisibility = () => {
    if (visible()) trigger('visible');
  };
  const onOnline = () => trigger('online');

  return {
    start() {
      if (started || typeof document === 'undefined') return;
      started = true;
      generation += 1;
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('online', onOnline);
      if (immediate) trigger('start');
      else schedule(spread(intervalMs));
    },
    stop() {
      if (!started) return;
      started = false;
      generation += 1;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      clearTimer();
      controller?.abort();
      controller = null;
      due = false;
      again = false;
      failures = 0;
      holdUntil = 0;
    },
    now() {
      trigger('now');
    },
  };
}
