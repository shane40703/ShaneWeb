import { vi } from 'vitest';
import { Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import type { CloudAdmin } from './admin.server';
import { CloudError } from './errors.server';
import type { CloudDeps } from './handler.server';
import { AccountMeter, IpRateLimiter } from './limits.server';
import { UsageLedger, type LeaseResult, type Usage } from './usage-ledger.server';

/**
 * Test doubles for cloud routes (unit tests only; the emulator script uses the real SDK).
 * Tokens are 'token-<uid>'; anything else fails verification like a bad Firebase ID token.
 */

/**
 * Documents by path, with just the reference API the routes use: queries take equality filters
 * and a limit only, and answer in document id order, as Firestore does without an orderBy.
 */
export function fakeFirestore(initial: Record<string, DocumentData> = {}) {
  const docs = new Map(Object.entries(initial));
  const writes: Array<{ path: string; data: DocumentData; options?: unknown }> = [];
  let autoIds = 0;
  const snapshot = (path: string) => ({
    id: path.split('/').at(-1)!,
    exists: docs.has(path),
    data: () => docs.get(path),
  });
  const ref = (path: string) => ({
    path,
    id: path.split('/').at(-1)!,
    collection: (name: string) => collection(`${path}/${name}`),
    get: vi.fn(async () => snapshot(path)),
    set: vi.fn(async (data: DocumentData, options?: { merge?: boolean }) => {
      writes.push({ path, data, options });
      docs.set(path, options?.merge ? { ...docs.get(path), ...data } : data);
      return {};
    }),
  });
  const query = (
    path: string,
    filters: ReadonlyArray<[string, unknown]> = [],
    limit = Infinity,
  ) => ({
    where(field: string, op: string, value: unknown) {
      if (op !== '==') throw new Error(`fakeFirestore has no ${op} filter`);
      return query(path, [...filters, [field, value]], limit);
    },
    limit: (count: number) => query(path, filters, count),
    get: vi.fn(async () => {
      const found = [...docs.keys()]
        .filter((key) => key.slice(0, key.lastIndexOf('/')) === path)
        .filter((key) =>
          filters.every(([field, value]) => docs.get(key)?.[field] === value),
        )
        .sort()
        .slice(0, limit)
        .map((key) => ({ ...snapshot(key), ref: ref(key) }));
      return { docs: found, size: found.length, empty: found.length === 0 };
    }),
  });
  const collection = (path: string) => ({
    ...query(path),
    path,
    doc: (id = `auto-${++autoIds}`) => ref(`${path}/${id}`),
  });
  type Target = ReturnType<typeof ref>;
  /** A transaction's staged write: what to set (merged for an update), or null to delete. */
  type PendingWrite = {
    ref: Target;
    data: DocumentData | null;
    options?: { merge?: boolean };
  };
  const commits: string[][] = [];
  const db = {
    collection,
    doc: ref,
    getAll: vi.fn(async (...refs: Array<{ path: string }>) =>
      refs.map((item) => snapshot(item.path)),
    ),
    runTransaction: vi.fn(
      async (
        run: (tx: {
          get(target: { get(): Promise<unknown> }): Promise<unknown>;
          set(ref: Target, data: DocumentData, options?: { merge?: boolean }): void;
          update(ref: Target, data: DocumentData): void;
          delete(ref: Target): void;
        }) => Promise<unknown>,
      ) => {
        const pending: PendingWrite[] = [];
        const result = await run({
          get: (target) => target.get(),
          set: (ref, data, options) => {
            pending.push({ ref, data, options });
          },
          // Top-level fields only, as the routes update them.
          update: (ref, data) => {
            pending.push({ ref, data, options: { merge: true } });
          },
          delete: (ref) => {
            pending.push({ ref, data: null });
          },
        });
        for (const write of pending) {
          if (write.data === null) docs.delete(write.ref.path);
          else await write.ref.set(write.data, write.options);
        }
        commits.push(pending.map((write) => write.ref.path));
        return result;
      },
    ),
  };
  return { db: db as unknown as Firestore, docs, writes, commits };
}

/**
 * Firestore whose every query answers no documents and whose documents are all missing: enough
 * for a paging route to answer (the emulator scripts check what queries return).
 */
export function emptyQueriesFirestore() {
  const answer = { docs: [], size: 0, readTime: { toMillis: () => 1_000 } };
  const query: Record<string, () => unknown> = { get: async () => answer };
  for (const step of ['where', 'orderBy', 'startAfter', 'limit'])
    query[step] = () => query;
  const collection = (path: string): unknown => ({
    ...query,
    path,
    doc: (id: string) => ({
      path: `${path}/${id}`,
      id,
      collection: (name: string) => collection(`${path}/${id}/${name}`),
    }),
  });
  const getAll = async (...refs: Array<{ id: string }>) =>
    refs.map(({ id }) => ({ id, exists: false, data: () => undefined }));
  return { collection, getAll } as unknown as Firestore;
}

/**
 * Firestore whose collection queries answer from `docs` (by path) as far as the paging routes
 * use them: one `>=` filter on a Timestamp field, ordered by it and then the id (by the id
 * alone without one), and a limit; no cursors. Each document's updateTime is its syncedAt plus
 * `lagMs[path]` (0 when absent). The emulator scripts check the real queries.
 */
export function queryingFirestore(
  docs: Record<string, DocumentData>,
  {
    lagMs = {},
    readTime = 1_000,
  }: { lagMs?: Record<string, number>; readTime?: number } = {},
) {
  const millis = (value: unknown) =>
    value instanceof Timestamp ? value.toMillis() : null;
  const snapshot = (path: string) => {
    const data = docs[path];
    const syncedAt = millis(data?.syncedAt);
    return {
      id: path.split('/').at(-1)!,
      ref: { path },
      exists: data !== undefined,
      data: () => data,
      get: (field: string) => data?.[field],
      updateTime:
        syncedAt === null
          ? undefined
          : Timestamp.fromMillis(syncedAt + (lagMs[path] ?? 0)),
    };
  };
  const query = (
    path: string,
    { field = null as string | null, from = 0, limit = Infinity } = {},
  ): Record<string, unknown> => ({
    where(name: string, op: string, value: Timestamp) {
      if (op !== '>=') throw new Error(`queryingFirestore has no ${op} filter`);
      return query(path, { field: name, from: value.toMillis(), limit });
    },
    orderBy: () => query(path, { field, from, limit }),
    startAfter() {
      throw new Error('queryingFirestore has no cursors');
    },
    limit: (count: number) => query(path, { field, from, limit: count }),
    async get() {
      const at = (key: string) => (field === null ? 0 : (millis(docs[key][field]) ?? -1));
      const found = Object.keys(docs)
        .filter((key) => key.slice(0, key.lastIndexOf('/')) === path)
        .filter((key) => field === null || at(key) >= from)
        .sort((a, b) => at(a) - at(b) || (a < b ? -1 : 1))
        .slice(0, limit)
        .map(snapshot);
      return {
        docs: found,
        size: found.length,
        readTime: Timestamp.fromMillis(readTime),
      };
    },
  });
  const collection = (path: string): unknown => ({
    ...query(path),
    path,
    id: path.split('/').at(-1)!,
    doc: (id: string) => ({
      path: `${path}/${id}`,
      id,
      collection: (name: string) => collection(`${path}/${id}/${name}`),
    }),
  });
  const getAll = async (...refs: Array<{ path: string }>) =>
    refs.map(({ path }) => snapshot(path));
  return { collection, getAll } as unknown as Firestore;
}

export interface FakeDepsOptions {
  db?: Firestore;
  /** null: cloud not configured. */
  configured?: boolean;
  now?: () => Date;
  dailyLimit?: Usage;
  accountLimit?: Usage;
  ipPerMinute?: { anonymous: number; authenticated: number };
}

export function fakeCloudDeps({
  db = fakeFirestore().db,
  configured = true,
  now = () => new Date('2026-11-28T12:00:00Z'),
  dailyLimit = { reads: 100_000, writes: 10_000 },
  accountLimit = { reads: 20_000, writes: 5_000 },
  ipPerMinute = { anonymous: 120, authenticated: 600 },
}: FakeDepsOptions = {}) {
  const verifyIdToken = vi.fn(async (token: string) => {
    const uid = /^token-(.+)$/.exec(token)?.[1];
    if (!uid)
      throw new CloudError(
        'unauthenticated',
        'The sign-in token is invalid or has expired',
      );
    return { uid };
  });
  const admin: CloudAdmin = { db, projectId: 'demo-shaneweb', verifyIdToken };
  const granted: Usage = { reads: 0, writes: 0 };
  const lease = vi.fn(async (_day: string, want: Usage): Promise<LeaseResult> => {
    const grant = {
      reads: Math.min(want.reads, dailyLimit.reads - granted.reads),
      writes: Math.min(want.writes, dailyLimit.writes - granted.writes),
    };
    granted.reads += grant.reads;
    granted.writes += grant.writes;
    return { granted: grant, limits: dailyLimit, paused: false };
  });
  const ledger = new UsageLedger({ lease }, { defaults: dailyLimit, now });
  const accounts = new AccountMeter(accountLimit, { now });
  const ips = new IpRateLimiter(ipPerMinute, { now: () => now().getTime() });
  const deps: CloudDeps = {
    admin: () => (configured ? admin : null),
    ledger: () => ledger,
    accounts,
    ips,
    now,
  };
  return { deps, admin, verifyIdToken, ledger, lease, accounts, ips };
}
