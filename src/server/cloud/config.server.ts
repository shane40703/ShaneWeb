import type { Usage } from './usage-ledger.server';

export type CloudEnv = Readonly<Record<string, string | undefined>>;

export interface CloudConfig {
  /** The whole site's daily cap on granted Firestore reads and writes (deletes count as writes). */
  dailyLimit: Usage;
  /** Per account per server instance per Pacific day. */
  accountDailyLimit: Usage;
  /** Requests without an account, per IP (an IPv6 /64) per server instance per Pacific day. */
  ipDailyLimit: Usage;
  /** Requests per IP per minute per server instance. */
  ipPerMinute: { anonymous: number; authenticated: number };
}

export const CLOUD_CONFIG_DEFAULTS: CloudConfig = {
  dailyLimit: { reads: 500_000, writes: 100_000 },
  accountDailyLimit: { reads: 20_000, writes: 5_000 },
  ipDailyLimit: { reads: 20_000, writes: 2_000 },
  ipPerMinute: { anonymous: 120, authenticated: 600 },
};

/**
 * A non-negative integer, or the default for anything else (blank, negative, 1.5, 1e5).
 * 0 is kept: it allows nothing, a kill switch by redeploy.
 */
function count(env: CloudEnv, name: string, fallback: number) {
  const raw = env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

export function readCloudConfig(env: CloudEnv = process.env): CloudConfig {
  const defaults = CLOUD_CONFIG_DEFAULTS;
  return {
    dailyLimit: {
      reads: count(env, 'CLOUD_DAILY_READ_LIMIT', defaults.dailyLimit.reads),
      writes: count(env, 'CLOUD_DAILY_WRITE_LIMIT', defaults.dailyLimit.writes),
    },
    accountDailyLimit: {
      reads: count(
        env,
        'CLOUD_ACCOUNT_DAILY_READ_LIMIT',
        defaults.accountDailyLimit.reads,
      ),
      writes: count(
        env,
        'CLOUD_ACCOUNT_DAILY_WRITE_LIMIT',
        defaults.accountDailyLimit.writes,
      ),
    },
    ipDailyLimit: {
      reads: count(env, 'CLOUD_IP_DAILY_READ_LIMIT', defaults.ipDailyLimit.reads),
      writes: count(env, 'CLOUD_IP_DAILY_WRITE_LIMIT', defaults.ipDailyLimit.writes),
    },
    ipPerMinute: {
      anonymous: count(env, 'CLOUD_IP_ANON_PER_MINUTE', defaults.ipPerMinute.anonymous),
      authenticated: count(
        env,
        'CLOUD_IP_AUTH_PER_MINUTE',
        defaults.ipPerMinute.authenticated,
      ),
    },
  };
}
