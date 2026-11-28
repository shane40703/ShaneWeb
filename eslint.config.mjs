import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

const serverOnly =
  'Server-only: firebase-admin, @vercel/functions and src/server/cloud may be imported only from src/server/**, src/pages/api/** or scripts/**, so they never reach the browser bundle.';
// The same modules as the import patterns below, for import() and require().
const serverOnlySource =
  '/^(firebase-admin|@vercel\\/functions)(\\/|$)|(^|\\/)server\\/cloud(\\/|$)/';
const unmetered =
  'Unmetered Firestore access: read and write through ctx.fs (src/server/cloud/metered.server.ts), which counts every billed operation against the daily cap. Offsets bill every skipped document, so page with cursors.';

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  {
    files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    ignores: ['src/server/**', 'src/pages/api/**', 'scripts/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '^(firebase-admin|@vercel/functions)(/|$)', message: serverOnly },
            // '@/server/cloud/…' as well as relative paths into it.
            { regex: '(^|/)server/cloud(/|$)', message: serverOnly },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: `ImportExpression[source.value=${serverOnlySource}]`,
          message: serverOnly,
        },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=${serverOnlySource}]`,
          message: serverOnly,
        },
      ],
    },
  },
  {
    // Feature code under /api/cloud reaches Firestore only through the metered helpers.
    files: ['src/server/cloud/**/*.ts', 'src/pages/api/cloud/**/*.ts'],
    ignores: [
      'src/server/cloud/metered.server.ts',
      'src/server/cloud/usage-ledger.server.ts',
      'src/server/cloud/testing.ts',
      'src/server/cloud/**/*.test.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        // ref.get(), query.get(), query.count().get(): metered by ctx.fs.getDoc/query/count.
        {
          selector: "CallExpression[callee.property.name='get'][arguments.length=0]",
          message: unmetered,
        },
        // db.getAll(a, b) or (...refs); a metered transaction's getAll takes one array.
        {
          selector:
            "CallExpression[callee.property.name='getAll']:matches([arguments.length>1], [arguments.0.type='SpreadElement'])",
          message: unmetered,
        },
        {
          selector:
            'CallExpression[callee.property.name=/^(runTransaction|batch|bulkWriter|listDocuments|listCollections|onSnapshot|stream|recursiveDelete|offset)$/]',
          message: unmetered,
        },
      ],
    },
  },
  globalIgnores([
    '.next/**',
    'coverage/**',
    'playwright-report/**',
    'test-results/**',
    'storybook-static/**',
    'todo/new_ui/**',
  ]),
]);
