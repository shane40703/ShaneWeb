// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { nextUsageReset, usageDay } from './day.server';

const at = (iso: string) => new Date(iso);

describe('Pacific usage day', () => {
  it('names the Pacific calendar day, which starts at 16:00 Taiwan time in winter', () => {
    expect(usageDay(at('2026-11-28T07:59:59.999Z'))).toBe('2026-11-27');
    expect(usageDay(at('2026-11-28T08:00:00.000Z'))).toBe('2026-11-28');
    // 15:00 in Taiwan during Pacific daylight time.
    expect(usageDay(at('2026-07-01T06:59:59Z'))).toBe('2026-06-30');
    expect(usageDay(at('2026-07-01T07:00:00Z'))).toBe('2026-07-01');
    expect(usageDay(at('2027-01-01T07:30:00Z'))).toBe('2026-12-31');
  });

  it('resets at the next Pacific midnight, also exactly at midnight', () => {
    expect(nextUsageReset(at('2026-11-28T08:00:00Z')).toISOString()).toBe(
      '2026-11-29T08:00:00.000Z',
    );
    expect(nextUsageReset(at('2026-11-29T07:59:59.999Z')).toISOString()).toBe(
      '2026-11-29T08:00:00.000Z',
    );
    expect(nextUsageReset(at('2026-12-31T20:00:00Z')).toISOString()).toBe(
      '2027-01-01T08:00:00.000Z',
    );
  });

  it('keeps midnight right across the spring change of 2026-03-08 (a 23-hour day)', () => {
    // 2026-03-07 12:00 PST, then 2026-03-08 12:00 PDT.
    expect(nextUsageReset(at('2026-03-07T20:00:00Z')).toISOString()).toBe(
      '2026-03-08T08:00:00.000Z',
    );
    expect(usageDay(at('2026-03-08T08:00:00Z'))).toBe('2026-03-08');
    expect(nextUsageReset(at('2026-03-08T19:00:00Z')).toISOString()).toBe(
      '2026-03-09T07:00:00.000Z',
    );
    // 01:59 PST and 03:00 PDT on the changeover morning are the same day.
    expect(usageDay(at('2026-03-08T09:59:00Z'))).toBe('2026-03-08');
    expect(usageDay(at('2026-03-08T10:00:00Z'))).toBe('2026-03-08');
    const length =
      nextUsageReset(at('2026-03-08T08:00:00Z')).getTime() -
      at('2026-03-08T08:00:00Z').getTime();
    expect(length).toBe(23 * 3_600_000);
  });

  it('keeps midnight right across the autumn change of 2026-11-01 (a 25-hour day)', () => {
    expect(nextUsageReset(at('2026-10-31T19:00:00Z')).toISOString()).toBe(
      '2026-11-01T07:00:00.000Z',
    );
    expect(usageDay(at('2026-11-01T07:00:00Z'))).toBe('2026-11-01');
    // 01:30 happens twice that morning, once in PDT and once in PST.
    expect(usageDay(at('2026-11-01T08:30:00Z'))).toBe('2026-11-01');
    expect(usageDay(at('2026-11-01T09:30:00Z'))).toBe('2026-11-01');
    expect(nextUsageReset(at('2026-11-01T20:00:00Z')).toISOString()).toBe(
      '2026-11-02T08:00:00.000Z',
    );
    expect(usageDay(at('2026-11-02T07:59:59Z'))).toBe('2026-11-01');
    const length =
      nextUsageReset(at('2026-11-01T07:00:00Z')).getTime() -
      at('2026-11-01T07:00:00Z').getTime();
    expect(length).toBe(25 * 3_600_000);
  });
});
