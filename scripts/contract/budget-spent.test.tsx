/**
 * Runs only after scripts/test-api-smoke.ts has spent the day's writes (CONTRACT_PHASE=
 * budget-spent): what the browser's own code makes of the server's refusal. Every upload fails
 * as paused (resource-exhausted, daily-budget) until the next Pacific midnight, 討論區 writes
 * wait with that time on screen, receipts wait for it too (their share of requests without an
 * account says anonymous-budget), and reads go on.
 */
import { act, renderHook } from '@testing-library/react';
import { randomUUID } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { CloudApiError, isCloudPaused } from '@/lib/cloud-api';
import { discussionPausedMessage } from '@/lib/discussion-posts';
import { writeCloudProgress } from '@/lib/progress-sync-api';
import { apiPushTransport } from '@/lib/push-messages-api';
import { pushBrowserId } from '@/lib/push-messages';
import {
  forgetSharedDiscussions,
  useDiscussionPublisher,
  useSharedDiscussions,
} from '@/lib/shared-discussions';
import {
  applyDifficult,
  deleteAttempts,
  pushAttempts,
  pushNotes,
  readDeletionLog,
  readDifficult,
} from '@/lib/sync-api';
import { nextUsageReset } from '@/server/cloud/day.server';
import { AppStateProvider } from '@/state/app-state';
import { callsTo, signInAs } from './browser';
import { adminDb, signUp } from './environment';

const QUESTION = 'law-114-01';

/** The next Pacific midnight, read on both sides of the calls in case one passes. */
function resetTimes() {
  const times = [nextUsageReset(new Date()).getTime()];
  return {
    times,
    again: () => times.push(nextUsageReset(new Date()).getTime()),
  };
}

function expectPaused(failure: unknown, resets: number[], reason = 'daily-budget') {
  expect(failure).toBeInstanceOf(CloudApiError);
  expect(failure).toMatchObject({
    code: 'resource-exhausted',
    reason,
    status: 503,
  });
  expect(isCloudPaused(failure)).toBe(true);
  expect(resets).toContain((failure as CloudApiError).retryAt);
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <AppStateProvider>{children}</AppStateProvider>
);

describe('a spent daily budget, as the browser sees it', () => {
  it('every personal upload fails as paused until the next Pacific midnight, and reads go on', async () => {
    const account = await signUp('spent');
    signInAs(account);
    const resets = resetTimes();
    const failures = await Promise.all([
      pushAttempts([
        {
          id: 'spent-1',
          mode: 'practice',
          subject: 'law',
          year: null,
          questionIds: [QUESTION],
          answers: { [QUESTION]: 1 },
          startedAt: '2026-11-28T00:00:00.000Z',
          submittedAt: '2026-11-28T00:01:00.000Z',
          elapsedSeconds: 60,
          correctCount: 1,
          wrongCount: 0,
          unansweredCount: 0,
        },
      ]).catch((error: unknown) => error),
      pushNotes([
        { questionId: QUESTION, content: '筆記', updatedAt: '2026-11-28T00:00:00.000Z' },
      ]).catch((error: unknown) => error),
      applyDifficult({ [QUESTION]: true }).catch((error: unknown) => error),
      deleteAttempts(['spent-0']).catch((error: unknown) => error),
      writeCloudProgress(account.uid, 'practice', {
        version: 1,
        payload: null,
        updatedAt: 1,
        writer: 'desk-0001',
      }).catch((error: unknown) => error),
    ]);
    resets.again();
    for (const failure of failures) expectPaused(failure, resets.times);

    // What only reads keeps working.
    await expect(readDeletionLog()).resolves.toEqual({
      exists: false,
      attemptIds: [],
      syncedAt: null,
    });
    await expect(readDifficult()).resolves.toMatchObject({ exists: false, valid: true });
    const stored = await adminDb().collection(`users/${account.uid}/attempts`).get();
    expect(stored.size).toBe(0);
  });

  it('討論區 writes wait, saying until when, and every write on the page waits with them', async () => {
    const account = await signUp('spent-discussions');
    signInAs(account);
    forgetSharedDiscussions();
    const resets = resetTimes();
    const view = renderHook(
      () => ({
        publisher: useDiscussionPublisher(QUESTION),
        question: useSharedDiscussions(QUESTION),
      }),
      { wrapper },
    );
    let failure: unknown = null;
    await act(async () => {
      failure = await view.result.current.publisher
        .publish('question', '<p>契約測試：額度用完時的投稿</p>')
        .catch((error: unknown) => error);
    });
    resets.again();
    expect(callsTo('POST', '/discussions/posts')[0]).toMatchObject({ status: 503 });
    const until = view.result.current.publisher.pausedUntil;
    expect(resets.times).toContain(until);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(discussionPausedMessage(until!));
    expect(view.result.current.publisher.paused).toBe(true);
    expect(view.result.current.question).toMatchObject({
      paused: true,
      pausedUntil: until,
    });
    view.unmount();
    forgetSharedDiscussions();
  });

  it('a receipt waits for the reset too', async () => {
    signInAs(null);
    const id = `contract-spent-${randomUUID().slice(0, 8)}`;
    const expiresAt = Date.now() + 30 * 60_000;
    const ref = adminDb().doc(`pushMessages/${id}`);
    await ref.set({
      message: '契約測試：額度用完時的公告',
      status: 'live',
      expiresAt: Timestamp.fromMillis(expiresAt),
    });
    try {
      const resets = resetTimes();
      const failure = await apiPushTransport()
        .record(
          { id, status: 'live', message: '', expiresAt, read: true, pending: true },
          pushBrowserId(),
        )
        .catch((error: unknown) => error);
      resets.again();
      expectPaused(failure, resets.times, 'anonymous-budget');
      expect((await ref.collection('receipts').get()).size).toBe(0);
    } finally {
      await adminDb().recursiveDelete(ref);
    }
  });
});
