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
const outsideCloud =
  'Firestore stays in src/server/cloud and src/pages/api/cloud, where every operation goes through ctx.fs (src/server/cloud/metered.server.ts) and counts against the daily cap.';
// firebase-admin's Firestore entry points and the Google Cloud client underneath them.
const serverFirestoreImport = {
  regex: '^(?:firebase-admin(?:/firestore)?|@google-cloud/firestore(?:/.*)?)$',
  message: outsideCloud,
};
const serverFirestoreSource =
  '/^(?:firebase-admin(?:\\/firestore)?|@google-cloud\\/firestore(?:\\/.*)?)$/';
// src/server/cloud hands out the unmetered Admin SDK db too, so other server code imports
// nothing from a folder named cloud: '@/server/cloud/…', './cloud/…' and '../cloud/…' alike.
const cloudFolderImport = { regex: '(^|/)cloud(/|$)', message: outsideCloud };
const cloudFolderSource = '/(^|\\/)cloud(\\/|$)/';
// Writes on a reference itself, which the metered writers take as their first argument:
// ref.set({…}), ref.update({…}), ref.create(data), ref.delete(), collection.add({…}), and on
// one built in place, db.doc(path).set(data, options) or db.collection(path).add(data).
const rawWrites = [
  "[callee.property.name=/^(set|update|create|add)$/][arguments.0.type='ObjectExpression']",
  '[callee.property.name=/^(set|create)$/][arguments.length=1]',
  "[callee.property.name='delete'][arguments.length=0]",
  "[callee.property.name=/^(set|update|create|delete)$/][callee.object.callee.property.name='doc']",
  "[callee.property.name='add'][callee.object.callee.property.name='collection']",
];
const clientDataSdk =
  'No Firestore or Storage client SDK outside scripts/: the browser reaches Firestore only through /api/cloud (src/lib/cloud-api.ts), the server through firebase-admin (ctx.fs), and the rules refuse every client. Storage is no longer used.';
// firebase/firestore, firebase/storage, their /lite and compat builds and the @firebase packages.
const clientDataSdkImport = {
  regex: '^(?:firebase/(?:compat/)?|@firebase/)(?:firestore|storage)(?:[/-]|$)',
  message: clientDataSdk,
};
const clientDataSdkSource =
  '/^(?:firebase\\/(?:compat\\/)?|@firebase\\/)(?:firestore|storage)(?:[\\/-]|$)/';
// Flat config replaces a rule's options per file instead of merging them, so every block that
// sets no-restricted-syntax repeats these.
const clientDataSdkSyntax = [
  {
    selector: `ImportExpression[source.value=${clientDataSdkSource}]`,
    message: clientDataSdk,
  },
  {
    selector: `CallExpression[callee.name='require'][arguments.0.value=${clientDataSdkSource}]`,
    message: clientDataSdk,
  },
];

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
            clientDataSdkImport,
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
        ...clientDataSdkSyntax,
      ],
    },
  },
  {
    // The server uses firebase-admin; the emulator scripts under scripts/ may use the client SDK.
    files: [
      'src/server/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
      'src/pages/api/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    ],
    rules: {
      'no-restricted-imports': ['error', { patterns: [clientDataSdkImport] }],
      'no-restricted-syntax': ['error', ...clientDataSdkSyntax],
    },
  },
  {
    // The rest of the server (admin routes, the question bank) never opens Firestore itself:
    // the metering below covers only the cloud folders.
    files: [
      'src/server/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
      'src/pages/api/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    ],
    ignores: ['src/server/cloud/**', 'src/pages/api/cloud/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [clientDataSdkImport, serverFirestoreImport, cloudFolderImport] },
      ],
      'no-restricted-syntax': [
        'error',
        ...clientDataSdkSyntax,
        ...[serverFirestoreSource, cloudFolderSource].flatMap((source) => [
          {
            selector: `ImportExpression[source.value=${source}]`,
            message: outsideCloud,
          },
          {
            selector: `CallExpression[callee.name='require'][arguments.0.value=${source}]`,
            message: outsideCloud,
          },
        ]),
      ],
    },
  },
  {
    // Feature code under /api/cloud reaches Firestore only through the metered helpers. Lint
    // sees no types, so this catches the usual bypasses, not all: a reference kept in a
    // variable can still call set(data, options) or update(data) unseen.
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
        // db.getAll(a, b) or (...refs); a metered transaction's getAll takes one array (and a
        // size), which the SDK's own getAll never takes.
        {
          selector:
            "CallExpression[callee.property.name='getAll']:matches([arguments.length>1]:not([arguments.0.type='ArrayExpression']), [arguments.0.type='SpreadElement'])",
          message: unmetered,
        },
        {
          selector:
            'CallExpression[callee.property.name=/^(runTransaction|batch|bulkWriter|listDocuments|listCollections|onSnapshot|stream|recursiveDelete|offset)$/]',
          message: unmetered,
        },
        {
          selector: `CallExpression:matches(${rawWrites.join(', ')}):not([callee.object.name='Object'])`,
          message: unmetered,
        },
        ...clientDataSdkSyntax,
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
