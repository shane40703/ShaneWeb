// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  AccountMeter,
  clientIp,
  IpRateLimiter,
  rateLimitKey,
  rateLimitNetwork,
} from './limits.server';

function clock(iso: string) {
  let now = new Date(iso).getTime();
  return {
    now: () => new Date(now),
    ms: () => now,
    set(next: string) {
      now = new Date(next).getTime();
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('per-account daily meter', () => {
  it('charges upper bounds, refunds the unused part and refuses past the allowance', () => {
    const time = clock('2026-11-28T12:00:00Z');
    const meter = new AccountMeter({ reads: 100, writes: 10 }, { now: time.now });
    meter.charge('a', { reads: 60, writes: 2 });
    meter.settle('a', { reads: 60, writes: 2 }, { reads: 5, writes: 1 });
    expect(meter.usageOf('a')).toEqual({ reads: 5, writes: 1 });
    meter.charge('a', { reads: 95, writes: 9 });
    let error: unknown;
    try {
      meter.charge('a', { reads: 1, writes: 0 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'resource-exhausted',
      reason: 'account-daily-limit',
      httpStatus: 429,
      retryAt: new Date('2026-11-29T08:00:00Z').getTime(),
    });
    // The refused charge was not added, and other accounts are unaffected.
    expect(meter.usageOf('a')).toEqual({ reads: 100, writes: 10 });
    expect(() => meter.charge('b', { reads: 100, writes: 10 })).not.toThrow();
  });

  it('starts every account afresh on the next Pacific day', () => {
    const time = clock('2026-11-29T07:59:00Z');
    const meter = new AccountMeter({ reads: 10, writes: 1 }, { now: time.now });
    meter.charge('a', { reads: 10, writes: 1 });
    expect(() => meter.charge('a', { reads: 1, writes: 0 })).toThrow();
    time.set('2026-11-29T08:00:00Z');
    expect(meter.usageOf('a')).toEqual({ reads: 0, writes: 0 });
    expect(() => meter.charge('a', { reads: 10, writes: 1 })).not.toThrow();
    // A settle of yesterday's charge cannot make today's usage negative.
    meter.settle('b', { reads: 10, writes: 1 }, { reads: 0, writes: 0 });
    expect(meter.usageOf('b')).toEqual({ reads: 0, writes: 0 });
  });

  it('keeps 0 as "nothing allowed" and stays small by dropping the longest-idle accounts', () => {
    const time = clock('2026-11-28T12:00:00Z');
    expect(() =>
      new AccountMeter({ reads: 0, writes: 0 }, { now: time.now }).charge('a', {
        reads: 1,
        writes: 0,
      }),
    ).toThrow();
    const meter = new AccountMeter(
      { reads: 100, writes: 10 },
      { now: time.now, maxAccounts: 2 },
    );
    meter.charge('a', { reads: 1, writes: 0 });
    meter.charge('b', { reads: 1, writes: 0 });
    meter.charge('a', { reads: 1, writes: 0 }); // a is now the most recent
    meter.charge('c', { reads: 1, writes: 0 });
    expect(meter.usageOf('a')).toEqual({ reads: 2, writes: 0 });
    expect(meter.usageOf('b')).toEqual({ reads: 0, writes: 0 });
    expect(meter.usageOf('c')).toEqual({ reads: 1, writes: 0 });
  });
});

describe('per-IP rate limiter', () => {
  it('allows a fixed number per window and budget, then refuses until the window ends', () => {
    const time = clock('2026-11-28T12:00:10Z');
    const limiter = new IpRateLimiter(
      { anonymous: 2, authenticated: 3 },
      { now: time.ms },
    );
    limiter.hit('1.1.1.1', 'anonymous');
    limiter.hit('1.1.1.1', 'anonymous');
    let error: unknown;
    try {
      limiter.hit('1.1.1.1', 'anonymous');
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'resource-exhausted',
      reason: 'rate-limited',
      httpStatus: 429,
      retryAt: new Date('2026-11-28T12:01:00Z').getTime(),
    });
    // Separate budgets and separate addresses.
    for (let index = 0; index < 3; index += 1) limiter.hit('1.1.1.1', 'authenticated');
    expect(() => limiter.hit('1.1.1.1', 'authenticated')).toThrow();
    expect(() => limiter.hit('2.2.2.2', 'anonymous')).not.toThrow();
    time.set('2026-11-28T12:01:00Z');
    expect(() => limiter.hit('1.1.1.1', 'anonymous')).not.toThrow();
  });

  it('counts an IPv6 client by its /64, so new addresses inside it do not help', () => {
    const limiter = new IpRateLimiter({ anonymous: 2, authenticated: 2 });
    limiter.hit('2001:db8:1:2::1', 'anonymous');
    limiter.hit('2001:DB8:1:2:aaaa:bbbb:cccc:9', 'anonymous');
    expect(() => limiter.hit('2001:db8:1:2:ffff:ffff:ffff:ffff', 'anonymous')).toThrow(
      expect.objectContaining({ reason: 'rate-limited' }),
    );
    expect(() => limiter.hit('2001:db8:1:3::1', 'anonymous')).not.toThrow();
    // IPv4 stays per address, also when it arrives mapped into IPv6.
    limiter.hit('198.51.100.7', 'anonymous');
    limiter.hit('::ffff:198.51.100.7', 'anonymous');
    expect(() => limiter.hit('198.51.100.7', 'anonymous')).toThrow();
    expect(() => limiter.hit('198.51.100.8', 'anonymous')).not.toThrow();
  });

  it('keys addresses by network without merging unrelated ones', () => {
    expect(rateLimitKey('203.0.113.9')).toBe('203.0.113.9');
    expect(rateLimitKey('203.0.113.9:4711')).toBe('203.0.113.9');
    expect(rateLimitKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(rateLimitKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:db8::1:0:0:1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('[2001:db8:1:2::9]:443')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(rateLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitKey('unknown')).toBe('unknown');
    expect(rateLimitKey('1.2.3.999')).toBe('1.2.3.999');
  });

  it('keeps its map bounded without pushing out live windows: newcomers count by network', () => {
    const time = clock('2026-11-28T12:00:00Z');
    const limiter = new IpRateLimiter(
      { anonymous: 1, authenticated: 1 },
      { now: time.ms, maxEntries: 3, maxNetworks: 2 },
    );
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      limiter.hit(ip, 'anonymous');
    }
    // More addresses than the map holds in one minute: a newcomer counts with its network
    // (IPv6 /48), so rotating through a range's addresses resets no one's count…
    expect(() => limiter.hit('2001:db8:1:1::1', 'anonymous')).not.toThrow();
    expect(() => limiter.hit('2001:db8:1:2::1', 'anonymous')).toThrow(
      expect.objectContaining({ reason: 'rate-limited' }),
    );
    // …and fills only that network's window: a newcomer from elsewhere still gets through.
    expect(() => limiter.hit('203.0.113.9', 'anonymous')).not.toThrow();
    // Past the networks it can hold as well, the rest share one window.
    expect(() => limiter.hit('192.0.2.1', 'anonymous')).not.toThrow();
    expect(() => limiter.hit('100.64.0.1', 'anonymous')).toThrow();
    // A live window of its own is never pushed out.
    expect(() => limiter.hit('198.51.100.1', 'anonymous')).toThrow();
    expect(limiter.size).toBe(3);
    // Windows that ended make room for new addresses.
    time.advance(60_000);
    for (const ip of ['2001:db8:1:1::1', '2001:db8:1:2::1', '203.0.113.9']) {
      expect(() => limiter.hit(ip, 'anonymous'), ip).not.toThrow();
    }
    expect(limiter.size).toBe(3);
    expect(() => limiter.hit('198.51.100.1', 'anonymous')).not.toThrow();
    expect(() => limiter.hit('198.51.100.2', 'anonymous')).toThrow();
  });

  it('names the network a flood of fresh addresses counts by', () => {
    expect(rateLimitNetwork('203.0.113.9')).toBe('203.0.113.0/24');
    expect(rateLimitNetwork('::ffff:203.0.113.9')).toBe('203.0.113.0/24');
    expect(rateLimitNetwork('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1::/48');
    expect(rateLimitNetwork('2001:db8::1')).toBe('2001:db8:0::/48');
    expect(rateLimitNetwork('unknown')).toBe('unknown');
  });

  it('can say why a per-IP allowance refused, for requests without an account', () => {
    const meter = new AccountMeter(
      { reads: 1, writes: 0 },
      { reason: 'ip-daily-limit', message: 'This address used its cloud allowance' },
    );
    expect(() => meter.charge('ip 1.2.3.4', { reads: 2, writes: 0 })).toThrow(
      expect.objectContaining({ reason: 'ip-daily-limit', httpStatus: 429 }),
    );
  });

  it('refuses a budget it has no number for', () => {
    const limiter = new IpRateLimiter({ anonymous: 5 } as never);
    expect(() => limiter.hit('a', 'authenticated')).toThrow(
      expect.objectContaining({ reason: 'rate-limited' }),
    );
    const meter = new AccountMeter({ reads: Number.NaN, writes: 1 });
    expect(() => meter.charge('a', { reads: 0, writes: 0 })).toThrow(
      expect.objectContaining({ reason: 'account-daily-limit' }),
    );
  });

  it('treats 0 as "no requests"', () => {
    const limiter = new IpRateLimiter({ anonymous: 0, authenticated: 0 });
    expect(() => limiter.hit('a', 'anonymous')).toThrow();
  });
});

describe('client address', () => {
  const request = (headers: Record<string, string | string[]>, remoteAddress?: string) =>
    ({ headers, socket: { remoteAddress } }) as never;

  it('prefers the first x-forwarded-for entry, then x-real-ip, then the socket', () => {
    expect(
      clientIp(
        request(
          { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'x-real-ip': '1.2.3.4' },
          '127.0.0.1',
        ),
      ),
    ).toBe('203.0.113.9');
    expect(clientIp(request({ 'x-forwarded-for': ['198.51.100.2', '10.0.0.1'] }))).toBe(
      '198.51.100.2',
    );
    expect(clientIp(request({ 'x-real-ip': ' 1.2.3.4 ' }, '127.0.0.1'))).toBe('1.2.3.4');
    expect(clientIp(request({}, '::1'))).toBe('::1');
    expect(clientIp(request({ 'x-forwarded-for': ' ' }))).toBe('unknown');
    expect(clientIp(request({ 'x-forwarded-for': 'x'.repeat(500) }))).toHaveLength(64);
  });
});
