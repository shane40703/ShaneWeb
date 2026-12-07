import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { parsePushMessage, type PushStatus } from '@/lib/push-messages';
import type { PushReceiptResult } from '@/lib/push-transport';
import { CloudError } from './errors.server';
import type { CloudContext } from './handler.server';
import { sizeUnits } from './metered.server';
import type { CloudRouteTable } from './router.server';

/**
 * 公告 (pushMessages). The owner writes them in the Firebase Console only, so nothing here
 * writes an announcement. The two lists are public CDN copies: a visitor's poll costs
 * Firestore one query per cache period and region, not one per visitor. Receipts keep the
 * per-message 送達／已讀 totals the owner reads in the Console, under exactly the checks
 * firestore.rules made (validStats and validReceipt).
 */

export const ANNOUNCEMENTS_CACHE_TAG = 'cloud-announcements';
/** The page shows one at a time, earliest expiry first; more live at once is not a plan. */
export const ANNOUNCEMENT_LIST_LIMIT = 20;
/** Attempts of one receipt transaction, each of a single SDK attempt (see recordReceipt). */
export const RECEIPT_ATTEMPTS = 3;
/**
 * The most an announcement read is reserved at: up to 2000 characters of text (6000 bytes as
 * UTF-8), the stage, expiry and the legacy counters, with room. A receipt is far smaller.
 */
const ANNOUNCEMENT = { maxDocBytes: 12 * 1024 } as const;

const LIVE_ONLY: readonly PushStatus[] = ['live'];
const TEST_AND_LIVE: readonly PushStatus[] = ['live', 'test'];
/** A random browser token per stage, never an account identifier (as the rules required). */
const RECEIPT_ID = /^(test|live)_[a-f0-9-]{36}$/;

function messages(db: Firestore) {
  return db.collection('pushMessages');
}

/**
 * The announcements `stages` may see, checked exactly as the page checks them: only id,
 * stage, text and expiry leave the server, never the legacy counters on the document.
 */
async function listAnnouncements(
  ctx: CloudContext<'none'>,
  stages: readonly PushStatus[],
) {
  const collection = messages(ctx.db);
  const query = (
    stages.length === 1
      ? collection.where('status', '==', stages[0])
      : collection.where('status', 'in', [...stages])
  )
    .where('expiresAt', '>', Timestamp.fromMillis(ctx.now.getTime()))
    .orderBy('expiresAt', 'asc')
    .select('status', 'expiresAt', 'message');
  const snapshot = await ctx.fs.query(query, {
    limit: ANNOUNCEMENT_LIST_LIMIT,
    ...ANNOUNCEMENT,
  });
  const now = ctx.now.getTime();
  return {
    messages: snapshot.docs.flatMap((document) => {
      const message = parsePushMessage(document.id, document.data(), now);
      return message && stages.includes(message.status) ? [message] : [];
    }),
  };
}

export interface ReceiptReport {
  messageId: string;
  status: PushStatus;
  /** `${status}_${browserId}` */
  receiptId: string;
  read: boolean;
}

/** What Firestore accepts as a document id; anything else could address another path. */
function isDocumentId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 1500 &&
    !value.includes('/') &&
    value !== '.' &&
    value !== '..' &&
    !/^__.*__$/.test(value)
  );
}

/** Other fields are ignored: counts come only from what is stored. */
export function readReceiptReport(body: unknown): ReceiptReport {
  const { messageId, status, receiptId, read } = (
    body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  ) as Record<string, unknown>;
  if (
    !isDocumentId(messageId) ||
    (status !== 'test' && status !== 'live') ||
    typeof receiptId !== 'string' ||
    !RECEIPT_ID.test(receiptId) ||
    !receiptId.startsWith(`${status}_`) ||
    typeof read !== 'boolean'
  ) {
    throw new CloudError(
      'invalid-argument',
      'A receipt is { messageId, status, receiptId: "<status>_<browser id>", read }',
      { reason: 'bad-receipt' },
    );
  }
  return { messageId, status, receiptId, read };
}

/** Lost to another transaction on the same documents; REST reports it as HTTP 409. */
const ABORTED = new Set<unknown>([10, 409]);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One receipt in one transaction over the announcement and this browser's receipt only. The
 * stage's stats document, which every visitor's receipt changes, is never read: its counters
 * move by increments in the same commit, so visitors counting at once do not abort each
 * other. The announcement itself is never written (every visitor's list includes it).
 * Null when the announcement is missing, expired, unreadable or at another stage.
 */
async function countReceipt(
  ctx: CloudContext<'none'>,
  report: ReceiptReport,
): Promise<PushReceiptResult | null> {
  const parent = messages(ctx.db).doc(report.messageId);
  const receipt = parent.collection('receipts').doc(report.receiptId);
  const stats = parent.collection('stats').doc(report.status);
  const now = ctx.now.getTime();
  return ctx.fs.transaction(
    async (transaction) => {
      const [parentSnapshot, receiptSnapshot] = await transaction.getAll(
        [parent, receipt],
        ANNOUNCEMENT,
      );
      const data = parentSnapshot.exists ? parentSnapshot.data() : undefined;
      const message = data ? parsePushMessage(parent.id, data, now) : null;
      if (!message || message.status !== report.status) return null;
      const previous = receiptSnapshot.exists ? receiptSnapshot.data() : undefined;
      const wasRead = previous?.read === true;
      const delivered = !receiptSnapshot.exists;
      // Read only ever goes from false to true.
      const read = report.read && (delivered || previous?.read === false);
      if (!delivered && !read)
        return { delivered: false, read: false, alreadyRead: wasRead };
      // Both counters stay integers on the document, as the rules required; +0 creates a
      // missing one.
      transaction.set(
        stats,
        {
          delivered: FieldValue.increment(delivered ? 1 : 0),
          read: FieldValue.increment(read ? 1 : 0),
          lastReceiptId: report.receiptId,
        },
        { merge: true },
      );
      transaction.set(receipt, {
        status: report.status,
        delivered: true,
        read: report.read || wasRead,
      });
      return { delivered, read, alreadyRead: report.read || wasRead };
    },
    // One SDK attempt per call: over REST the SDK waits 30–90 s before retrying an aborted
    // transaction, longer than this function may run. recordReceipt retries within a second.
    { maxAttempts: 1, maxReads: 2 * sizeUnits(ANNOUNCEMENT.maxDocBytes), maxWrites: 2 },
  );
}

/** The receipt's first report counts a delivery, its first read a read; repeats count nothing. */
export async function recordReceipt(
  ctx: CloudContext<'none'>,
  report: ReceiptReport,
): Promise<PushReceiptResult> {
  for (let attempt = 1; ; attempt += 1) {
    let result: PushReceiptResult | null;
    try {
      result = await countReceipt(ctx, report);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (attempt >= RECEIPT_ATTEMPTS || !ABORTED.has(code)) throw error;
      // Doubling with jitter, so two attempts that collided stop colliding: under 0.5 s in all.
      await pause(100 * 2 ** (attempt - 1) * (0.5 + Math.random()));
      continue;
    }
    if (!result) {
      throw new CloudError(
        'not-found',
        'No current announcement with this id at this stage',
        { reason: 'no-announcement' },
      );
    }
    return result;
  }
}

export const announcementRoutes: CloudRouteTable = [
  {
    path: '/announcements',
    route: {
      methods: ['GET'],
      auth: 'none',
      rate: 'anonymous',
      cache: {
        cdnMaxAge: 300,
        staleWhileRevalidate: 60,
        tags: () => [ANNOUNCEMENTS_CACHE_TAG],
      },
      handle: (ctx) => listAnnouncements(ctx, LIVE_ONLY),
    },
  },
  {
    // Test mode is a public preview, not a secret: a second cache key with a short life, so
    // a reload about a minute after the author adds a test notice shows it.
    path: '/announcements/test',
    route: {
      methods: ['GET'],
      auth: 'none',
      rate: 'anonymous',
      cache: {
        cdnMaxAge: 30,
        staleWhileRevalidate: 30,
        tags: () => [ANNOUNCEMENTS_CACHE_TAG],
      },
      handle: (ctx) => listAnnouncements(ctx, TEST_AND_LIVE),
    },
  },
  {
    path: '/announcements/receipt',
    route: {
      methods: ['POST'],
      auth: 'none',
      rate: 'anonymous',
      maxBodyBytes: 4096,
      handle: (ctx, req) => recordReceipt(ctx, readReceiptReport(req.body)),
    },
  },
];
