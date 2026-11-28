import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createVisiblePoller,
  defaultPollBackoff,
  PAUSE_RECHECK_MS,
  type VisiblePollerOptions,
} from './cloud-poll';

const MINUTE = 60_000;
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

function goOnline() {
  window.dispatchEvent(new Event('online'));
}

/** Lets pending promise callbacks run without moving the clock. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
}

function poller(overrides: Partial<VisiblePollerOptions> = {}) {
  const run = vi.fn<VisiblePollerOptions['run']>(async () => {});
  const instance = createVisiblePoller({
    intervalMs: 5 * MINUTE,
    minGapMs: 30_000,
    run,
    ...overrides,
  });
  return { run: (overrides.run as typeof run | undefined) ?? run, instance };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter unless a test asks
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('visible-only poller', () => {
  it('runs on start and then every interval while the tab is visible', async () => {
    const { run, instance } = poller();
    instance.start();
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    instance.stop();
  });

  it('waits a first interval when not immediate, spread by the jitter', async () => {
    vi.mocked(Math.random).mockReturnValue(1); // +10 %
    const { run, instance } = poller({ immediate: false });
    instance.start();
    await vi.advanceTimersByTimeAsync(5.5 * MINUTE - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    vi.mocked(Math.random).mockReturnValue(0); // −10 %
    await vi.advanceTimersByTimeAsync(4.5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    instance.stop();
  });

  it('never runs hidden; coming back runs what came due, or anything after the minimum gap', async () => {
    const { run, instance } = poller();
    instance.start();
    await settle();
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(2);

    // Back within 30 s of the last run: nothing; after 30 s: a run.
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(25_000);
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(3);
    instance.stop();
  });

  it('starts hidden without running, and runs when the tab first shows', async () => {
    visibility = 'hidden';
    const { run, instance } = poller();
    instance.start();
    await settle();
    expect(run).not.toHaveBeenCalled();
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    instance.stop();
  });

  it("counts the caller's own last run toward the minimum gap", async () => {
    const { run, instance } = poller({ immediate: false, lastRunAt: Date.now() });
    instance.start();
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility('visible');
    await settle();
    expect(run).not.toHaveBeenCalled();
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(20_000);
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    instance.stop();
  });

  it('runs when the browser goes online', async () => {
    const { run, instance } = poller();
    instance.start();
    await settle();
    goOnline();
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    instance.stop();
  });

  it('never overlaps runs; now() during a run runs once more right after it', async () => {
    let finish!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { instance } = poller({ run });
    instance.start();
    await settle();
    goOnline();
    setVisibility('visible');
    instance.now();
    instance.now();
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    finish();
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    instance.stop();
  });

  it('backs off after failures as onError says, and resets after a success', async () => {
    const run = vi
      .fn<VisiblePollerOptions['run']>()
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'));
    run.mockResolvedValue(undefined);
    const onError = vi.fn((_error: unknown, failures: number) => failures * 1_000);
    const { instance } = poller({ run, onError });
    instance.start();
    await settle();
    expect(onError).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'a' }),
      1,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onError).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'b' }),
      2,
    );
    await vi.advanceTimersByTimeAsync(1_999);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    // Success: back to the regular interval.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run).toHaveBeenCalledTimes(4);
    instance.stop();
  });

  it('waits for online or the tab coming back after a permanent failure', async () => {
    const run = vi
      .fn<VisiblePollerOptions['run']>()
      .mockRejectedValue({ code: 'permission-denied' });
    const { instance } = poller({ run });
    instance.start();
    await settle();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    goOnline();
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(31_000);
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(3);
    instance.stop();
  });

  it('holds every trigger but now() for a spent budget, asking again within half an hour', async () => {
    const retryAt = Date.now() + 3 * 60 * MINUTE;
    vi.mocked(Math.random).mockReturnValue(0);
    const run = vi
      .fn<VisiblePollerOptions['run']>()
      .mockRejectedValueOnce({
        code: 'resource-exhausted',
        reason: 'daily-budget',
        retryAt,
      })
      .mockResolvedValue(undefined);
    const { instance } = poller({ run });
    instance.start();
    await settle();
    goOnline();
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(MINUTE);
    setVisibility('visible');
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
    // Hours before the reset: the owner may have lifted the pause or raised the limit.
    await vi.advanceTimersByTimeAsync(PAUSE_RECHECK_MS - MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(Date.now()).toBeLessThan(retryAt);
    instance.stop();

    // now() is a person asking: it goes through.
    run.mockRejectedValueOnce({
      code: 'resource-exhausted',
      reason: 'daily-budget',
      retryAt: Date.now() + 3_600_000,
    });
    instance.start();
    await settle();
    instance.now();
    await settle();
    expect(run).toHaveBeenCalledTimes(4);
    instance.stop();
  });

  it('stop() aborts the run in flight, clears timers and ignores its late result', async () => {
    let signal: AbortSignal | undefined;
    let fail!: (error: unknown) => void;
    const run = vi.fn(
      (given: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal = given;
          fail = reject;
        }),
    );
    const onError = vi.fn(() => 1_000);
    const { instance } = poller({ run, onError });
    instance.start();
    await settle();
    instance.stop();
    expect(signal?.aborted).toBe(true);
    fail(new DOMException('Aborted', 'AbortError'));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    goOnline();
    setVisibility('visible');
    await settle();
    expect(onError).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('default poll backoff', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');

  it('waits 1 minute doubling to 30 for passing failures', () => {
    const waits = [1, 2, 3, 4, 5, 6, 7].map(
      (failures) => defaultPollBackoff({ code: 'unavailable' }, failures, now)! / MINUTE,
    );
    expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30]);
    expect(defaultPollBackoff(new Error('no code'), 1, now)).toBe(MINUTE);
    expect(defaultPollBackoff({ code: 'deadline-exceeded' }, 1, now)).toBe(MINUTE);
  });

  it('waits until retryAt for a spent budget, half an hour at most, else 5 minutes doubling', () => {
    vi.mocked(Math.random).mockReturnValue(0);
    expect(
      defaultPollBackoff(
        { code: 'resource-exhausted', retryAt: now + 4 * 3_600_000 },
        1,
        now,
      ),
    ).toBe(PAUSE_RECHECK_MS);
    expect(
      defaultPollBackoff(
        { code: 'resource-exhausted', retryAt: now + 20 * MINUTE },
        1,
        now,
      ),
    ).toBe(20 * MINUTE);
    vi.mocked(Math.random).mockReturnValue(1);
    // Spread by at most a tenth of the wait, never more than a minute.
    expect(
      defaultPollBackoff(
        { code: 'resource-exhausted', retryAt: now + 4 * 3_600_000 },
        1,
        now,
      ),
    ).toBe(PAUSE_RECHECK_MS + MINUTE);
    expect(
      defaultPollBackoff({ code: 'resource-exhausted', retryAt: now + 10_000 }, 1, now),
    ).toBe(11_000);
    expect(defaultPollBackoff({ code: 'resource-exhausted' }, 1, now)).toBe(5 * MINUTE);
    expect(
      defaultPollBackoff({ code: 'resource-exhausted', retryAt: now - 1 }, 2, now),
    ).toBe(10 * MINUTE);
  });

  it('gives up until an event for permanent problems', () => {
    for (const code of [
      'permission-denied',
      'unauthenticated',
      'failed-precondition',
      'invalid-argument',
      'not-found',
    ]) {
      expect(defaultPollBackoff({ code }, 1, now)).toBeNull();
    }
  });
});
