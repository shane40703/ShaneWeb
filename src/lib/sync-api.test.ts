import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudApiError } from '@/lib/cloud-api';
import {
  applyDifficult,
  countAttempts,
  deleteAttempts,
  pullAttempts,
  pullNotes,
  pushAttempts,
  pushNotes,
  readDeletionLog,
  readDifficult,
  uploadBatches,
} from '@/lib/sync-api';
import type { QuizAttempt } from '@/lib/types';

const cloud = vi.hoisted(() => ({
  answers: [] as unknown[],
  calls: [] as { path: string; options: Record<string, unknown> }[],
}));

vi.mock('@/lib/cloud-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-api')>()),
  // Answers in turn; an Error is thrown, as cloudFetch throws a failed request.
  cloudFetch: async (path: string, options: Record<string, unknown> = {}) => {
    cloud.calls.push({ path, options });
    const answer = cloud.answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));

const doc = (id: string, syncedAt: number | null = 1_000) => ({
  id,
  data: { id, subject: 'law' },
  syncedAt,
});

beforeEach(() => {
  cloud.answers = [];
  cloud.calls = [];
});

describe('reading records', () => {
  it('reads every page, sending back each cursor, and keeps the first page time', async () => {
    cloud.answers = [
      { docs: [doc('a1')], nextCursor: 'c1', readTime: 5_000 },
      { docs: [doc('a2')], nextCursor: 'c2', readTime: 6_000 },
      { docs: [doc('a3', null)], nextCursor: null, readTime: 7_000 },
    ];
    await expect(pullAttempts({ mode: 'all' })).resolves.toEqual({
      docs: [doc('a1'), doc('a2'), doc('a3', null)],
      readTime: 5_000,
    });
    expect(cloud.calls.map(({ path, options }) => [path, options.body])).toEqual([
      ['/sync/attempts/pull', { mode: 'all' }],
      ['/sync/attempts/pull', { mode: 'all', cursor: 'c1' }],
      ['/sync/attempts/pull', { mode: 'all', cursor: 'c2' }],
    ]);
    expect(cloud.calls[0].options).toMatchObject({ method: 'POST', auth: true });
  });

  it("sends a full read's reason with every page, for the server's log", async () => {
    cloud.answers = [
      { docs: [doc('n1')], nextCursor: 'c1', readTime: 5_000 },
      { docs: [], nextCursor: null, readTime: 6_000 },
    ];
    await pullNotes({ mode: 'all', reason: 'note-not-held' });
    expect(cloud.calls.map(({ options }) => options.body)).toEqual([
      { mode: 'all', reason: 'note-not-held' },
      { mode: 'all', reason: 'note-not-held', cursor: 'c1' },
    ]);
  });

  it('fails as a whole when a later page fails: part of the server is not all of it', async () => {
    const failure = new CloudApiError({
      code: 'unavailable',
      message: 'Offline',
      network: true,
    });
    cloud.answers = [{ docs: [doc('a1')], nextCursor: 'c1', readTime: 5_000 }, failure];
    await expect(pullNotes({ mode: 'since', after: 1_000 })).rejects.toBe(failure);
    expect(cloud.calls[1]).toMatchObject({
      path: '/sync/notes/pull',
      options: { body: { mode: 'since', after: 1_000, cursor: 'c1' } },
    });
  });

  it.each([
    ['no documents', { nextCursor: null }],
    ['a document without data', { docs: [{ id: 'a1', syncedAt: 1 }], nextCursor: null }],
    [
      'a time that is not a number',
      { docs: [doc('a1', 'x' as never)], nextCursor: null },
    ],
    ['a cursor that is not text', { docs: [], nextCursor: 5 }],
    ['nothing at all', undefined],
  ])(
    'takes an answer with %s for a failed read, never for an empty server',
    async (_name, answer) => {
      cloud.answers = [answer];
      await expect(pullAttempts({ mode: 'all' })).rejects.toMatchObject({
        code: 'unavailable',
      });
    },
  );

  it('stops a read that answers with the same page again', async () => {
    cloud.answers = [
      { docs: [], nextCursor: 'c1', readTime: 1 },
      { docs: [], nextCursor: 'c1', readTime: 1 },
    ];
    await expect(pullAttempts({ mode: 'all' })).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(cloud.calls).toHaveLength(2);
  });

  it('asks for records by id', async () => {
    cloud.answers = [{ docs: [doc('x1')], nextCursor: null, readTime: 1 }];
    await pullAttempts({ mode: 'ids', ids: ['x1', 'x2'] });
    expect(cloud.calls[0].options.body).toEqual({ mode: 'ids', ids: ['x1', 'x2'] });
  });

  it('counts, and says when there were too many to count', async () => {
    cloud.answers = [{ count: 3 }, { count: null }, { count: -1 }];
    await expect(countAttempts()).resolves.toBe(3);
    await expect(countAttempts()).resolves.toBeNull();
    await expect(countAttempts()).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('reads the deletion log and 難題標記, refusing answers of another shape', async () => {
    cloud.answers = [
      { exists: true, attemptIds: ['a1'], syncedAt: 5 },
      { exists: true, attemptIds: 'a1', syncedAt: 5 },
      { exists: true, questionIds: null, updatedAt: null, syncedAt: null, valid: false },
      { exists: true, questionIds: null, updatedAt: null, syncedAt: null, valid: true },
    ];
    await expect(readDeletionLog()).resolves.toEqual({
      exists: true,
      attemptIds: ['a1'],
      syncedAt: 5,
    });
    await expect(readDeletionLog()).rejects.toMatchObject({ code: 'unavailable' });
    await expect(readDifficult()).resolves.toMatchObject({
      valid: false,
      questionIds: null,
    });
    // A list said to be valid must be there.
    await expect(readDifficult()).rejects.toMatchObject({ code: 'unavailable' });
    expect(cloud.calls.map(({ path, options }) => [path, options.method])).toEqual([
      ['/sync/deletions', undefined],
      ['/sync/deletions', undefined],
      ['/sync/difficult', undefined],
      ['/sync/difficult', undefined],
    ]);
  });
});

describe('writing records', () => {
  const attempt = { id: 'a1', mode: 'practice' } as QuizAttempt;

  it('sends attempts and takes each answer as the server gave it', async () => {
    cloud.answers = [
      { results: [{ id: 'a1', status: 'deleted' }] },
      { results: [{ id: 'a1' }] },
    ];
    await expect(pushAttempts([attempt])).resolves.toEqual([
      { id: 'a1', status: 'deleted' },
    ]);
    expect(cloud.calls[0]).toMatchObject({
      path: '/sync/attempts/push',
      options: { method: 'POST', auth: true, body: { attempts: [attempt] } },
    });
    await expect(pushAttempts([attempt])).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('sends notes as the rules take them, and takes a kept-newer answer only with its record', async () => {
    const note = { questionId: 'law-114-01', content: '筆記', updatedAt: 'v2' };
    const kept = {
      questionId: note.questionId,
      status: 'kept-newer',
      server: doc(note.questionId),
    };
    cloud.answers = [
      { results: [kept] },
      { results: [{ questionId: note.questionId, status: 'kept-newer' }] },
    ];
    await expect(pushNotes([{ ...note, extra: true } as typeof note])).resolves.toEqual([
      kept,
    ]);
    expect(cloud.calls[0].options.body).toEqual({ notes: [note] });
    await expect(pushNotes([note])).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('deletes and applies 難題標記 changes', async () => {
    cloud.answers = [
      { deleted: ['a1'] },
      { questionIds: ['law-114-01'], updatedAt: 'now', syncedAt: null },
      { questionIds: 'law-114-01', updatedAt: 'now', syncedAt: null },
    ];
    await expect(deleteAttempts(['a1'])).resolves.toEqual(['a1']);
    expect(cloud.calls[0]).toMatchObject({
      path: '/sync/attempts/delete',
      options: { body: { ids: ['a1'] } },
    });
    await expect(applyDifficult({ 'law-114-01': true })).resolves.toEqual({
      questionIds: ['law-114-01'],
      updatedAt: 'now',
      syncedAt: null,
    });
    expect(cloud.calls[1]).toMatchObject({
      path: '/sync/difficult',
      options: { method: 'POST', body: { changes: { 'law-114-01': true } } },
    });
    await expect(applyDifficult({ 'law-114-01': true })).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('splits uploads by count and by body size, never a record across two', () => {
    const items = Array.from({ length: 7 }, (_, index) => ({
      id: `r${index}`,
      text: 'x'.repeat(90),
    }));
    expect(uploadBatches(items, 3).map((batch) => batch.map((item) => item.id))).toEqual([
      ['r0', 'r1', 'r2'],
      ['r3', 'r4', 'r5'],
      ['r6'],
    ]);
    // Each record is about 110 bytes: two fit in 300 with the body's own overhead.
    expect(uploadBatches(items, 25, 300).map((batch) => batch.length)).toEqual([
      2, 2, 2, 1,
    ]);
    // One record bigger than a body still goes, alone.
    expect(
      uploadBatches([{ id: 'big', text: 'x'.repeat(500) }, items[0]], 25, 300),
    ).toEqual([[{ id: 'big', text: 'x'.repeat(500) }], [items[0]]]);
    expect(uploadBatches([], 25)).toEqual([]);
  });

  it('measures body size in UTF-8 bytes, as the server counts it', () => {
    // 40 characters of Chinese are 120 bytes.
    const items = Array.from({ length: 3 }, () => ({ text: '筆'.repeat(40) }));
    expect(uploadBatches(items, 25, 64 + 2 * 135).map((batch) => batch.length)).toEqual([
      2, 1,
    ]);
  });
});
