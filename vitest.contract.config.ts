import { configDefaults, defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

/**
 * The browser-to-server contract test in scripts/contract: the browser's own /api/cloud request
 * code against the real routes of a running Next server and the emulators. Only
 * scripts/test-api-smoke.ts runs it (npm run test:api-smoke), with the server it started; the
 * plain `npx vitest run` never picks it up, since its tests live outside src/.
 * CONTRACT_PHASE=budget-spent runs the one file that needs the day's writes spent first.
 */
const BUDGET_SPENT = 'scripts/contract/budget-spent.test.tsx';
const budgetSpent = process.env.CONTRACT_PHASE?.trim() === 'budget-spent';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    // The page comes from the server it calls, as it does on the site.
    environmentOptions: {
      jsdom: { url: process.env.CONTRACT_ORIGIN?.trim() || 'http://127.0.0.1/' },
    },
    setupFiles: ['./src/test/setup.ts', './scripts/contract/setup.ts'],
    include: budgetSpent ? [BUDGET_SPENT] : ['scripts/contract/**/*.test.{ts,tsx}'],
    exclude: budgetSpent
      ? configDefaults.exclude
      : [...configDefaults.exclude, BUDGET_SPENT],
    // One server and one day's ledger: the files and tests run one after another.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // A site with Firebase configured, as production is: every gate before /api/cloud opens.
    // The values reach nothing (getFirebaseServices is replaced in the test).
    env: {
      NEXT_PUBLIC_FIREBASE_API_KEY: 'demo-api-key',
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'demo-shane-smoke.firebaseapp.com',
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-shane-smoke',
      NEXT_PUBLIC_FIREBASE_APP_ID: 'demo-app-id',
      // The Admin SDK reading back from the emulator needs no Google metadata server.
      METADATA_SERVER_DETECTION: 'none',
    },
  },
});
