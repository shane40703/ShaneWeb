import type { IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import { nextUsageReset, usageDay } from './day.server';
import { CloudError } from './errors.server';
import type { Usage } from './usage-ledger.server';

/**
 * Fairness and abuse brakes, not the cap: kept in memory per server instance (so only
 * approximate across instances) and free of Firestore operations. The cap is the usage ledger.
 */

export class AccountMeter {
  private readonly limits: Usage;
  private readonly now: () => Date;
  private readonly maxAccounts: number;
  private day: string | null = null;
  /** Oldest use first, so the map can drop the longest-idle account when full. */
  private readonly usage = new Map<string, Usage>();

  constructor(limits: Usage, { now = () => new Date(), maxAccounts = 10_000 } = {}) {
    this.limits = { ...limits };
    this.now = now;
    this.maxAccounts = maxAccounts;
  }

  private entry(uid: string, now: Date) {
    const day = usageDay(now);
    if (day !== this.day) {
      // Entries from earlier days are pruned all at once.
      this.day = day;
      this.usage.clear();
    }
    let used = this.usage.get(uid);
    if (used) this.usage.delete(uid);
    else used = { reads: 0, writes: 0 };
    this.usage.set(uid, used);
    while (this.usage.size > this.maxAccounts) {
      this.usage.delete(this.usage.keys().next().value!);
    }
    return used;
  }

  /** Charges an operation's upper bound before it runs, or refuses it for the rest of the day. */
  charge(uid: string, cost: Usage) {
    const now = this.now();
    const used = this.entry(uid, now);
    // Written so that a limit that is not a number refuses rather than allows.
    if (
      !(used.reads + cost.reads <= this.limits.reads) ||
      !(used.writes + cost.writes <= this.limits.writes)
    ) {
      throw new CloudError(
        'resource-exhausted',
        'This account used its cloud allowance for today',
        {
          reason: 'account-daily-limit',
          retryAt: nextUsageReset(now).getTime(),
        },
      );
    }
    used.reads += cost.reads;
    used.writes += cost.writes;
  }

  /** Gives back what the operation did not use. */
  settle(uid: string, reserved: Usage, actual: Usage) {
    const used = this.entry(uid, this.now());
    used.reads = Math.max(0, used.reads + actual.reads - reserved.reads);
    used.writes = Math.max(0, used.writes + actual.writes - reserved.writes);
  }

  usageOf(uid: string): Usage {
    const used = this.day === usageDay(this.now()) ? this.usage.get(uid) : undefined;
    return used ? { ...used } : { reads: 0, writes: 0 };
  }
}

export type RateBudget = 'anonymous' | 'authenticated';

/** The eight groups of an IPv6 address, written out in full; null when it is not one. */
function ipv6Groups(address: string) {
  if (!isIPv6(address)) return null;
  let canonical: string;
  try {
    // The URL parser writes every IPv6 address one way (lowercase, shortest, IPv4 tail as hex).
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = canonical.split('::');
  const groups = (part?: string) => (part ? part.split(':') : []);
  if (tail === undefined) return groups(head);
  const missing = 8 - groups(head).length - groups(tail).length;
  return [...groups(head), ...Array<string>(missing).fill('0'), ...groups(tail)];
}

/**
 * Whom a request counts against: an IPv4 address as it is, an IPv6 address by its /64 network,
 * since one subscriber holds a whole /64 and could take a fresh address for every request.
 */
export function rateLimitKey(ip: string) {
  const address = ip
    .trim()
    .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    .replace(/%.*$/, '')
    .replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
  if (isIPv4(address)) return address;
  const groups = ipv6Groups(address);
  if (!groups) return ip;
  // IPv4 clients of a dual-stack server arrive as ::ffff:a.b.c.d.
  if (groups.slice(0, 5).every((group) => group === '0') && groups[5] === 'ffff') {
    const low = groups.slice(6).map((group) => parseInt(group, 16));
    return [low[0] >> 8, low[0] & 255, low[1] >> 8, low[1] & 255].join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

export class IpRateLimiter {
  private readonly perWindow: Record<RateBudget, number>;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxEntries: number;
  /** Re-inserted when a new window starts, so the oldest windows come first. */
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    perWindow: Record<RateBudget, number>,
    { windowMs = 60_000, now = () => Date.now(), maxEntries = 10_000 } = {},
  ) {
    this.perWindow = { ...perWindow };
    this.windowMs = windowMs;
    this.now = now;
    this.maxEntries = maxEntries;
  }

  /** Counts one request from `ip` against `budget`, or refuses it until the window ends. */
  hit(ip: string, budget: RateBudget) {
    const now = this.now();
    const start = now - (now % this.windowMs);
    const key = `${budget} ${rateLimitKey(ip)}`;
    let window = this.windows.get(key);
    if (!window || window.start !== start) {
      this.windows.delete(key);
      window = { start, count: 0 };
      this.windows.set(key, window);
      while (this.windows.size > this.maxEntries) {
        this.windows.delete(this.windows.keys().next().value!);
      }
    }
    // Written so that a budget with no number refuses rather than allows.
    if (!(window.count < this.perWindow[budget])) {
      throw new CloudError('resource-exhausted', 'Too many requests; try again shortly', {
        reason: 'rate-limited',
        retryAt: start + this.windowMs,
      });
    }
    window.count += 1;
  }

  get size() {
    return this.windows.size;
  }
}

function firstHeader(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The client's address: Vercel overwrites x-forwarded-for with it, so the first entry is
 * trustworthy there. Capped in length so a forged header cannot grow the limiter's map keys.
 */
export function clientIp(request: Pick<IncomingMessage, 'headers' | 'socket'>) {
  const forwarded = firstHeader(request.headers['x-forwarded-for'])
    ?.split(',')[0]
    ?.trim();
  const real = firstHeader(request.headers['x-real-ip'])?.trim();
  return (forwarded || real || request.socket?.remoteAddress || 'unknown').slice(0, 64);
}
