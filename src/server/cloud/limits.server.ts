import type { IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import { nextUsageReset, usageDay } from './day.server';
import { CloudError } from './errors.server';
import type { Usage } from './usage-ledger.server';

/**
 * Fairness and abuse brakes, not the cap: kept in memory per server instance (so only
 * approximate across instances) and free of Firestore operations. The cap is the usage ledger.
 */

export interface AccountMeterOptions {
  now?: () => Date;
  maxAccounts?: number;
  /** What a refusal says; the per-IP allowance of anonymous requests says ip-daily-limit. */
  reason?: string;
  message?: string;
}

/**
 * A daily allowance per key: an account's uid, or (for requests without one) the address the
 * IP limiter counts.
 */
export class AccountMeter {
  private readonly limits: Usage;
  private readonly now: () => Date;
  private readonly maxAccounts: number;
  private readonly reason: string;
  private readonly message: string;
  private day: string | null = null;
  /** Oldest use first, so the map can drop the longest-idle account when full. */
  private readonly usage = new Map<string, Usage>();

  constructor(
    limits: Usage,
    {
      now = () => new Date(),
      maxAccounts = 10_000,
      reason = 'account-daily-limit',
      message = 'This account used its cloud allowance for today',
    }: AccountMeterOptions = {},
  ) {
    this.limits = { ...limits };
    this.now = now;
    this.maxAccounts = maxAccounts;
    this.reason = reason;
    this.message = message;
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
      throw new CloudError('resource-exhausted', this.message, {
        reason: this.reason,
        retryAt: nextUsageReset(now).getTime(),
      });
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

/**
 * The wider network of an address, which the limiter counts by once it holds a window for every
 * address it can: an IPv6 /48 (one site's allocation), an IPv4 /24. Anything else is itself.
 */
export function rateLimitNetwork(ip: string) {
  const key = rateLimitKey(ip);
  if (isIPv4(key)) return `${key.split('.').slice(0, 3).join('.')}.0/24`;
  const v6 = /^([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):[0-9a-f]+::\/64$/.exec(key);
  return v6 ? `${v6[1]}::/48` : key;
}

interface RateWindow {
  start: number;
  count: number;
}

/** Live windows of one minute in insertion order, the oldest first. */
class WindowMap {
  private readonly windows = new Map<string, RateWindow>();

  constructor(private readonly maxEntries: number) {}

  get size() {
    return this.windows.size;
  }

  /**
   * The window `key` counts in this minute, or null when every entry is a live window of this
   * minute: windows of earlier minutes make room, a live one is never pushed out.
   */
  windowFor(key: string, start: number): RateWindow | null {
    const known = this.windows.get(key);
    if (known?.start === start) return known;
    if (known) this.windows.delete(key);
    else if (this.windows.size >= this.maxEntries) {
      // Re-inserted when a new window starts: everything before the first window of this
      // minute has ended.
      for (const [oldKey, old] of this.windows) {
        if (old.start === start) break;
        this.windows.delete(oldKey);
      }
      if (this.windows.size >= this.maxEntries) return null;
    }
    const window = { start, count: 0 };
    this.windows.set(key, window);
    return window;
  }
}

export class IpRateLimiter {
  private readonly perWindow: Record<RateBudget, number>;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly windows: WindowMap;
  /** By network, for addresses that arrive while every entry is a live window (see hit). */
  private readonly networks: WindowMap;
  /** The last resort, when every network entry is live too. */
  private readonly shared = new Map<RateBudget, RateWindow>();

  constructor(
    perWindow: Record<RateBudget, number>,
    {
      windowMs = 60_000,
      now = () => Date.now(),
      maxEntries = 10_000,
      maxNetworks = 1_000,
    } = {},
  ) {
    this.perWindow = { ...perWindow };
    this.windowMs = windowMs;
    this.now = now;
    this.windows = new WindowMap(maxEntries);
    this.networks = new WindowMap(maxNetworks);
  }

  /**
   * Counts one request from `ip` against `budget`, or refuses it until the window ends. Past
   * `maxEntries` addresses in one minute, a newcomer counts with its network instead, so a
   * flood of fresh addresses (a whole IPv6 range) shares the windows of its own networks and
   * neither resets anyone's count nor fills the minute for everyone else. Past `maxNetworks`
   * networks too, newcomers share one window.
   */
  hit(ip: string, budget: RateBudget) {
    const now = this.now();
    const start = now - (now % this.windowMs);
    const window =
      this.windows.windowFor(`${budget} ${rateLimitKey(ip)}`, start) ??
      this.networks.windowFor(`${budget} ${rateLimitNetwork(ip)}`, start) ??
      this.sharedWindow(budget, start);
    // Written so that a budget with no number refuses rather than allows.
    if (!(window.count < this.perWindow[budget])) {
      throw new CloudError('resource-exhausted', 'Too many requests; try again shortly', {
        reason: 'rate-limited',
        retryAt: start + this.windowMs,
      });
    }
    window.count += 1;
  }

  /** Addresses with a window of their own. */
  get size() {
    return this.windows.size;
  }

  private sharedWindow(budget: RateBudget, start: number) {
    const known = this.shared.get(budget);
    if (known?.start === start) return known;
    const fresh = { start, count: 0 };
    this.shared.set(budget, fresh);
    return fresh;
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
