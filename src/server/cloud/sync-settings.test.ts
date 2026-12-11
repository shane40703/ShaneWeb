// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { DEFAULT_THEME_PALETTES } from '@/lib/theme';
import {
  MAX_PROGRESS_BYTES,
  normalizeProgress,
  readLocalProgress,
} from '@/lib/progress-sync';
import { handInMockExamDraft } from '@/features/practice/mock-exam';
import { QUIZ_PROGRESS_STORAGE_KEY } from '@/features/practice/mock-exam-progress';
import {
  PRACTICE_SESSION_STORAGE_KEY,
  redoPracticeSet,
  resetPracticeAnswers,
  type PracticeSession,
} from '@/features/practice/practice-session';
import { fakeRequest, fakeResponse, type FakeRequestInit } from '@/test/cloud-route';
import { CloudError } from './errors.server';
import { createCloudRouter } from './router.server';
import {
  decodeProgressCursor,
  encodeProgressCursor,
  interfaceDocument,
  progressPage,
  readPreferencesUpload,
  readProgressUpload,
  syncSettingsRoutes,
} from './sync-settings.server';
import {
  emptyQueriesFirestore,
  fakeCloudDeps,
  fakeFirestore,
  queryingFirestore,
} from './testing';

const NOW = new Date('2026-11-28T12:00:00Z');
const signedIn = { authorization: 'Bearer token-user-1' };

const preferences = {
  mode: 'dark',
  customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
  questionFontSize: 22,
  optionFontSize: 20,
};

/** A paper draft as the mock-exam page saves it. */
const draft = JSON.stringify({
  'law-114-01': {
    selected: 2,
    eliminatedOptions: [1],
    elapsedSeconds: 20,
    startedAt: '2026-11-07',
  },
});
const record = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  payload: draft,
  updatedAt: 1_000,
  writer: 'desktop',
  ...overrides,
});

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(CloudError);
    return error as CloudError;
  }
  throw new Error('expected a refusal');
}

async function send(
  init: FakeRequestInit,
  docs: Record<string, Record<string, unknown>> = {},
) {
  const store = fakeFirestore(docs);
  const { deps, lease } = fakeCloudDeps({ db: store.db, now: () => NOW });
  const router = createCloudRouter([syncSettingsRoutes], { deps: () => deps });
  const { res, sent } = fakeResponse();
  await router(fakeRequest({ headers: signedIn, ...init }), res);
  return { sent, lease, store };
}

describe('sync settings routes', () => {
  it('registers 介面偏好 and 未完成作答進度, all signed in and never cached', () => {
    expect(
      syncSettingsRoutes.map(({ path, route }) => `${route.methods.join(',')} ${path}`),
    ).toEqual([
      'GET /sync/interface',
      'PUT /sync/interface',
      'GET /sync/progress',
      'POST /sync/progress',
      'GET /sync/progress/after/:cursor',
      'POST /sync/progress/changes',
    ]);
    for (const { route } of syncSettingsRoutes) {
      expect(route.auth).toBe('required');
      expect(route.rate).toBe('authenticated');
      expect('cache' in route && route.cache).toBeFalsy();
    }
  });

  it("reads the signed-in account's interface document as stored, for one read", async () => {
    const { sent } = await send(
      { path: '/sync/interface' },
      {
        'users/user-1/settings/interface': {
          ...preferences,
          questionFontSize: 15,
          updatedAt: '2026-11-27T10:00:00.000Z',
          syncedAt: Timestamp.fromMillis(1_764_000_000_123),
        },
        'users/user-2/settings/interface': { ...preferences, mode: 'light' },
      },
    );
    expect(sent.statusCode).toBe(200);
    // Not parsed away: the browser decides what it can apply.
    expect(sent.body).toEqual({
      exists: true,
      data: {
        ...preferences,
        questionFontSize: 15,
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
      syncedAt: 1_764_000_000_123,
    });
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    expect(sent.headers['cache-control']).toBe('private, no-store');

    const missing = await send({ path: '/sync/interface' });
    expect(missing.sent.body).toEqual({ exists: false, data: null, syncedAt: null });
  });

  it('reserves Firestore’s limit for a document the old rules let grow, so it never costs more', async () => {
    // Palette strings of any length passed the old rules.
    const huge = 'x'.repeat(80_000);
    const palette = Object.fromEntries(
      ['background', 'surface', 'text', 'muted', 'accent', 'border'].map((key) => [
        key,
        huge,
      ]),
    );
    const { db } = fakeFirestore({
      'users/user-1/settings/interface': {
        ...preferences,
        customPalettes: { light: palette, dark: palette },
        updatedAt: '2026-11-27T10:00:00.000Z',
      },
    });
    const { deps, ledger } = fakeCloudDeps({ db, now: () => NOW });
    const reserve = vi.spyOn(ledger, 'reserve');
    const router = createCloudRouter([syncSettingsRoutes], { deps: () => deps });
    const { res, sent } = fakeResponse();
    await router(fakeRequest({ headers: signedIn, path: '/sync/interface' }), res);
    expect(sent.statusCode).toBe(200);
    expect(sent.headers['x-cloud-cost']).toBe('reads=235;writes=0');
    // The second argument hears of the leases it starts, for the request log.
    expect(reserve).toHaveBeenCalledWith({ reads: 256, writes: 0 }, expect.any(Function));
  });

  it('needs a signed-in account and answers 405 with the methods each path has', async () => {
    for (const path of ['/sync/interface', '/sync/progress', '/sync/progress/after/x']) {
      const { sent } = await send({ path, headers: {} });
      expect(sent.statusCode, path).toBe(401);
      expect(sent.body).toMatchObject({ error: { code: 'unauthenticated' } });
    }
    let { sent } = await send({ method: 'PATCH', path: '/sync/interface' });
    expect(sent.statusCode).toBe(405);
    expect(sent.headers.allow).toBe('GET, PUT');
    ({ sent } = await send({ method: 'DELETE', path: '/sync/progress' }));
    expect(sent.headers.allow).toBe('GET, POST');
  });

  it('refuses bad uploads and cursors before any Firestore use', async () => {
    const cases: FakeRequestInit[] = [
      {
        method: 'PUT',
        path: '/sync/interface',
        body: { preferences: { ...preferences, mode: 'sepia' } },
      },
      { method: 'PUT', path: '/sync/interface', body: 'not json' },
      {
        method: 'POST',
        path: '/sync/progress',
        body: { id: 'paper-law-1145', record: record() },
      },
      {
        method: 'POST',
        path: '/sync/progress',
        body: { id: 'practice', record: record() },
      },
      { method: 'GET', path: '/sync/progress/after/not-a-cursor' },
      { method: 'POST', path: '/sync/progress/changes', body: { after: -1 } },
      {
        method: 'POST',
        path: '/sync/progress/changes',
        body: { after: 1, cursor: 'invalid' },
      },
    ];
    for (const init of cases) {
      const { sent, lease } = await send(init);
      expect(sent.statusCode, JSON.stringify(init)).toBe(400);
      expect(sent.body).toMatchObject({ error: { code: 'invalid-argument' } });
      expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
      expect(lease).not.toHaveBeenCalled();
    }
    const { sent } = await send({
      method: 'PUT',
      path: '/sync/interface',
      body: { preferences, padding: 'x'.repeat(9 * 1024) },
    });
    expect(sent.statusCode).toBe(413);
  });
});

describe('interface uploads', () => {
  it('takes exactly the four preferences a device has, each palette checked', () => {
    expect(readPreferencesUpload({ preferences })).toEqual(preferences);
    expect(
      readPreferencesUpload({
        preferences: { ...preferences, mode: 'light', customPalettes: {} },
      }),
    ).toEqual({ ...preferences, mode: 'light', customPalettes: {} });
  });

  it('refuses anything the browser would not apply, or what the old rules refused', () => {
    const { text, ...fivePalette } = DEFAULT_THEME_PALETTES.dark;
    void text;
    const unreadable = {
      ...DEFAULT_THEME_PALETTES.dark,
      text: DEFAULT_THEME_PALETTES.dark.background,
    };
    const bodies = [
      {},
      { preferences: null },
      { preferences: [] },
      { preferences: { ...preferences, questionFontSize: 15 } },
      { preferences: { ...preferences, optionFontSize: '18' } },
      { preferences: { ...preferences, mode: 'system' } },
      { preferences: { ...preferences, customPalettes: [] } },
      { preferences: { ...preferences, customPalettes: { dark: fivePalette } } },
      { preferences: { ...preferences, customPalettes: { dark: unreadable } } },
      {
        preferences: {
          ...preferences,
          customPalettes: { dark: { ...DEFAULT_THEME_PALETTES.dark, accent: 'blue' } },
        },
      },
      {
        preferences: {
          ...preferences,
          customPalettes: { sepia: DEFAULT_THEME_PALETTES.light },
        },
      },
      { preferences: { ...preferences, updatedAt: '2026-11-28T12:00:00.000Z' } },
      { preferences: { mode: 'dark', customPalettes: {}, questionFontSize: 18 } },
    ];
    for (const body of bodies) {
      expect(
        refusal(() => readPreferencesUpload(body)),
        JSON.stringify(body),
      ).toMatchObject({
        code: 'invalid-argument',
        reason: 'invalid-preferences',
        httpStatus: 400,
      });
    }
  });

  it('stores the fields the old setDoc stored, with the server clock', () => {
    expect(interfaceDocument(preferences as never, NOW)).toEqual({
      mode: 'dark',
      customPalettes: { dark: DEFAULT_THEME_PALETTES.dark },
      questionFontSize: 22,
      optionFontSize: 20,
      updatedAt: '2026-11-28T12:00:00.000Z',
    });
  });
});

describe('progress uploads', () => {
  it('takes one record of a draft, a daily set or a tombstone', () => {
    expect(readProgressUpload({ id: 'paper-law-114', record: record() })).toEqual({
      id: 'paper-law-114',
      record: record(),
    });
    const practice = JSON.stringify({
      version: 1,
      id: 'daily-1',
      subject: 'law',
      rangeStart: 113,
      rangeEnd: 114,
      category: 'all',
      questionIds: ['law-114-01'],
      optionOrders: {},
      drafts: {},
      answers: {},
      eliminated: {},
      elapsedSeconds: {},
      currentIndex: 0,
    });
    // Kept as the browser reads it back, in the parser's own order.
    const canonical = normalizeProgress('practice', practice)!;
    expect(
      readProgressUpload({ id: 'practice', record: record({ payload: practice }) }).record
        .payload,
    ).toBe(canonical);
    expect(
      readProgressUpload({ id: 'paper-env-100', record: record({ payload: null }) })
        .record,
    ).toEqual(record({ payload: null }));
  });

  it('keeps no padding and no fields the app does not read', () => {
    const session = {
      version: 1,
      id: 'daily-1',
      subject: 'law',
      rangeStart: 113,
      rangeEnd: 114,
      category: 'all',
      questionIds: ['law-114-01'],
      optionOrders: {},
      answers: {},
      drafts: {},
      eliminated: {},
      elapsedSeconds: {},
      currentIndex: 0,
    };
    const canonical = normalizeProgress('practice', JSON.stringify(session))!;
    for (const payload of [
      JSON.stringify(session, null, 2) + ' '.repeat(50_000),
      JSON.stringify({ ...session, padding: 'x'.repeat(50_000) }),
    ]) {
      const stored = readProgressUpload({ id: 'practice', record: record({ payload }) })
        .record.payload;
      expect(stored).toBe(canonical);
    }
    expect(canonical.length).toBeLessThan(1_000);
  });

  it('stores a cleared set or paper as the browser sends it, byte for byte, with one stamp per meaning', () => {
    /** What the browser sends of what its pages saved (readLocalProgress). */
    const sent = (key: string, value: unknown) =>
      readLocalProgress({
        getItem: (name: string) => (name === key ? JSON.stringify(value) : null),
      } as Storage);
    const set: PracticeSession = {
      version: 1,
      id: 'daily-1',
      subject: 'law',
      rangeStart: 113,
      rangeEnd: 114,
      category: 'all',
      questionIds: ['law-114-01', 'law-114-02'],
      optionOrders: {},
      drafts: { 'law-114-02': 3 },
      answers: { 'law-114-01': { selected: 1, correct: false } },
      eliminated: {},
      elapsedSeconds: { 'law-114-01': 30 },
      currentIndex: 1,
      startAt: 1_000,
      changedAt: { 'law-114-01': 2_000, 'law-114-02': 2_500 },
    };
    const uploads = [
      [
        'practice',
        sent(PRACTICE_SESSION_STORAGE_KEY, resetPracticeAnswers(set, 3_000)).practice,
      ],
      [
        'practice',
        sent(PRACTICE_SESSION_STORAGE_KEY, redoPracticeSet(set, 3_000)).practice,
      ],
      [
        'paper-law-114',
        sent(QUIZ_PROGRESS_STORAGE_KEY, {
          version: 2,
          scopes: {
            'paper:law:114': handInMockExamDraft(
              JSON.parse(draft),
              ['law-114-01', 'law-114-02'],
              4_000,
            ),
          },
        })['paper-law-114'],
      ],
    ] as const;
    for (const [id, payload] of uploads) {
      expect(readProgressUpload({ id, record: record({ payload }) }).record.payload).toBe(
        payload,
      );
    }
    // The clear and the start, each once: no question's stamp at or before the clear.
    const [[, finished], [, redone]] = uploads;
    expect(JSON.parse(finished)).toMatchObject({ startAt: 1_000, resetAt: 3_000 });
    expect(JSON.parse(redone)).toMatchObject({ startAt: 3_000, resetAt: 3_000 });
    for (const payload of [finished, redone]) {
      expect(JSON.parse(payload)).not.toHaveProperty('changedAt');
    }
    // Stamps that tell nothing more, as from an older release, are not kept.
    const stale = JSON.stringify({
      ...JSON.parse(finished),
      workAt: 3_000,
      changedAt: { 'law-114-01': 2_000, 'law-114-02': 3_000 },
    });
    expect(
      readProgressUpload({ id: 'practice', record: record({ payload: stale }) }).record
        .payload,
    ).toBe(finished);
  });

  it('refuses ids and record shapes the rules refused', () => {
    for (const id of [
      'paper-law-1145',
      'paper-math-114',
      // Three digits, but not a paper of the catalog (100–115).
      'paper-env-099',
      'paper-law-116',
      'paper-law-000',
      'practice/../x',
      '..',
      'Practice',
      7,
    ]) {
      expect(
        refusal(() => readProgressUpload({ id, record: record() })).reason,
        String(id),
      ).toBe('invalid-progress-id');
    }
    const { writer, ...missing } = record();
    void writer;
    for (const value of [
      null,
      [],
      'record',
      missing,
      { ...record(), syncedAt: 1 },
      record({ version: 2 }),
      record({ updatedAt: -1 }),
      record({ updatedAt: 1.5 }),
      record({ updatedAt: '1000' }),
      record({ updatedAt: 2 ** 53 }),
      record({ writer: '' }),
      record({ writer: 'w'.repeat(81) }),
      record({ writer: 42 }),
      record({ payload: 42 }),
      record({ payload: { draft } }),
    ]) {
      expect(
        refusal(() => readProgressUpload({ id: 'paper-law-114', record: value })),
        JSON.stringify(value),
      ).toMatchObject({ code: 'invalid-argument', reason: 'invalid-progress' });
    }
    expect(
      readProgressUpload({
        id: 'paper-law-114',
        record: record({ writer: 'w'.repeat(80) }),
      }),
    ).toBeTruthy();
  });

  it('refuses a payload another device could not read back', () => {
    for (const [id, payload] of [
      ['practice', 'garbage'],
      ['practice', JSON.stringify({ version: 1, subject: 'law', questionIds: [] })],
      ['paper-law-114', '{}'],
      ['paper-law-114', '[1, 2]'],
    ] as const) {
      expect(
        refusal(() => readProgressUpload({ id, record: record({ payload }) })),
        payload,
      ).toMatchObject({ reason: 'invalid-progress' });
    }
  });

  it('measures the payload limit in UTF-8 bytes, as the browser does', () => {
    const shell = (startedAt: string) =>
      JSON.stringify({ 'law-114-01': { elapsedSeconds: 1, startedAt } });
    const room = MAX_PROGRESS_BYTES - shell('').length;
    const largest = shell('x'.repeat(room));
    expect(Buffer.byteLength(largest)).toBe(MAX_PROGRESS_BYTES);
    expect(
      readProgressUpload({ id: 'paper-law-114', record: record({ payload: largest }) })
        .record.payload,
    ).toBe(largest);
    expect(
      refusal(() =>
        readProgressUpload({
          id: 'paper-law-114',
          record: record({ payload: shell('x'.repeat(room + 1)) }),
        }),
      ).reason,
    ).toBe('progress-too-large');
    // Fewer characters than the limit, more bytes: the rules would have let it through.
    const wide = shell('漢'.repeat(Math.ceil(room / 3) + 1));
    expect(wide.length).toBeLessThan(MAX_PROGRESS_BYTES);
    expect(
      refusal(() =>
        readProgressUpload({ id: 'paper-law-114', record: record({ payload: wide }) }),
      ).reason,
    ).toBe('progress-too-large');
  });
});

describe('a progress upload and the version it was built on', () => {
  const path = 'users/user-1/progress/paper-law-114';
  const markerPath = 'users/user-1/meta/syncMarker';
  /** The phone's newer draft, stored after the desktop last took its own version 1 000. */
  const phone = record({
    payload: JSON.stringify({
      'law-114-01': { selected: 3, elapsedSeconds: 30, startedAt: '2026-11-07' },
    }),
    updatedAt: 2_000,
    writer: 'phone',
  });
  async function upload(body: Record<string, unknown>, stored: object | null = phone) {
    const { sent, store, lease } = await send(
      {
        method: 'POST',
        path: '/sync/progress',
        body: { id: 'paper-law-114', ...body },
      },
      stored ? { [path]: { ...stored, syncedAt: Timestamp.fromMillis(1) } } : {},
    );
    return { sent, lease, written: store.writes.map((write) => write.path), store };
  }

  it('keeps another writer’s version the upload was not built on, whatever its clock, and marks nothing', async () => {
    // Nine seconds ahead of the phone's draft, but built on the desktop's 1 000.
    const { sent, written } = await upload({
      record: record({ updatedAt: 9_000 }),
      base: { updatedAt: 1_000, writer: 'desktop' },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({ record: phone, written: false });
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    // Neither the record nor the sync marker.
    expect(written).toEqual([]);
  });

  it('keeps another writer’s version when the browser has seen none', async () => {
    const { sent, written } = await upload({
      record: record({ updatedAt: 9_000 }),
      base: null,
    });
    expect(sent.body).toEqual({ record: phone, written: false });
    expect(written).toEqual([]);
    // Nothing stored: nothing to keep.
    const first = await upload({ record: record(), base: null }, null);
    expect(first.sent.body).toEqual({ record: record(), written: true });
  });

  it('writes a newer version built on the one stored, and moves the marker', async () => {
    const { sent, written, store } = await upload({
      record: record({ updatedAt: 9_000 }),
      base: { updatedAt: 2_000, writer: 'phone' },
    });
    expect(sent.body).toEqual({ record: record({ updatedAt: 9_000 }), written: true });
    expect(written).toEqual([path, markerPath]);
    expect(store.docs.get(path)).toMatchObject(record({ updatedAt: 9_000 }));
    // Built on it, but not newer: the stored one stays, as before.
    const older = await upload({
      record: record({ updatedAt: 1_500 }),
      base: { updatedAt: 2_000, writer: 'phone' },
    });
    expect(older.sent.body).toEqual({ record: phone, written: false });
  });

  it('lets the same writer’s newer version through whatever base it names, as after a lost answer', async () => {
    // The desktop's own 2 000 went in, but its answer never came back.
    const own = { ...phone, writer: 'desktop' };
    const { sent, written } = await upload(
      {
        record: record({ updatedAt: 3_000 }),
        base: { updatedAt: 1_000, writer: 'desktop' },
      },
      own,
    );
    expect(sent.body).toEqual({ record: record({ updatedAt: 3_000 }), written: true });
    expect(written).toEqual([path, markerPath]);
  });

  it('lets another writer’s equal contents through: there is nothing to choose', async () => {
    const { sent } = await upload({
      record: record({ payload: phone.payload, updatedAt: 9_000 }),
      base: { updatedAt: 1_000, writer: 'desktop' },
    });
    expect(sent.body).toEqual({
      record: record({ payload: phone.payload, updatedAt: 9_000 }),
      written: true,
    });
  });

  it('compares the versions alone for a tab that sends no base, as before', async () => {
    const newer = await upload({ record: record({ updatedAt: 9_000 }) });
    expect(newer.sent.body).toEqual({
      record: record({ updatedAt: 9_000 }),
      written: true,
    });
    expect(newer.written).toEqual([path, markerPath]);
    const older = await upload({ record: record({ updatedAt: 1_500 }) });
    expect(older.sent.body).toEqual({ record: phone, written: false });
  });

  it('takes a base of null or exactly { updatedAt, writer }, and refuses any other before Firestore', async () => {
    const body = { id: 'paper-law-114', record: record() };
    expect(readProgressUpload(body).base).toBeUndefined();
    expect(readProgressUpload({ ...body, base: null }).base).toBeNull();
    expect(
      readProgressUpload({ ...body, base: { updatedAt: 0, writer: 'w'.repeat(80) } })
        .base,
    ).toEqual({ updatedAt: 0, writer: 'w'.repeat(80) });
    for (const base of [
      'phone',
      2_000,
      [],
      {},
      { updatedAt: 2_000 },
      { updatedAt: 2_000, writer: 'phone', payload: null },
      { updatedAt: -1, writer: 'phone' },
      { updatedAt: 1.5, writer: 'phone' },
      { updatedAt: '2000', writer: 'phone' },
      { updatedAt: 2 ** 53, writer: 'phone' },
      { updatedAt: 2_000, writer: '' },
      { updatedAt: 2_000, writer: 'w'.repeat(81) },
      { updatedAt: 2_000, writer: 7 },
    ]) {
      expect(
        refusal(() => readProgressUpload({ ...body, base })),
        JSON.stringify(base),
      ).toMatchObject({ code: 'invalid-argument', reason: 'invalid-progress' });
      const { sent, lease } = await upload({ record: record(), base });
      expect(sent.statusCode, JSON.stringify(base)).toBe(400);
      expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
      expect(lease).not.toHaveBeenCalled();
    }
  });
});

describe('progress pages', () => {
  const doc = (id: string, payload: string | null = draft) => ({
    id,
    data: () => ({
      version: 1,
      payload,
      updatedAt: 5,
      writer: 'w',
      syncedAt: Timestamp.fromMillis(1_764_000_000_000),
    }),
  });

  it('carries every record of a short page as stored, with no cursor', () => {
    expect(
      progressPage([doc('paper-law-114'), doc('practice', null)], {
        full: false,
        budgetBytes: 3_500_000,
      }),
    ).toEqual({
      records: [
        {
          id: 'paper-law-114',
          data: { version: 1, payload: draft, updatedAt: 5, writer: 'w' },
          syncedAt: 1_764_000_000_000,
        },
        {
          id: 'practice',
          data: { version: 1, payload: null, updatedAt: 5, writer: 'w' },
          syncedAt: 1_764_000_000_000,
        },
      ],
      nextCursor: null,
    });
    expect(progressPage([], { full: false, budgetBytes: 10 })).toEqual({
      records: [],
      nextCursor: null,
    });
  });

  it('names where the next page starts when the page was full or went past the budget', () => {
    const docs = ['paper-env-113', 'paper-law-114', 'practice'].map((id) => doc(id));
    const full = progressPage(docs, { full: true, budgetBytes: 3_500_000 });
    expect(full.records).toHaveLength(3);
    expect(decodeProgressCursor(full.nextCursor!)).toBe('practice');

    const one = JSON.stringify(
      progressPage([docs[0]], { full: false, budgetBytes: 1e9 }).records[0],
    ).length;
    const cut = progressPage(docs, { full: false, budgetBytes: one * 2 + 1 });
    expect(cut.records.map(({ id }) => id)).toEqual(['paper-env-113', 'paper-law-114']);
    expect(decodeProgressCursor(cut.nextCursor!)).toBe('paper-law-114');
    // Never an empty page: one record goes even when it alone is over the budget.
    const alone = progressPage(docs, { full: false, budgetBytes: 1 });
    expect(alone.records.map(({ id }) => id)).toEqual(['paper-env-113']);
    expect(decodeProgressCursor(alone.nextCursor!)).toBe('paper-env-113');
  });

  it('only takes back cursors it gave', () => {
    expect(decodeProgressCursor(encodeProgressCursor('paper-law-114'))).toBe(
      'paper-law-114',
    );
    expect(encodeProgressCursor('paper-law-114')).toMatch(/^[A-Za-z0-9_-]+$/);
    for (const cursor of [
      '',
      'paper-law-114',
      'a/b',
      Buffer.from(JSON.stringify({ id: 'users/x' })).toString('base64url'),
      Buffer.from(JSON.stringify({ id: '..' })).toString('base64url'),
      Buffer.from(JSON.stringify({ id: 7 })).toString('base64url'),
      Buffer.from(JSON.stringify('practice')).toString('base64url'),
      'x'.repeat(2101),
    ]) {
      expect(refusal(() => decodeProgressCursor(cursor)).reason, cursor).toBe(
        'invalid-cursor',
      );
    }
  });
});

describe('the request log of a progress read', () => {
  /** The line one request logged, with every query answering no documents. */
  async function logged(init: FakeRequestInit) {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { deps } = fakeCloudDeps({ db: emptyQueriesFirestore(), now: () => NOW });
    const router = createCloudRouter([syncSettingsRoutes], { deps: () => deps });
    const { res, sent } = fakeResponse();
    await router(
      fakeRequest({ ...init, headers: { ...signedIn, ...init.headers } }),
      res,
    );
    const lines = info.mock.calls.map(([, json]) => JSON.parse(String(json)));
    info.mockRestore();
    expect(lines).toHaveLength(1);
    return { sent, line: lines[0] as Record<string, unknown> };
  }

  it('logs each page of a full read with the reason its header gives, and only one of the list', async () => {
    let { sent, line } = await logged({
      path: '/sync/progress',
      headers: { 'x-sync-reason': 'relisten' },
    });
    expect(sent.statusCode).toBe(200);
    expect(line).toMatchObject({
      route: 'GET /sync/progress',
      mode: 'all',
      page: 'first',
      reason: 'relisten',
    });
    const cursor = encodeProgressCursor('paper-law-114');
    ({ line } = await logged({
      path: `/sync/progress/after/${cursor}`,
      headers: { 'x-sync-reason': 'listen' },
    }));
    expect(line).toMatchObject({
      route: 'GET /sync/progress/after/:cursor',
      mode: 'all',
      page: 'next',
      reason: 'listen',
    });
    // Neither the cursor nor the progress id in it.
    expect(JSON.stringify(line)).not.toMatch(new RegExp(`${cursor}|paper-law-114`));
    const others: Array<Record<string, string>> = [{ 'x-sync-reason': 'users/u1' }, {}];
    for (const headers of others) {
      ({ sent, line } = await logged({ path: '/sync/progress', headers }));
      expect(sent.statusCode).toBe(200);
      expect(line).toMatchObject({ mode: 'all', page: 'first' });
      expect(line).not.toHaveProperty('reason');
    }
  });

  it('logs a read of changes as since', async () => {
    const { sent, line } = await logged({
      method: 'POST',
      path: '/sync/progress/changes',
      body: { after: 0 },
    });
    expect(sent.statusCode).toBe(200);
    expect(line).toMatchObject({
      route: 'POST /sync/progress/changes',
      mode: 'since',
      page: 'first',
    });
  });
});

describe('a progress read, and when its records became visible', () => {
  const AFTER = Date.parse('2026-12-09T05:00:00Z');
  const path = (id: string) => `users/user-1/progress/${id}`;
  const docs = {
    [path('paper-law-113')]: {
      ...record(),
      syncedAt: Timestamp.fromMillis(AFTER - 20_000),
    },
    [path('paper-law-114')]: { ...record(), syncedAt: Timestamp.fromMillis(AFTER) },
  };
  const lagMs = { [path('paper-law-113')]: 12, [path('paper-law-114')]: 7 };

  /** One read over `docs`, with the request line it logged. */
  async function read(init: FakeRequestInit) {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const { deps } = fakeCloudDeps({
        db: queryingFirestore(docs, { lagMs }),
        now: () => NOW,
      });
      const router = createCloudRouter([syncSettingsRoutes], { deps: () => deps });
      const { res, sent } = fakeResponse();
      await router(fakeRequest({ ...init, headers: signedIn }), res);
      const lines = info.mock.calls.map(([, json]) => JSON.parse(String(json)));
      expect(lines).toHaveLength(1);
      const { records } = sent.body as { records: { id: string }[] };
      return {
        ids: records.map(({ id }) => id),
        line: lines[0] as Record<string, unknown>,
      };
    } finally {
      info.mockRestore();
    }
  }

  it('reads drafts changed from after itself, with no overlap before it', async () => {
    const { ids, line } = await read({
      method: 'POST',
      path: '/sync/progress/changes',
      body: { after: AFTER },
    });
    expect(ids).toEqual(['paper-law-114']);
    expect(line).toMatchObject({ mode: 'since', syncedAtGapMs: 7 });
  });

  it('logs the largest gap of the records a full read returns', async () => {
    const { ids, line } = await read({ path: '/sync/progress' });
    expect(ids).toEqual(['paper-law-113', 'paper-law-114']);
    expect(line).toMatchObject({ mode: 'all', syncedAtGapMs: 12 });
  });
});
