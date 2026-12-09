import type { NextApiRequest } from 'next';
import {
  FieldPath,
  FieldValue,
  type DocumentSnapshot,
  type Firestore,
} from 'firebase-admin/firestore';
import {
  parseCloudAccountPreferences,
  type AccountPreferences,
} from '@/lib/account-preferences';
import {
  keepsStoredProgress,
  MAX_PROGRESS_BYTES,
  parseProgressRecord,
  validProgressId,
  type ProgressRecord,
  type ProgressVersion,
} from '@/lib/progress-sync';
import { FULL_READ_REASON_HEADER, fullReadReason } from '@/lib/sync-read-reasons';
import { subjects, years } from '@/question-bank/catalog';
import { CloudError } from './errors.server';
import type { CloudContext } from './handler.server';
import {
  MAX_DOCUMENT_BYTES,
  sizeUnits,
  toRawDoc,
  type MeteredTransaction,
  type RawDoc,
} from './metered.server';
import type { CloudRouteTable } from './router.server';
import {
  logPull,
  logSyncedAtGaps,
  pull,
  readSince,
  syncedAtGap,
} from './sync-records.server';
import { bumpSyncMarker } from './sync.server';

/**
 * 介面偏好 (users/{uid}/settings/interface) and 未完成作答進度 (users/{uid}/progress/*) under
 * /api/cloud/sync, uid from the verified token only. Both keep exactly the fields the old
 * rules accepted, since old tabs read and write the same documents until the deny-all rules
 * ship. Every write moves the account's sync marker in the same commit, so the account's other
 * tabs and devices know to read again.
 */

/**
 * Progress ids are 'practice' and 'paper-<subject>-<yyy>' of the catalog's papers: 65 at
 * most. A page reads five records, about what an answer can carry of the largest ones: every
 * record read is billed by its size, sent or not.
 */
export const PROGRESS_PAGE_SIZE = 5;
/** A payload of 700 000 bytes, the record's other fields and its name: what a write stays within. */
const PROGRESS_DOC_BYTES = MAX_PROGRESS_BYTES + 4 * 1024;
const PROGRESS_UNITS = sizeUnits(PROGRESS_DOC_BYTES);
/**
 * Reads of these documents reserve Firestore's own limit, not the server's: the old rules let a
 * tab store 700 000 characters (up to 1 MiB) of progress and palette strings of any length, so a
 * document written before the deny-all rules may be bigger than anything this server writes.
 */
const LEGACY_READ = { maxDocBytes: MAX_DOCUMENT_BYTES } as const;
const LEGACY_UNITS = sizeUnits(MAX_DOCUMENT_BYTES);
/**
 * Vercel refuses a function answer over 4.5 MB, and a payload may be 700 000 bytes: a page
 * stops adding records past this much JSON and names where the next page starts.
 */
export const PROGRESS_ANSWER_BUDGET_BYTES = 3_500_000;
/**
 * One record per upload: a 700 000-byte payload, escaped once more inside the JSON body, fits
 * with room to spare. Next's bodyParser stops at 2 MB anyway.
 */
const PROGRESS_BODY_BYTES = 2 * 1024 * 1024;
/** Two palettes of six colours and two numbers. */
const PREFERENCES_BODY_BYTES = 8 * 1024;
/** Tries of one progress transaction in all, each a single SDK attempt (see inTransaction). */
export const PROGRESS_ATTEMPTS = 3;

const PREFERENCE_FIELDS = [
  'mode',
  'customPalettes',
  'questionFontSize',
  'optionFontSize',
];
const RECORD_FIELDS = ['version', 'payload', 'updatedAt', 'writer'];
const BASE_FIELDS = ['updatedAt', 'writer'];

function interfaceRef(db: Firestore, uid: string) {
  return db.collection('users').doc(uid).collection('settings').doc('interface');
}

function progressOf(db: Firestore, uid: string) {
  return db.collection('users').doc(uid).collection('progress');
}

function badRequest(reason: string, message: string) {
  return new CloudError('invalid-argument', message, { reason });
}

function jsonBody(req: NextApiRequest): Record<string, unknown> {
  let body: unknown = req.body;
  if (typeof body === 'string' && body) {
    try {
      body = JSON.parse(body);
    } catch {
      body = null;
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('invalid-body', 'The body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

/** 'practice', or the progress of one of the catalog's papers. */
export function catalogProgressId(id: string) {
  if (!validProgressId(id)) return false;
  if (id === 'practice') return true;
  const [, subject, year] = id.split('-');
  return subjects.some((known) => known.id === subject) && years.includes(Number(year));
}

function hasExactly(value: object, fields: readonly string[]) {
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => keys.includes(field));
}

/**
 * The preferences of a PUT body: exactly the four fields a device has, each palette with the
 * contrast the theme editor demands. The old rules took any strings; this takes what the
 * browser would apply.
 */
export function readPreferencesUpload(body: Record<string, unknown>): AccountPreferences {
  const value = body.preferences;
  const preferences = parseCloudAccountPreferences(value);
  if (
    !preferences ||
    !hasExactly(value as object, PREFERENCE_FIELDS) ||
    !Object.keys((value as { customPalettes: object }).customPalettes).every(
      (mode) => mode === 'light' || mode === 'dark',
    )
  ) {
    throw badRequest(
      'invalid-preferences',
      'Preferences are { mode, customPalettes, questionFontSize, optionFontSize } with sizes 14–24 and palettes that pass the contrast check',
    );
  }
  return preferences;
}

/** The stored fields besides syncedAt, as the old tabs' setDoc wrote them. */
export function interfaceDocument(preferences: AccountPreferences, now: Date) {
  return {
    mode: preferences.mode,
    customPalettes: { ...preferences.customPalettes },
    questionFontSize: preferences.questionFontSize,
    optionFontSize: preferences.optionFontSize,
    updatedAt: now.toISOString(),
  };
}

async function readInterface(ctx: CloudContext<'required'>) {
  const snapshot = await ctx.fs.getDoc(interfaceRef(ctx.db, ctx.uid), LEGACY_READ);
  if (!snapshot.exists) return { exists: false, data: null, syncedAt: null };
  // As stored, even when this version cannot parse it: the browser decides.
  const { data, syncedAt } = toRawDoc(snapshot);
  return { exists: true, data, syncedAt };
}

async function writeInterface(ctx: CloudContext<'required'>, req: NextApiRequest) {
  const data = interfaceDocument(readPreferencesUpload(jsonBody(req)), ctx.now);
  const ref = interfaceRef(ctx.db, ctx.uid);
  await ctx.fs.commitBatch(
    (batch) => {
      // A whole-document replace, as the old tabs' setDoc without merge.
      batch.set(ref, { ...data, syncedAt: FieldValue.serverTimestamp() });
      bumpSyncMarker(batch, ctx.uid, ['interface']);
    },
    { writes: 2 },
  );
  return { data, syncedAt: null };
}

export interface ProgressUpload {
  id: string;
  record: ProgressRecord;
  /**
   * The server version the record was built on: null when the browser has seen none, undefined
   * from a tab that does not send one (then the versions alone decide, as before).
   */
  base?: ProgressVersion | null;
}

/** An upload's base, checked like the record's own updatedAt and writer. */
function readProgressBase(value: unknown): ProgressVersion | null | undefined {
  if (value === undefined || value === null) return value;
  const base = value as Record<string, unknown>;
  if (
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !hasExactly(base, BASE_FIELDS) ||
    typeof base.updatedAt !== 'number' ||
    !Number.isSafeInteger(base.updatedAt) ||
    base.updatedAt < 0 ||
    typeof base.writer !== 'string' ||
    base.writer.length < 1 ||
    base.writer.length > 80
  ) {
    throw badRequest(
      'invalid-progress',
      'A progress base is null or exactly { updatedAt, writer }',
    );
  }
  return { updatedAt: base.updatedAt, writer: base.writer };
}

/**
 * One progress record of a POST body, checked as the rules did plus what the browser checks
 * before adopting a record: another device that receives a payload it cannot parse stops
 * syncing all its progress.
 */
export function readProgressUpload(body: Record<string, unknown>): ProgressUpload {
  const { id, record } = body;
  if (typeof id !== 'string' || !catalogProgressId(id)) {
    throw badRequest(
      'invalid-progress-id',
      "A progress id is 'practice' or 'paper-<subject>-<yyy>' of a catalog paper",
    );
  }
  const shape = 'A progress record is exactly { version, payload, updatedAt, writer }';
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw badRequest('invalid-progress', shape);
  }
  const value = record as Record<string, unknown>;
  const { version, payload, updatedAt, writer } = value;
  if (
    !hasExactly(value, RECORD_FIELDS) ||
    version !== 1 ||
    typeof updatedAt !== 'number' ||
    !Number.isSafeInteger(updatedAt) ||
    updatedAt < 0 ||
    typeof writer !== 'string' ||
    writer.length < 1 ||
    writer.length > 80 ||
    (payload !== null && typeof payload !== 'string')
  ) {
    throw badRequest('invalid-progress', shape);
  }
  // Bytes, as the browser measures them: the rules counted characters.
  if (
    typeof payload === 'string' &&
    Buffer.byteLength(payload, 'utf8') > MAX_PROGRESS_BYTES
  ) {
    throw badRequest(
      'progress-too-large',
      `A progress payload is at most ${MAX_PROGRESS_BYTES} bytes`,
    );
  }
  const parsed = parseProgressRecord(id, value);
  if (!parsed) {
    throw badRequest('invalid-progress', 'The progress payload cannot be read back');
  }
  // Stored as the browser reads it back (normalizeProgress): a daily set keeps only the fields
  // the app reads; a paper draft keeps each entry that parses as it came, extra fields and keys
  // included, so a newer app's fields outlive an older device. Either way the record is billed
  // by its size and stays within 700 000 bytes.
  if (
    parsed.payload !== null &&
    Buffer.byteLength(parsed.payload, 'utf8') > MAX_PROGRESS_BYTES
  ) {
    throw badRequest(
      'progress-too-large',
      `A progress payload is at most ${MAX_PROGRESS_BYTES} bytes`,
    );
  }
  return {
    id,
    record: { version: 1, payload: parsed.payload, updatedAt, writer },
    base: readProgressBase(body.base),
  };
}

/** Lost to another transaction on the same document; REST reports it as HTTP 409. */
const ABORTED = new Set<unknown>([10, 409, 'aborted']);

/**
 * One metered transaction, tried again only when Firestore aborted it (nothing was written
 * then), after a short jittered pause: over REST the SDK's own retry waits 30–90 s, past what
 * the route may run. A commit whose outcome is unknown (a timeout) is never tried again.
 */
async function inTransaction<T>(
  ctx: CloudContext,
  run: (transaction: MeteredTransaction) => Promise<T>,
  bounds: { maxReads: number; maxWrites: number },
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await ctx.fs.transaction(run, { maxAttempts: 1, ...bounds });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (attempt >= PROGRESS_ATTEMPTS || !ABORTED.has(code)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 100 * 2 ** (attempt - 1) * (0.5 + Math.random())),
      );
    }
  }
}

/**
 * Compare-and-set on (updatedAt, then writer), as the browser's transaction did, and on the
 * version the upload was built on (keepsStoredProgress): the server keeps a newer or equal
 * version, and another device's version the upload never saw whatever the clocks say. Then
 * nothing is written, the marker stays, and the answer carries the version the server keeps,
 * which the browser takes or asks about. A stored document that does not parse is never
 * overwritten.
 */
async function writeProgress(
  ctx: CloudContext<'required'>,
  { id, record, base }: ProgressUpload,
) {
  const ref = progressOf(ctx.db, ctx.uid).doc(id);
  return inTransaction(
    ctx,
    async (transaction): Promise<{ record: ProgressRecord; written: boolean }> => {
      const snapshot = await transaction.get(ref, LEGACY_READ);
      const stored = snapshot.exists ? snapshot.data() : undefined;
      const current = stored ? parseProgressRecord(id, stored) : null;
      if (stored && !current) {
        throw new CloudError(
          'failed-precondition',
          'The stored progress cannot be read; it is kept as it is',
          { reason: 'invalid-stored-progress' },
        );
      }
      if (current && keepsStoredProgress(current, record, base)) {
        return { record: current, written: false };
      }
      // A full replace with the server's time, as the rules required (syncedAt == request.time).
      transaction.set(ref, { ...record, syncedAt: FieldValue.serverTimestamp() });
      bumpSyncMarker(transaction, ctx.uid, ['progress']);
      return { record, written: true };
    },
    // A rewrite of the record read here counts only what it adds (see writeUnits).
    { maxReads: LEGACY_UNITS, maxWrites: PROGRESS_UNITS + 1 },
  );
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

/** Opaque to the browser: the id of the last record a page carried, as base64url JSON. */
export function encodeProgressCursor(id: string) {
  return Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
}

export function decodeProgressCursor(cursor: string) {
  if (/^[A-Za-z0-9_-]{1,2100}$/.test(cursor)) {
    try {
      const id = (
        JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
          id?: unknown;
        } | null
      )?.id;
      if (isDocumentId(id)) return id;
    } catch {
      // Not ours: refused below.
    }
  }
  throw badRequest('invalid-cursor', 'Not a cursor this route gave');
}

export interface ProgressPage {
  records: RawDoc[];
  nextCursor: string | null;
}

/**
 * The records of one page, in document order, as stored (the browser decides what it can
 * read). A page holds at least one record, so paging always moves on; past `budgetBytes` of
 * JSON the rest waits for the next page. `full`: the query returned all it was allowed to, so
 * more may follow.
 */
export function progressPage(
  docs: readonly Pick<DocumentSnapshot, 'id' | 'data'>[],
  { full, budgetBytes }: { full: boolean; budgetBytes: number },
): ProgressPage {
  const records: RawDoc[] = [];
  let bytes = 0;
  for (const doc of docs) {
    const record = toRawDoc(doc);
    const size = Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (records.length && bytes + size > budgetBytes) {
      return { records, nextCursor: encodeProgressCursor(records.at(-1)!.id) };
    }
    records.push(record);
    bytes += size;
  }
  return {
    records,
    nextCursor: full && records.length ? encodeProgressCursor(records.at(-1)!.id) : null,
  };
}

export interface SyncSettingsRouteOptions {
  progressPageSize?: number;
  answerBudgetBytes?: number;
}

export function createSyncSettingsRoutes({
  progressPageSize = PROGRESS_PAGE_SIZE,
  answerBudgetBytes = PROGRESS_ANSWER_BUDGET_BYTES,
}: SyncSettingsRouteOptions = {}): CloudRouteTable {
  /** A page of every record: a listen's first read, its reason in a header (no body on a GET). */
  async function readProgress(
    ctx: CloudContext<'required'>,
    req: NextApiRequest,
    cursor: string | null,
  ) {
    const after = cursor === null ? null : decodeProgressCursor(cursor);
    logPull(ctx, {
      mode: 'all',
      next: after !== null,
      reason: fullReadReason(req.headers[FULL_READ_REASON_HEADER.toLowerCase()]),
    });
    const progress = progressOf(ctx.db, ctx.uid);
    let query = progress.orderBy(FieldPath.documentId());
    if (after !== null) query = query.startAfter(after);
    const snapshot = await ctx.fs.query(query, {
      limit: progressPageSize,
      ...LEGACY_READ,
    });
    const page = progressPage(snapshot.docs, {
      full: snapshot.size >= progressPageSize,
      budgetBytes: answerBudgetBytes,
    });
    logSyncedAtGaps(
      ctx,
      progress.id,
      page.records.map((record, index) => syncedAtGap(snapshot.docs[index], record)),
    );
    return { ...page, readTime: Math.floor(snapshot.readTime.toMillis()) };
  }

  return [
    {
      path: '/sync/interface',
      route: {
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        handle: readInterface,
      },
    },
    {
      path: '/sync/interface',
      route: {
        methods: ['PUT'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: PREFERENCES_BODY_BYTES,
        handle: writeInterface,
      },
    },
    {
      path: '/sync/progress',
      route: {
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        handle: (ctx, req) => readProgress(ctx, req, null),
      },
    },
    {
      path: '/sync/progress',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: PROGRESS_BODY_BYTES,
        handle: (ctx, req) => writeProgress(ctx, readProgressUpload(jsonBody(req))),
      },
    },
    {
      // The pages after the first; the cursor is what the previous page answered.
      path: '/sync/progress/after/:cursor',
      route: {
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        handle: (ctx, req) => readProgress(ctx, req, ctx.params.cursor ?? ''),
      },
    },
    {
      path: '/sync/progress/changes',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: 8 * 1024,
        async handle(ctx, req) {
          const { docs, nextCursor, readTime } = await pull(
            ctx,
            progressOf(ctx.db, ctx.uid),
            readSince(jsonBody(req)),
            {
              pageSize: progressPageSize,
              budget: answerBudgetBytes,
              ...LEGACY_READ,
            },
          );
          return { records: docs, nextCursor, readTime };
        },
      },
    },
  ];
}

/**
 * 介面偏好 and 未完成作答進度 under /api/cloud/sync. The table is registered in the router
 * before its routes exist, so the two halves of personal sync never edit the router at the
 * same time.
 */
export const syncSettingsRoutes: CloudRouteTable = createSyncSettingsRoutes();
