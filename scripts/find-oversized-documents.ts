/**
 * One-off check before upgrading to Blaze (docs/firestore-abuse-protection.md, section 6):
 * lists every document bigger than what the server's list reads reserve for it. The old
 * direct-access rules let any signed-in tab write such documents (attempt fields and post
 * images had no size limit); the server never writes them and, once the deny-all rules are
 * published, nobody else can either. A list read that meets one costs more than it reserved:
 * the usage ledger records the excess at once, but reads already in flight at the moment the
 * day fills can still go past the cap. With none left, nothing can.
 *
 * Single documents (介面偏好, 難題標記, the deletion log, progress, one post) are reserved at
 * Firestore's own 1 MiB, and notes were already bounded by the old rules: neither is scanned.
 *
 * Run it after the deny-all rules are published (step 7) and before Blaze (step 8), from the
 * project folder, with the key file kept outside it:
 *   FIREBASE_SERVICE_ACCOUNT_KEY="$(cat /path/to/key.json)" npx tsx scripts/find-oversized-documents.ts
 * It reads every attempt, post and reply once (one read each). On Spark those reads come out of
 * the free 50 000 a day the site also uses, even when the scan finishes: run it just after the
 * reset (16:00 in Taiwan, 15:00 in summer). It prints each document past its bound as soon as it
 * meets it, so a scan the quota stops part-way still shows what it found. Add --delete to delete
 * what it lists (a post with its replies, likes and reports); look at the list first. That run
 * scans everything again and deletes only after a scan that finished, so on Spark run it after
 * the next reset, or on Blaze. Against the emulator, set FIRESTORE_EMULATOR_HOST.
 */
import type { Firestore, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { getCloudAdmin } from '../src/server/cloud/admin.server';
import { POST_DOC_BYTES, REPLY_DOC_BYTES } from '../src/server/cloud/discussions.server';
import { documentBytes } from '../src/server/cloud/metered.server';
import { ATTEMPT_DOC_BYTES } from '../src/server/cloud/sync-records.server';

/** Collection groups whose list reads reserve a bound per document, and that bound. */
export const SCANNED_GROUPS: ReadonlyArray<{ group: string; maxBytes: number }> = [
  { group: 'attempts', maxBytes: ATTEMPT_DOC_BYTES },
  { group: 'discussionPosts', maxBytes: POST_DOC_BYTES },
  { group: 'replies', maxBytes: REPLY_DOC_BYTES },
];

export interface OversizedDocument {
  path: string;
  bytes: number;
  maxBytes: number;
}

export interface ScanResult {
  scanned: number;
  oversized: OversizedDocument[];
}

export interface ScanProgress {
  /** Each document past its bound, as soon as the scan meets it. */
  found?(document: OversizedDocument): void;
  /** Documents read so far, after each one. */
  read?(scanned: number): void;
}

/** Every document of the scanned groups bigger than its bound, by Firestore's size formula. */
export async function findOversizedDocuments(
  db: Firestore,
  progress: ScanProgress = {},
): Promise<ScanResult> {
  const oversized: OversizedDocument[] = [];
  let scanned = 0;
  for (const { group, maxBytes } of SCANNED_GROUPS) {
    // A plain stream of the group: no order or filter, so no index is needed.
    const stream = db
      .collectionGroup(group)
      .stream() as AsyncIterable<QueryDocumentSnapshot>;
    for await (const doc of stream) {
      scanned += 1;
      progress.read?.(scanned);
      const bytes = documentBytes(doc.ref.path, doc.data());
      if (bytes > maxBytes) {
        const document = { path: doc.ref.path, bytes, maxBytes };
        oversized.push(document);
        progress.found?.(document);
      }
    }
  }
  return { scanned, oversized };
}

/** Deletes each listed document, a post with everything under it. */
export async function deleteDocuments(db: Firestore, documents: OversizedDocument[]) {
  for (const { path } of documents) await db.recursiveDelete(db.doc(path));
}

async function main() {
  const remove = process.argv.includes('--delete');
  const admin = getCloudAdmin();
  if (!admin) {
    throw new Error(
      'Set FIREBASE_SERVICE_ACCOUNT_KEY (or FIRESTORE_EMULATOR_HOST for the emulator)',
    );
  }
  console.log(`Project ${admin.projectId}: scanning ${SCANNED_GROUPS.length} groups…`);
  let read = 0;
  let found = 0;
  let result: ScanResult;
  try {
    result = await findOversizedDocuments(admin.db, {
      read(scanned) {
        read = scanned;
      },
      found({ path, bytes, maxBytes }) {
        found += 1;
        console.log(`${path}\t${bytes} bytes (bound ${maxBytes})`);
      },
    });
  } catch (error) {
    // A quota that ran out part-way: what it printed so far stands, nothing was deleted.
    console.error(
      `The scan stopped after ${read} documents (${found} past their bound listed above); nothing was deleted.`,
    );
    throw error;
  }
  const { scanned, oversized } = result;
  console.log(`${scanned} documents read, ${oversized.length} past their bound.`);
  if (!oversized.length) return;
  if (!remove) {
    console.log('Nothing deleted. Rerun with --delete to delete them.');
    return;
  }
  await deleteDocuments(admin.db, oversized);
  console.log(`Deleted ${oversized.length}.`);
}

if (process.argv[1]?.endsWith('find-oversized-documents.ts')) {
  main().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
