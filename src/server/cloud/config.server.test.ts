// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CLOUD_CONFIG_DEFAULTS, readCloudConfig } from './config.server';

describe('cloud limits from the environment', () => {
  it('uses the defaults when nothing is set', () => {
    expect(readCloudConfig({})).toEqual({
      dailyLimit: { reads: 500_000, writes: 100_000 },
      accountDailyLimit: { reads: 20_000, writes: 5_000 },
      ipDailyLimit: { reads: 20_000, writes: 2_000 },
      ipPerMinute: { anonymous: 120, authenticated: 600 },
    });
    expect(readCloudConfig({})).toEqual(CLOUD_CONFIG_DEFAULTS);
  });

  it('reads every variable, trimmed', () => {
    expect(
      readCloudConfig({
        CLOUD_DAILY_READ_LIMIT: ' 1000 ',
        CLOUD_DAILY_WRITE_LIMIT: '200',
        CLOUD_ACCOUNT_DAILY_READ_LIMIT: '30',
        CLOUD_ACCOUNT_DAILY_WRITE_LIMIT: '4',
        CLOUD_IP_DAILY_READ_LIMIT: '70',
        CLOUD_IP_DAILY_WRITE_LIMIT: '8',
        CLOUD_IP_ANON_PER_MINUTE: '5',
        CLOUD_IP_AUTH_PER_MINUTE: '6',
      }),
    ).toEqual({
      dailyLimit: { reads: 1000, writes: 200 },
      accountDailyLimit: { reads: 30, writes: 4 },
      ipDailyLimit: { reads: 70, writes: 8 },
      ipPerMinute: { anonymous: 5, authenticated: 6 },
    });
  });

  it('keeps 0 as a kill switch', () => {
    const config = readCloudConfig({
      CLOUD_DAILY_READ_LIMIT: '0',
      CLOUD_DAILY_WRITE_LIMIT: '0',
    });
    expect(config.dailyLimit).toEqual({ reads: 0, writes: 0 });
  });

  it.each(['', ' ', '-1', '1.5', '1e5', 'abc', '0x10', '12abc', '99999999999999999999'])(
    'falls back to the default for %j',
    (value) => {
      expect(readCloudConfig({ CLOUD_DAILY_READ_LIMIT: value }).dailyLimit.reads).toBe(
        500_000,
      );
    },
  );
});
