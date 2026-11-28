/**
 * Runs before each contract test file (vitest.contract.config.ts): the browser stand-ins of
 * browser.ts in place of Firebase Auth and of a page's fetch. Every other module, the cloud
 * client, the pollers, the hooks and the parsers among them, is the real one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { closeAdmin, reportCost, spent } from './environment';
import {
  contractCloudContext,
  contractFetch,
  contractServices,
  sentCalls,
  signInAs,
  startedCalls,
} from './browser';

vi.mock('@/lib/firebase-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/firebase-client')>()),
  getFirebaseServices: () => contractServices(),
}));

// Only the signed-in user: the provider itself would need a real Firebase Auth instance.
vi.mock('@/components/cloud-sync-provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/cloud-sync-provider')>()),
  useOptionalCloudSync: () => contractCloudContext(),
  useCloudSync: () => contractCloudContext() ?? { user: null },
}));

beforeAll(() => {
  vi.stubGlobal('fetch', contractFetch);
});

// Each test sees the calls it made; the cost sums keep counting.
beforeEach(() => {
  sentCalls.length = 0;
  startedCalls.length = 0;
});

afterEach(() => {
  cleanup();
  signInAs(null);
  // Every answer says what it cost, or the sums the smoke script checks the cap with are short.
  expect(
    sentCalls
      .filter((call) => call.cost === null)
      .map((call) => `${call.method} ${call.path}`),
  ).toEqual([]);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await closeAdmin();
  reportCost(expect.getState().testPath ?? 'unknown');
  console.log(
    `[contract] ${spent.requests} /api/cloud calls, ${spent.reads} reads, ${spent.writes} writes counted`,
  );
});
