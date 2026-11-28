import { CloudApiError, cloudFetch } from '@/lib/cloud-api';
import { createVisiblePoller } from '@/lib/cloud-poll';
import { parsePushMessageJson, type PushMessage } from '@/lib/push-messages';
import type { PushReceiptResult, PushTransport } from '@/lib/push-transport';

/**
 * Announcements through /api/cloud: a poll in place of the realtime listener, and one small
 * POST per receipt. Both lists are CDN copies (5 minutes; 30 s in test mode), so a visible
 * tab asking every 5 minutes seldom reaches Firestore at all.
 */

/** As long as the CDN keeps the live list: asking more often would find the same copy. */
export const ANNOUNCEMENT_POLL_MS = 5 * 60_000;
/** A tab coming back asks at once only when the last answer is at least this old. */
export const ANNOUNCEMENT_MIN_GAP_MS = 30_000;

/** A 200 this version cannot read (a proxy's page, a shape it does not know): a failed call. */
function unreadable(what: string) {
  return new CloudApiError({
    code: 'unavailable',
    message: `The ${what} answer could not be read`,
    status: 200,
  });
}

function readMessages(answer: unknown): PushMessage[] {
  const list =
    answer && typeof answer === 'object'
      ? (answer as { messages?: unknown }).messages
      : undefined;
  if (!Array.isArray(list)) throw unreadable('announcements');
  const now = Date.now();
  return list.flatMap((item) => parsePushMessageJson(item, now) ?? []);
}

function readResult(answer: unknown): PushReceiptResult {
  const { delivered, read, alreadyRead } = (
    answer && typeof answer === 'object' ? answer : {}
  ) as Record<string, unknown>;
  if (
    typeof delivered !== 'boolean' ||
    typeof read !== 'boolean' ||
    typeof alreadyRead !== 'boolean'
  ) {
    throw unreadable('receipt');
  }
  return { delivered, read, alreadyRead };
}

/**
 * Only for where Firebase runs (getFirebaseServices() non-null): cloudFetch refuses without
 * fetching anywhere else, and the page does not create this transport there.
 */
export function apiPushTransport(): PushTransport {
  return {
    subscribe(test, next, error) {
      let open = true;
      const poller = createVisiblePoller({
        intervalMs: ANNOUNCEMENT_POLL_MS,
        minGapMs: ANNOUNCEMENT_MIN_GAP_MS,
        async run(signal) {
          // Offline, a poll could only fail: the last answer stays, and going online asks at once.
          if (navigator.onLine === false) return;
          const messages = readMessages(
            await cloudFetch<unknown>(test ? '/announcements/test' : '/announcements', {
              signal,
            }),
          );
          // Every answer is the server's (or its CDN copy): none is unconfirmed.
          if (open) next(messages, false);
        },
        onError(reason) {
          // A failed poll ends the subscription, as a failed listener did: the page decides
          // when to subscribe again (its backoff, going online, a reload), so nothing here
          // retries on its own.
          if (open) {
            open = false;
            poller.stop();
            error(reason);
          }
          return null;
        },
      });
      poller.start();
      return () => {
        open = false;
        poller.stop();
      };
    },
    async record(receipt, browserId) {
      try {
        return readResult(
          await cloudFetch<unknown>('/announcements/receipt', {
            method: 'POST',
            body: {
              messageId: receipt.id,
              status: receipt.status,
              receiptId: `${receipt.status}_${browserId}`,
              read: receipt.read,
            },
          }),
        );
      } catch (reason) {
        // Withdrawn, expired or moved to the other stage since it was shown: nothing to count,
        // and nothing to catch up on later.
        if (
          reason instanceof CloudApiError &&
          reason.code === 'not-found' &&
          reason.reason === 'no-announcement'
        ) {
          return { delivered: false, read: false, alreadyRead: false };
        }
        throw reason;
      }
    },
  };
}
