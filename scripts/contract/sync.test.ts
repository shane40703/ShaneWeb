/**
 * 作答紀錄, 筆記, 難題標記, the deletion log, 未完成作答進度 and the sync marker: the browser's
 * own calls (src/lib/sync-api.ts, progress-sync-api.ts, cloud-sync-marker.ts) against the real
 * /api/cloud/sync routes. Each check reads back what the server stored with the Admin SDK and
 * runs the browser's own parsers on what it answered.
 */
import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { parseCloudNote, readAttemptChanges } from '@/components/cloud-sync-provider';
import { CloudApiError } from '@/lib/cloud-api';
import { pollSyncMarkerSoon, subscribeSyncMarker } from '@/lib/cloud-sync-marker';
import { parseProgressRecord, type ProgressRecord } from '@/lib/progress-sync';
import {
  listenCloudProgress,
  readCloudProgress,
  writeCloudProgress,
} from '@/lib/progress-sync-api';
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
import { SYNC_PUSH_BODY_BYTES, SYNC_RECORD_LIMITS } from '@/lib/sync-records-limits';
import type { QuizAttempt, SyncedNote } from '@/lib/types';
import { SINCE_READ_OVERLAP_MS } from '@/server/cloud/sync-records.server';
import { callsTo, sentCalls, signInAs } from './browser';
import { adminDb, signUp } from './environment';

const Q1 = 'law-114-01';
const Q2 = 'law-114-02';
const Q3 = 'env-113-05';

function attempt(id: string, fields: Partial<QuizAttempt> = {}): QuizAttempt {
  return {
    id,
    mode: 'paper',
    subject: 'law',
    year: 114,
    questionIds: [Q1, Q2],
    answers: { [Q1]: 2, [Q2]: 0 },
    startedAt: '2026-11-28T01:00:00.000Z',
    submittedAt: '2026-11-28T01:20:00.000Z',
    elapsedSeconds: 1200,
    correctCount: 1,
    wrongCount: 1,
    unansweredCount: 0,
    ...fields,
  };
}

/** A stored document's fields and its syncedAt, apart. */
async function stored(path: string) {
  const snapshot = await adminDb().doc(path).get();
  if (!snapshot.exists) return null;
  const { syncedAt, ...data } = snapshot.data() ?? {};
  return { data, syncedAt: syncedAt as unknown };
}

const millis = (value: unknown) => {
  expect(value).toBeInstanceOf(Timestamp);
  return Math.floor((value as Timestamp).toMillis());
};

const ids = (docs: readonly { id: string }[]) => docs.map((doc) => doc.id);

/** The attempts the provider takes from a read, through its own parser. */
const parsedAttempts = (docs: readonly { id: string; data: unknown }[]) =>
  readAttemptChanges(
    docs.map((doc) => ({
      type: 'added' as const,
      id: doc.id,
      data: doc.data,
      pending: false,
    })),
    new Set(),
  ).incoming;

describe('作答紀錄 (sync-api.ts → /sync/attempts/*)', () => {
  it('push stores each attempt as sent, and every pull mode brings it back as stored', async () => {
    const account = await signUp('attempts');
    signInAs(account);
    const paper = attempt('attempt-paper');
    const practice = attempt('attempt-practice', {
      mode: 'practice',
      subject: 'mixed',
      year: null,
      questionIds: [Q1, Q3],
      answers: { [Q3]: 3 },
      correctCount: 0,
      wrongCount: 1,
      unansweredCount: 1,
    });
    // Caps the old rules never had: the answer says why, per attempt.
    const oversized = attempt('attempt-oversized', {
      questionIds: Array.from({ length: 201 }, (_, index) => `law-114-${index}`),
    });

    await expect(pushAttempts([paper, practice, oversized])).resolves.toEqual([
      { id: 'attempt-paper', status: 'written' },
      { id: 'attempt-practice', status: 'written' },
      { id: 'attempt-oversized', status: 'rejected', reason: 'invalid-question-ids' },
    ]);
    const [push] = callsTo('POST', '/sync/attempts/push');
    expect(push.authorization).toBe(`Bearer ${account.idToken}`);
    expect(push.body).toEqual({ attempts: [paper, practice, oversized] });

    const storedPaper = await stored(`users/${account.uid}/attempts/attempt-paper`);
    const storedPractice = await stored(`users/${account.uid}/attempts/attempt-practice`);
    expect(storedPaper?.data).toEqual(paper);
    expect(storedPractice?.data).toEqual(practice);
    expect(await stored(`users/${account.uid}/attempts/attempt-oversized`)).toBeNull();
    const syncedAt = {
      'attempt-paper': millis(storedPaper?.syncedAt),
      'attempt-practice': millis(storedPractice?.syncedAt),
    };
    const marker = await stored(`users/${account.uid}/meta/syncMarker`);
    millis(marker?.data.attempts);

    // Whole collection, by id.
    const all = await pullAttempts({ mode: 'all' });
    expect(all.docs).toEqual([
      { id: 'attempt-paper', data: paper, syncedAt: syncedAt['attempt-paper'] },
      { id: 'attempt-practice', data: practice, syncedAt: syncedAt['attempt-practice'] },
    ]);
    expect(typeof all.readTime).toBe('number');
    expect(parsedAttempts(all.docs)).toEqual([paper, practice]);

    // Since a watermark: the provider's watermark is the newest syncedAt it saw (ms, rounded
    // down), and a read from it must bring that record again rather than skip it.
    const since = await pullAttempts({ mode: 'since', after: 0 });
    expect(ids(since.docs).sort()).toEqual(['attempt-paper', 'attempt-practice']);
    const newest = Math.max(...since.docs.map((doc) => doc.syncedAt ?? 0));
    const fromNewest = await pullAttempts({ mode: 'since', after: newest });
    expect(fromNewest.docs.map((doc) => doc.syncedAt)).toContain(newest);
    expect(parsedAttempts(fromNewest.docs).length).toBeGreaterThan(0);

    // By id, in the order asked, a missing one left out.
    const byId = await pullAttempts({
      mode: 'ids',
      ids: ['attempt-practice', 'attempt-missing', 'attempt-paper'],
    });
    expect(ids(byId.docs)).toEqual(['attempt-practice', 'attempt-paper']);
    expect(parsedAttempts(byId.docs)).toEqual([practice, paper]);

    await expect(countAttempts()).resolves.toBe(2);
    expect(callsTo('POST', '/sync/attempts/count')[0].body).toEqual({});
  });

  it('delete logs the deletion, the log reads back, and a copy sent again is refused', async () => {
    const account = await signUp('deletions');
    signInAs(account);
    await expect(readDeletionLog()).resolves.toEqual({
      exists: false,
      attemptIds: [],
      syncedAt: null,
    });
    await pushAttempts([attempt('keep'), attempt('drop-1'), attempt('drop-2')]);

    await expect(deleteAttempts(['drop-1', 'drop-2'])).resolves.toEqual([
      'drop-1',
      'drop-2',
    ]);
    expect(callsTo('POST', '/sync/attempts/delete')[0].body).toEqual({
      ids: ['drop-1', 'drop-2'],
    });
    expect(await stored(`users/${account.uid}/attempts/drop-1`)).toBeNull();
    expect(await stored(`users/${account.uid}/attempts/drop-2`)).toBeNull();
    expect(await stored(`users/${account.uid}/attempts/keep`)).not.toBeNull();
    const log = await stored(`users/${account.uid}/deletions/attempts`);
    expect(log?.data).toEqual({ attemptIds: ['drop-1', 'drop-2'] });
    const marker = await stored(`users/${account.uid}/meta/syncMarker`);
    millis(marker?.data.deletions);

    await expect(readDeletionLog()).resolves.toEqual({
      exists: true,
      attemptIds: ['drop-1', 'drop-2'],
      syncedAt: millis(log?.syncedAt),
    });

    // A device that missed the deletion sends its copy again: refused, not written back.
    await expect(pushAttempts([attempt('drop-1'), attempt('new-one')])).resolves.toEqual([
      { id: 'drop-1', status: 'deleted' },
      { id: 'new-one', status: 'written' },
    ]);
    expect(await stored(`users/${account.uid}/attempts/drop-1`)).toBeNull();
    // Deleting it again (the delete-again of copies the server still holds): it moves to the
    // log's end, and the record stays gone.
    await expect(deleteAttempts(['drop-1'])).resolves.toEqual(['drop-1']);
    expect((await stored(`users/${account.uid}/deletions/attempts`))?.data).toEqual({
      attemptIds: ['drop-2', 'drop-1'],
    });
    await expect(countAttempts()).resolves.toBe(2);
  });

  it('every pull mode reads all its pages, each cursor sent back as it came', async () => {
    const account = await signUp('pages');
    signInAs(account);
    const db = adminDb();
    // 205 attempts in five groups that share one syncedAt each: the since-cursor has to break
    // ties by id across page boundaries.
    const batch = db.batch();
    const expected = new Map<string, number>();
    for (let index = 0; index < 205; index += 1) {
      const id = `page-${String(index).padStart(3, '0')}`;
      const at = Timestamp.fromMillis(
        Date.UTC(2026, 10, 1) + Math.floor(index / 41) * 1000,
      );
      batch.set(db.doc(`users/${account.uid}/attempts/${id}`), {
        ...attempt(id),
        syncedAt: at,
      });
      expected.set(id, at.toMillis());
    }
    await batch.commit();
    const pulls = () => callsTo('POST', '/sync/attempts/pull');

    const all = await pullAttempts({ mode: 'all' });
    expect(ids(all.docs)).toEqual([...expected.keys()]);
    expect(pulls().map((call) => Object.keys(call.body as object).sort())).toEqual([
      ['mode'],
      ['cursor', 'mode'],
      ['cursor', 'mode'],
    ]);
    expect(parsedAttempts(all.docs)).toHaveLength(205);

    const before = pulls().length;
    // The server reads SINCE_READ_OVERLAP_MS before after: from the second group on.
    const after = Date.UTC(2026, 10, 1) + 1000 + SINCE_READ_OVERLAP_MS;
    const since = await pullAttempts({ mode: 'since', after });
    // From the second group on: 164 records, each once, by syncedAt then id.
    expect(ids(since.docs)).toEqual([...expected.keys()].slice(41));
    expect(since.docs.every((doc) => doc.syncedAt === expected.get(doc.id))).toBe(true);
    const sincePages = pulls().slice(before);
    expect(sincePages).toHaveLength(2);
    expect(sincePages[1].body).toEqual({
      mode: 'since',
      after,
      cursor: expect.any(String),
    });

    // Ids too: an answer over the size budget names where the rest starts.
    const big = db.batch();
    const bigIds = ['big-1', 'big-2', 'big-3', 'big-4'];
    for (const id of bigIds) {
      big.set(db.doc(`users/${account.uid}/attempts/${id}`), {
        ...attempt(id),
        // Another version's field: the server sends it as stored, the browser decides.
        notes: 'x'.repeat(950_000),
        syncedAt: Timestamp.now(),
      });
    }
    await big.commit();
    const beforeIds = pulls().length;
    const byIds = await pullAttempts({ mode: 'ids', ids: bigIds });
    expect(ids(byIds.docs)).toEqual(bigIds);
    const idPages = pulls().slice(beforeIds);
    expect(idPages.length).toBeGreaterThan(1);
    expect(idPages[1].body).toEqual({
      mode: 'ids',
      ids: bigIds,
      cursor: expect.any(String),
    });
    expect(ids(parsedAttempts(byIds.docs))).toEqual(bigIds);
  });

  it("the largest upload uploadBatches makes gets through Next's body parser to the route", async () => {
    const account = await signUp('big-upload');
    signInAs(account);
    // Within every length cap (they count characters), past the 64 KB one (it counts UTF-8
    // bytes): the server answers for each and stores none, so the check spends no writes.
    const long = (index: number) => `${'題'.repeat(76)}${String(index).padStart(3, '0')}`;
    const padded = Array.from({ length: 30 }, (_, index) =>
      attempt(`padded-${index}`, {
        questionIds: Array.from({ length: 200 }, (__, question) => long(question)),
        answers: Object.fromEntries(
          Array.from({ length: 200 }, (__, question) => [long(question), question % 4]),
        ),
      }),
    );
    const [first] = uploadBatches(padded, SYNC_RECORD_LIMITS.attemptsPerPush);
    const size = new TextEncoder().encode(JSON.stringify({ attempts: first })).length;
    expect(size).toBeGreaterThan(SYNC_PUSH_BODY_BYTES * 0.9);
    expect(size).toBeLessThanOrEqual(SYNC_PUSH_BODY_BYTES);

    const results = await pushAttempts(first);
    expect(callsTo('POST', '/sync/attempts/push')[0].status).toBe(200);
    expect(results).toHaveLength(first.length);
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(new Set(results.map((result) => result.reason))).toEqual(
      new Set(['too-large']),
    );
  });
});

describe('sign-in (cloud-api.ts)', () => {
  it('a token the server refuses is refreshed once, and the call goes through', async () => {
    const account = await signUp('refresh');
    signInAs(account);
    account.idToken = 'eyJhbGciOiJub25lIn0.eyJleHBpcmVkIjp0cnVlfQ.';
    await expect(readDeletionLog()).resolves.toEqual({
      exists: false,
      attemptIds: [],
      syncedAt: null,
    });
    expect(callsTo('GET', '/sync/deletions').map((call) => call.status)).toEqual([
      401, 200,
    ]);
    expect(callsTo('GET', '/sync/deletions')[1].authorization).toBe(
      `Bearer ${account.idToken}`,
    );
  });
});

describe('筆記 (sync-api.ts → /sync/notes/*)', () => {
  it('push keeps the newest version, kept-newer hands the stored one back, pulls read every page', async () => {
    const account = await signUp('notes');
    signInAs(account);
    const first: SyncedNote = {
      questionId: Q1,
      content: '<p>第一則<strong>筆記</strong></p>',
      updatedAt: '2026-11-28T09:00:00.000Z',
    };
    const second: SyncedNote = {
      questionId: Q2,
      content: '<p>第二則</p>',
      updatedAt: '2026-11-28T09:05:00.000Z',
    };

    await expect(pushNotes([first, second])).resolves.toEqual([
      { questionId: Q1, status: 'written' },
      { questionId: Q2, status: 'written' },
    ]);
    expect(callsTo('POST', '/sync/notes/push')[0].body).toEqual({
      notes: [first, second],
    });
    const storedFirst = await stored(`users/${account.uid}/notes/${Q1}`);
    expect(storedFirst?.data).toEqual(first);
    millis(storedFirst?.syncedAt);
    expect((await stored(`users/${account.uid}/notes/${Q2}`))?.data).toEqual(second);

    // An older version from another device: the server keeps its own and sends it back.
    const results = await pushNotes([
      { ...first, content: '<p>舊的</p>', updatedAt: '2026-11-28T08:00:00.000Z' },
    ]);
    expect(results).toEqual([
      {
        questionId: Q1,
        status: 'kept-newer',
        server: { id: Q1, data: first, syncedAt: millis(storedFirst?.syncedAt) },
      },
    ]);
    expect(parseCloudNote(results[0].server!.data)).toEqual(first);
    expect((await stored(`users/${account.uid}/notes/${Q1}`))?.data).toEqual(first);
    // The same version again (an answer lost on the way): stored already.
    await expect(pushNotes([first])).resolves.toEqual([
      { questionId: Q1, status: 'written' },
    ]);

    const all = await pullNotes({ mode: 'all' });
    expect(all.docs.map((doc) => parseCloudNote(doc.data))).toEqual([first, second]);
    const since = await pullNotes({ mode: 'since', after: 0 });
    expect(since.docs.map((doc) => doc.id).sort()).toEqual([Q1, Q2]);

    // More notes than a page holds.
    const db = adminDb();
    const batch = db.batch();
    for (let index = 0; index < 120; index += 1) {
      const questionId = `struct-113-${String(index).padStart(3, '0')}`;
      batch.set(db.doc(`users/${account.uid}/notes/${questionId}`), {
        questionId,
        content: `筆記 ${index}`,
        updatedAt: '2026-11-27T00:00:00.000Z',
        syncedAt: Timestamp.fromMillis(Date.UTC(2026, 10, 2) + index),
      });
    }
    await batch.commit();
    const before = callsTo('POST', '/sync/notes/pull').length;
    const paged = await pullNotes({ mode: 'all' });
    expect(paged.docs).toHaveLength(122);
    expect(paged.docs.every((doc) => parseCloudNote(doc.data) !== null)).toBe(true);
    expect(callsTo('POST', '/sync/notes/pull').length - before).toBe(3);
    const pagedSince = await pullNotes({ mode: 'since', after: Date.UTC(2026, 10, 2) });
    expect(pagedSince.docs).toHaveLength(122);
  });

  it('a full batch of the longest notes goes up, and a full answer of them comes back', async () => {
    const account = await signUp('long-notes');
    signInAs(account);
    const content = (index: number, version: string) =>
      `<p>${version}${String(index).padStart(2, '0')}${'長'.repeat(19_990)}</p>`.slice(
        0,
        20_000,
      );
    const older: SyncedNote[] = Array.from({ length: 30 }, (_, index) => ({
      questionId: `law-113-${String(index + 1).padStart(2, '0')}`,
      content: content(index, '舊'),
      updatedAt: '2026-11-20T00:00:00.000Z',
    }));
    // The server holds a newer version of each: kept-newer, so the check spends no writes.
    const db = adminDb();
    const batch = db.batch();
    for (const note of older) {
      batch.set(db.doc(`users/${account.uid}/notes/${note.questionId}`), {
        ...note,
        content: content(Number(note.questionId.slice(-2)), '新'),
        updatedAt: '2026-11-28T00:00:00.000Z',
        syncedAt: Timestamp.now(),
      });
    }
    await batch.commit();

    const [first] = uploadBatches(older, SYNC_RECORD_LIMITS.notesPerPush);
    expect(first).toHaveLength(SYNC_RECORD_LIMITS.notesPerPush);
    expect(
      new TextEncoder().encode(JSON.stringify({ notes: first })).length,
    ).toBeGreaterThan(1_000_000);
    const results = await pushNotes(first);
    expect(callsTo('POST', '/sync/notes/push')[0].status).toBe(200);
    expect(results.map((result) => result.status)).toEqual(first.map(() => 'kept-newer'));
    for (const [index, result] of results.entries()) {
      expect(parseCloudNote(result.server!.data)).toEqual({
        questionId: first[index].questionId,
        content: content(Number(first[index].questionId.slice(-2)), '新'),
        updatedAt: '2026-11-28T00:00:00.000Z',
      });
    }
  });
});

describe('難題標記 (sync-api.ts → /sync/difficult)', () => {
  it('applies changes to the stored list and reads it back as stored', async () => {
    const account = await signUp('difficult');
    signInAs(account);
    await expect(readDifficult()).resolves.toEqual({
      exists: false,
      questionIds: [],
      updatedAt: null,
      syncedAt: null,
      valid: true,
    });

    const applied = await applyDifficult({ [Q2]: true, [Q1]: true });
    expect(callsTo('POST', '/sync/difficult')[0].body).toEqual({
      changes: { [Q2]: true, [Q1]: true },
    });
    expect(applied).toEqual({
      questionIds: [Q1, Q2],
      updatedAt: expect.any(String),
      syncedAt: null,
    });
    const first = await stored(`users/${account.uid}/settings/difficult`);
    expect(first?.data).toEqual({ questionIds: [Q1, Q2], updatedAt: applied.updatedAt });
    millis(first?.syncedAt);

    await expect(applyDifficult({ [Q1]: false, [Q3]: true })).resolves.toMatchObject({
      questionIds: [Q3, Q2].sort(),
    });
    const second = await stored(`users/${account.uid}/settings/difficult`);
    expect(second?.data.questionIds).toEqual([Q3, Q2].sort());
    millis((await stored(`users/${account.uid}/meta/syncMarker`))?.data.difficult);

    await expect(readDifficult()).resolves.toEqual({
      exists: true,
      questionIds: [Q3, Q2].sort(),
      updatedAt: second?.data.updatedAt,
      syncedAt: millis(second?.syncedAt),
      valid: true,
    });
  });

  it('a stored list this version cannot read is reported, and never written over', async () => {
    const account = await signUp('difficult-broken');
    signInAs(account);
    const path = `users/${account.uid}/settings/difficult`;
    await adminDb().doc(path).set({ questionIds: 'not-a-list', updatedAt: 'x' });

    await expect(readDifficult()).resolves.toEqual({
      exists: true,
      questionIds: null,
      updatedAt: 'x',
      syncedAt: null,
      valid: false,
    });
    const refused = await applyDifficult({ [Q1]: true }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(CloudApiError);
    expect(refused).toMatchObject({
      code: 'failed-precondition',
      reason: 'invalid-stored-difficult',
      status: 409,
    });
    expect((await stored(path))?.data).toEqual({
      questionIds: 'not-a-list',
      updatedAt: 'x',
    });
  });
});

/** A paper draft as the device stores it, `answered` questions long. */
function paperDraft(answered: number, startedAt = '2026-11-28T02:00:00.000Z') {
  const draft: Record<string, unknown> = {};
  for (let index = 0; index < answered; index += 1) {
    draft[`law-114-${String(index + 1).padStart(2, '0')}`] = {
      selected: index % 4,
      elapsedSeconds: 30 + index,
      startedAt,
    };
  }
  return JSON.stringify(draft);
}

const record = (
  payload: string | null,
  updatedAt: number,
  writer: string,
): ProgressRecord => ({ version: 1, payload, updatedAt, writer });

describe('未完成作答進度 (progress-sync-api.ts → /sync/progress)', () => {
  it('writes are compare-and-set, the keepalive form goes too, and reads follow every page', async () => {
    const account = await signUp('progress');
    signInAs(account);
    const desk = record(paperDraft(3), 2_000, 'desk-0001');

    await expect(writeCloudProgress(account.uid, 'paper-law-114', desk)).resolves.toEqual(
      desk,
    );
    const [write] = callsTo('POST', '/sync/progress');
    expect(write).toMatchObject({
      keepalive: false,
      body: { id: 'paper-law-114', record: desk },
    });
    const storedDesk = await stored(`users/${account.uid}/progress/paper-law-114`);
    expect(storedDesk?.data).toEqual(desk);
    millis(storedDesk?.syncedAt);
    millis((await stored(`users/${account.uid}/meta/syncMarker`))?.data.progress);

    // Leaving the page: small enough to outlive it.
    const leaving = record(null, 3_000, 'desk-0001');
    await expect(
      writeCloudProgress(account.uid, 'practice', leaving, { leaving: true }),
    ).resolves.toEqual(leaving);
    expect(callsTo('POST', '/sync/progress').at(-1)).toMatchObject({
      keepalive: true,
      body: { id: 'practice', record: leaving },
    });
    expect((await stored(`users/${account.uid}/progress/practice`))?.data).toEqual(
      leaving,
    );

    // An older version from a slower device: the server keeps the newer one and says which.
    const stale = record(paperDraft(1), 1_000, 'phone-0002');
    await expect(
      writeCloudProgress(account.uid, 'paper-law-114', stale),
    ).resolves.toEqual(desk);
    expect((await stored(`users/${account.uid}/progress/paper-law-114`))?.data).toEqual(
      desk,
    );

    // More than one answer holds: six drafts of about 700 KB each, the largest a payload may
    // be. One goes up the way the device sends it, escaped once more inside the JSON body.
    const db = adminDb();
    const big: Record<string, ProgressRecord> = {};
    for (const year of [108, 109, 110, 111, 112, 113]) {
      const id = `paper-law-${year}`;
      big[id] = record(paperDraft(7_500), 5_000 + year, 'desk-0001');
      expect(new TextEncoder().encode(big[id].payload ?? '').length).toBeGreaterThan(
        650_000,
      );
      if (year === 113) {
        await expect(writeCloudProgress(account.uid, id, big[id])).resolves.toEqual(
          big[id],
        );
        expect(callsTo('POST', '/sync/progress').at(-1)?.status).toBe(200);
        expect((await stored(`users/${account.uid}/progress/${id}`))?.data).toEqual(
          big[id],
        );
        continue;
      }
      await db.doc(`users/${account.uid}/progress/${id}`).set({
        ...big[id],
        syncedAt: Timestamp.now(),
      });
    }
    const before = sentCalls.length;
    const records = await readCloudProgress(account.uid);
    const reads = sentCalls.slice(before).map((call) => `${call.method} ${call.path}`);
    expect(reads[0]).toBe('GET /sync/progress');
    expect(reads.slice(1).length).toBeGreaterThan(0);
    for (const read of reads.slice(1))
      expect(read).toMatch(/^GET \/sync\/progress\/after\/[A-Za-z0-9_-]+$/);
    expect(records).toEqual({ ...big, 'paper-law-114': desk, practice: leaving });
    for (const [id, value] of Object.entries(records ?? {})) {
      expect(parseProgressRecord(id, value)).toEqual((records ?? {})[id]);
    }
  });

  it('an upload built on a version the server no longer holds gets that version back, whatever the clocks', async () => {
    const account = await signUp('progress-base');
    signInAs(account);
    const path = `users/${account.uid}/progress/paper-law-114`;
    const phone = record(paperDraft(2), 2_000, 'phone-0002');
    await expect(
      writeCloudProgress(account.uid, 'paper-law-114', phone),
    ).resolves.toEqual(phone);
    // A clock far ahead, but built on the desk's own older version: the phone's comes back.
    const desk = record(paperDraft(3), 9_000, 'desk-0001');
    const older = { updatedAt: 1_000, writer: 'desk-0001' };
    await expect(
      writeCloudProgress(account.uid, 'paper-law-114', desk, { base: older }),
    ).resolves.toEqual(phone);
    expect(callsTo('POST', '/sync/progress').at(-1)).toMatchObject({
      body: { id: 'paper-law-114', record: desk, base: older },
    });
    expect((await stored(path))?.data).toEqual(phone);
    // Built on the phone's (a re-sent or merged copy goes up this way): the server takes it.
    await expect(
      writeCloudProgress(account.uid, 'paper-law-114', desk, {
        base: { updatedAt: 2_000, writer: 'phone-0002' },
      }),
    ).resolves.toEqual(desk);
    expect((await stored(path))?.data).toEqual(desk);
  });

  it('listen reads every record after the baseline and only changed drafts on subsequent markers', async () => {
    const account = await signUp('progress-listen');
    signInAs(account);
    const first = record(paperDraft(2), 1_000, 'desk-0001');
    await writeCloudProgress(account.uid, 'paper-law-112', first);
    await writeCloudProgress(account.uid, 'paper-env-113', first);

    const received: Record<string, unknown>[] = [];
    const failures: unknown[] = [];
    const stop = listenCloudProgress(account.uid, {
      receive: (records) => received.push(records),
      fail: (cause) => failures.push(cause),
    });
    try {
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
      expect(received[0]).toEqual({ 'paper-law-112': first, 'paper-env-113': first });
      expect(callsTo('GET', '/sync/marker').length).toBeGreaterThan(0);

      // Another device moves the draft on; the next marker poll finds it.
      const later = record(paperDraft(4), 9_000, 'phone-0002');
      await writeCloudProgress(account.uid, 'paper-env-113', later);
      pollSyncMarkerSoon();
      await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 15_000 });
      expect(received[1]).toEqual({ 'paper-env-113': later });
      expect(callsTo('GET', '/sync/progress')).toHaveLength(1);
      expect(callsTo('POST', '/sync/progress/changes')).toHaveLength(1);
      expect(failures).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe('the sync marker (cloud-sync-marker.ts → /sync/marker)', () => {
  it('reports the kinds each write moved, after its baseline', async () => {
    const account = await signUp('marker');
    signInAs(account);
    const changes: string[][] = [];
    const errors: unknown[] = [];
    const subscription = subscribeSyncMarker(account.uid, {
      onChange: (kinds) => changes.push([...kinds].sort()),
      onError: (error) => errors.push(error),
    });
    try {
      await subscription.baseline;
      expect(callsTo('GET', '/sync/marker')).toHaveLength(1);
      expect(callsTo('GET', '/sync/marker')[0]).toMatchObject({
        status: 200,
        authorization: `Bearer ${account.idToken}`,
      });

      await pushNotes([
        { questionId: Q1, content: '筆記', updatedAt: '2026-11-28T10:00:00.000Z' },
      ]);
      pollSyncMarkerSoon();
      await vi.waitFor(() => expect(changes).toHaveLength(1), { timeout: 15_000 });
      expect(changes[0]).toEqual(['notes']);

      await pushAttempts([attempt('marker-1')]);
      await applyDifficult({ [Q1]: true });
      pollSyncMarkerSoon();
      await vi.waitFor(() => expect(changes).toHaveLength(2), { timeout: 15_000 });
      expect(changes[1]).toEqual(['attempts', 'difficult']);

      await deleteAttempts(['marker-1']);
      pollSyncMarkerSoon();
      await vi.waitFor(() => expect(changes).toHaveLength(3), { timeout: 15_000 });
      expect(changes[2]).toEqual(['attempts', 'deletions']);
      expect(errors).toEqual([]);
    } finally {
      subscription.unsubscribe();
    }
  });
});
