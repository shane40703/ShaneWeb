/**
 * The usage day follows Firestore's free quota, which resets at midnight Pacific time
 * (16:00 in Taiwan in winter, 15:00 in summer), so the ledger and the bill count the same day.
 */
export const USAGE_TIME_ZONE = 'America/Los_Angeles';

const wallClock = new Intl.DateTimeFormat('en-US', {
  timeZone: USAGE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function pacificWallClock(instant: number): WallClock {
  const parts: Partial<Record<keyof WallClock, number>> = {};
  for (const part of wallClock.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') parts[part.type as keyof WallClock] = Number(part.value);
  }
  return parts as WallClock;
}

/** The wall-clock reading of `instant`, written as if that reading were UTC. */
function wallClockAsUtc(instant: number) {
  const { year, month, day, hour, minute, second } = pacificWallClock(instant);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** The instant of 00:00 Pacific on a calendar date. DST changes at 02:00, so it always exists once. */
function pacificMidnight(year: number, monthIndex: number, day: number) {
  const target = Date.UTC(year, monthIndex, day);
  let instant = target + 8 * 3_600_000; // a PST guess; one correction fixes PDT
  for (let step = 0; step < 3; step += 1) {
    const drift = wallClockAsUtc(instant) - target;
    if (drift === 0) break;
    instant -= drift;
  }
  return instant;
}

/** YYYY-MM-DD of `now` in Pacific time: the id of the day's usage ledger document. */
export function usageDay(now: Date) {
  const { year, month, day } = pacificWallClock(now.getTime());
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The next Pacific midnight after `now`, as an absolute instant (days have 23 or 25 hours at DST). */
export function nextUsageReset(now: Date) {
  const { year, month, day } = pacificWallClock(now.getTime());
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1));
  return new Date(
    pacificMidnight(
      tomorrow.getUTCFullYear(),
      tomorrow.getUTCMonth(),
      tomorrow.getUTCDate(),
    ),
  );
}
