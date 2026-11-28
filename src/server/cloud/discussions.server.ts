import type { NextApiRequest } from 'next';
import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import {
  ANONYMOUS_AUTHOR,
  createCloudDiscussionPostData,
  createCloudDiscussionPostEditData,
  discussionPaper,
  discussionPaperOf,
  discussionPostDto,
  isDiscussionPostType,
  MAX_POST_CONTENT,
  MAX_REPLY_CONTENT,
  normalizeDiscussionContent,
  parseCloudDiscussionPost,
  parseCloudDiscussionReply,
  publicImages,
  sortNewestFirst,
  sortOldestFirst,
  type DiscussionPostDto,
  type DiscussionReplyDto,
} from '@/lib/discussion-posts';
import type { DiscussionPostType } from '@/lib/types';
import { invalidateTags } from './cdn.server';
import { nextUsageReset, usageDay } from './day.server';
import { CloudError } from './errors.server';
import type { CloudContext } from './handler.server';
import { millisOf, type MeteredTransaction } from './metered.server';
import type { CloudRouteTable } from './router.server';

/**
 * 討論區 (discussionPosts and its replies, likes and reports). Reads are public and cached by
 * the CDN under a paper tag and a question tag; each write runs in one transaction with the
 * account's content limits and purges the tags whose answers it changed. Documents keep
 * exactly the shapes the old rules and parsers accept, since old tabs still read them.
 */

const POSTS = 'discussionPosts';

/** A paper rarely holds more than a few hundred posts; past 10 pages the rest is left out. */
export const PAPER_PAGE_SIZE = 500;
export const PAPER_MAX_PAGES = 10;
const QUESTION_POSTS_LIMIT = 200;
const REPLIES_LIMIT = 200;
const LIKES_LIMIT = 1000;
/** Posts whose replies and likes are read at once: bounds what one answer reserves. */
const REACTION_READS_AT_ONCE = 4;
/** The account's own posts on one question that 分享到討論版 looks through. */
const SHARE_LOOKUP_LIMIT = 50;
const MY_REPORTS_LIMIT = 50;
/** A post's text is at most 5000 characters: 3 bytes each as UTF-8, with room to spare. */
const CONTENT_BODY_BYTES = 64 * 1024;
const SMALL_BODY_BYTES = 8 * 1024;
const CACHE = { cdnMaxAge: 60, staleWhileRevalidate: 300 } as const;
/**
 * Vercel refuses a function answer over 4.5 MB, and then every reader of the paper or the
 * question would fail. An answer stops short of it: past this much JSON its oldest posts or
 * replies are left out, with a warning in the log.
 */
export const ANSWER_BUDGET_BYTES = 3_500_000;

/** Firestore auto-ids, the only ids the site ever gave posts and replies. */
const DOCUMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

const MESSAGES = {
  content: '內容不能空白，且投稿最多 5000 字、回覆最多 2000 字。',
  question: '找不到這一題，請重新整理後再試。',
  type: '投稿類型不正確，請重新整理後再試。',
  body: '投稿資料不完整，請重新整理後再試。',
  notFound: '找不到這則投稿，可能已被刪除。',
  notOwner: '只能修改自己的投稿。',
  notReplyAuthor: '只能刪除自己的回覆。',
  deleted: '這則投稿已刪除。',
  inactive: '這則投稿目前無法回覆或互動。',
} as const;

type ContentLimitKind = 'posts' | 'replies' | 'reports' | 'likes' | 'edits';

interface ContentLimitRule {
  perDay: number;
  tooMany: string;
  /** The shortest wait between two of them, and where the last one's time is kept. */
  gap?: { ms: number; field: 'lastPostAt' | 'lastReplyAt'; message: string };
}

/** Per account, kept in users/{uid}/meta/discussionLimits and counted in each write's transaction. */
export const CONTENT_LIMITS: Readonly<Record<ContentLimitKind, ContentLimitRule>> = {
  posts: {
    perDay: 30,
    tooMany: '今天的發文次數已達上限，明天再來分享。',
    gap: { ms: 60_000, field: 'lastPostAt', message: '發文太頻繁，請稍候一分鐘再試。' },
  },
  replies: {
    perDay: 100,
    tooMany: '今天的回覆次數已達上限，明天再來。',
    gap: { ms: 10_000, field: 'lastReplyAt', message: '回覆太頻繁，請稍候幾秒再試。' },
  },
  reports: { perDay: 20, tooMany: '今天的檢舉次數已達上限，明天再試。' },
  likes: { perDay: 300, tooMany: '今天的按讚次數已達上限，明天再試。' },
  edits: { perDay: 100, tooMany: '今天的編輯與刪除次數已達上限，明天再試。' },
};

const LIMIT_COUNTS: readonly ContentLimitKind[] = [
  'posts',
  'replies',
  'reports',
  'likes',
  'edits',
];

function contentLimited(message: string, retryAt: number) {
  return new CloudError('resource-exhausted', message, {
    reason: 'content-limit',
    retryAt,
  });
}

/**
 * The limits document after one more `kind` at `now`, or the content-limit error to answer
 * with. Counts start again each Pacific day (the usage ledger's day); the last post and reply
 * times carry over, so the shortest wait holds across midnight too.
 */
export function chargeContentLimit(
  stored: DocumentData | undefined,
  kind: ContentLimitKind,
  now: Date,
): DocumentData {
  const day = usageDay(now);
  const sameDay = stored?.day === day;
  const count = (name: ContentLimitKind) => {
    const value: unknown = sameDay ? stored?.[name] : 0;
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? value
      : 0;
  };
  const rule = CONTENT_LIMITS[kind];
  const at = now.getTime();
  if (rule.gap) {
    const last = millisOf(stored?.[rule.gap.field]);
    // A time ahead of this clock (another instance's) counts as just now.
    if (last !== null && at - last < rule.gap.ms) {
      throw contentLimited(rule.gap.message, Math.min(last, at) + rule.gap.ms);
    }
  }
  if (count(kind) >= rule.perDay) {
    throw contentLimited(rule.tooMany, nextUsageReset(now).getTime());
  }
  const next: DocumentData = { day };
  for (const name of LIMIT_COUNTS) next[name] = count(name) + (name === kind ? 1 : 0);
  for (const field of ['lastPostAt', 'lastReplyAt'] as const) {
    const last = millisOf(stored?.[field]);
    if (last !== null) next[field] = Timestamp.fromMillis(last);
  }
  if (rule.gap) next[rule.gap.field] = Timestamp.fromMillis(at);
  return next;
}

function badRequest(reason: string, message: string) {
  return new CloudError('invalid-argument', message, { reason });
}

function notFound() {
  return new CloudError('not-found', MESSAGES.notFound, { reason: 'no-post' });
}

/** A path parameter that cannot name a stored document is a document that does not exist. */
function documentId(value: string | undefined) {
  if (!value || !DOCUMENT_ID.test(value)) throw notFound();
  return value;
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
    throw badRequest('invalid-body', MESSAGES.body);
  }
  return body as Record<string, unknown>;
}

/** Kept as typed, indentation and rich-text format included; only empty text is refused. */
function validContent(value: unknown, max: number) {
  const content = typeof value === 'string' ? normalizeDiscussionContent(value) : '';
  if (!content || content.length > max)
    throw badRequest('invalid-content', MESSAGES.content);
  return content;
}

/** A catalog question: its paper is one of the catalog's, so its tags are too. */
function validQuestionId(value: unknown) {
  if (typeof value !== 'string' || value.length > 80 || !discussionPaperOf(value)) {
    throw badRequest('invalid-question', MESSAGES.question);
  }
  return value;
}

function validPostType(value: unknown): DiscussionPostType {
  if (!isDiscussionPostType(value)) throw badRequest('invalid-type', MESSAGES.type);
  return value;
}

export function paperTag(subject: string, year: number | string) {
  return `cloud-paper-${subject}-${year}`;
}

export function questionTag(questionId: string) {
  return `cloud-question-${questionId}`;
}

/** What a change to a post's text or existence makes stale: its paper's list and its reactions. */
export function postTags(questionId: unknown) {
  const paper = typeof questionId === 'string' ? discussionPaperOf(questionId) : null;
  return paper
    ? [paperTag(paper.subject, paper.year), questionTag(questionId as string)]
    : [];
}

/** Replies and likes appear only in the question's reactions, not in its paper's list. */
export function reactionTags(questionId: unknown) {
  return typeof questionId === 'string' && discussionPaperOf(questionId)
    ? [questionTag(questionId)]
    : [];
}

const postsOf = (db: Firestore) => db.collection(POSTS);

export function discussionLimitsRef(db: Firestore, uid: string) {
  return db.collection('users').doc(uid).collection('meta').doc('discussionLimits');
}

type Readable = Pick<DocumentSnapshot, 'id' | 'data'> & { createTime?: Timestamp };

function postDto(id: string, data: DocumentData, createTime?: Timestamp) {
  const post = parseCloudDiscussionPost(id, data, createTime);
  return post ? discussionPostDto(post) : null;
}

/**
 * The paper's posts as the old range listener read them: every post whose questionId starts
 * with the prefix, deleted and superseded ones too, paged by document so a big paper still has
 * a limit on every query.
 */
export async function readPaperDocuments(
  { fs, db }: Pick<CloudContext, 'fs' | 'db'>,
  prefix: string,
  { pageSize = PAPER_PAGE_SIZE, maxPages = PAPER_MAX_PAGES } = {},
) {
  const range = postsOf(db)
    .where('questionId', '>=', prefix)
    .where('questionId', '<', `${prefix}\uf8ff`)
    .orderBy('questionId');
  const docs: QueryDocumentSnapshot[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const last = docs.at(-1);
    const snapshot = await fs.query(last ? range.startAfter(last) : range, {
      limit: pageSize,
    });
    docs.push(...snapshot.docs);
    if (snapshot.size < pageSize) return { docs, complete: true };
  }
  return { docs, complete: false };
}

export interface PaperAnswer {
  prefix: string;
  /** Every question with a post that is not deleted, taken before parsing, for the tiles. */
  questionIds: string[];
  /**
   * Newest first; deleted and malformed posts left out, images https only, and the oldest
   * left out too past ANSWER_BUDGET_BYTES.
   */
  posts: DiscussionPostDto[];
}

/** UTF-8 bytes of the JSON that res.json() sends. */
function jsonBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

/** The leading items whose JSON, a comma each, fits in `room` bytes. */
function leadingWithin<T>(items: readonly T[], room: number) {
  const kept: T[] = [];
  let used = 0;
  for (const item of items) {
    used += jsonBytes(item) + 1;
    if (used > room) break;
    kept.push(item);
  }
  return kept;
}

export function paperAnswer(
  prefix: string,
  docs: readonly Readable[],
  budgetBytes = ANSWER_BUDGET_BYTES,
): PaperAnswer {
  const questionIds = [
    ...new Set(
      docs.flatMap((doc) => {
        const data = doc.data();
        return data?.deleted !== true && typeof data?.questionId === 'string'
          ? [data.questionId]
          : [];
      }),
    ),
  ];
  const posts = sortNewestFirst(
    docs.flatMap((doc) => {
      const post = postDto(doc.id, doc.data() ?? {}, doc.createTime);
      return post ? [post] : [];
    }),
  );
  const answer = { prefix, questionIds, posts };
  if (jsonBytes(answer) <= budgetBytes) return answer;
  // Every tile keeps its marker; the newest posts are the ones that still fit.
  const kept = leadingWithin(posts, budgetBytes - jsonBytes({ ...answer, posts: [] }));
  console.warn(
    `[cloud] paper ${prefix} left out its ${posts.length - kept.length} oldest posts to stay under ${budgetBytes} bytes`,
  );
  return { ...answer, posts: kept };
}

export interface PostReactions {
  /** Oldest first. */
  replies: DiscussionReplyDto[];
  /** The uids of the likes' document ids, as the old likes listener exposed them. */
  likedBy: string[];
}

/**
 * The question's reactions as answered, within `budgetBytes`: past it the oldest replies of
 * the question go first. Likes are an id each, and all stay, since their count shows.
 */
export function reactionsAnswer(
  questionId: string,
  read: ReadonlyArray<readonly [string, PostReactions]>,
  budgetBytes = ANSWER_BUDGET_BYTES,
) {
  const answer = { questionId, reactions: Object.fromEntries(read) };
  if (jsonBytes(answer) <= budgetBytes) return answer;
  const postOf = new Map<DiscussionReplyDto, string>();
  const reactions: Record<string, PostReactions> = {};
  for (const [postId, { replies, likedBy }] of read) {
    reactions[postId] = { replies: [], likedBy };
    for (const reply of replies) postOf.set(reply, postId);
  }
  const room = budgetBytes - jsonBytes({ questionId, reactions });
  const kept = leadingWithin(sortNewestFirst([...postOf.keys()]), room);
  // Back under their posts, oldest first.
  for (const reply of sortOldestFirst(kept)) {
    reactions[postOf.get(reply)!].replies.push(reply);
  }
  console.warn(
    `[cloud] reactions of ${questionId} left out the ${postOf.size - kept.length} oldest replies to stay under ${budgetBytes} bytes`,
  );
  return { questionId, reactions };
}

async function mapAtMost<T, R>(
  items: readonly T[],
  atOnce: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await run(items[index]);
      }
    }),
  );
  return results;
}

/** Replies and likes of every post of the question that readers can see. */
async function readReactions(ctx: CloudContext, questionId: string) {
  const posts = await ctx.fs.query(
    postsOf(ctx.db).where('questionId', '==', questionId),
    {
      limit: QUESTION_POSTS_LIMIT,
    },
  );
  // Deleted or malformed posts never show, so their reactions are not worth a read.
  const shown = posts.docs.filter(
    (doc) => parseCloudDiscussionPost(doc.id, doc.data(), doc.createTime) !== null,
  );
  const read = await mapAtMost(shown, REACTION_READS_AT_ONCE, async (doc) => {
    const [replies, likes] = await Promise.all([
      // The newest 200 when there are more.
      ctx.fs.query(doc.ref.collection('replies').orderBy('createdAt', 'desc'), {
        limit: REPLIES_LIMIT,
      }),
      // Only the ids are needed; select() sends no fields (each like is still one read).
      ctx.fs.query(doc.ref.collection('likes').select(), { limit: LIKES_LIMIT }),
    ]);
    const reactions: PostReactions = {
      replies: sortOldestFirst(
        replies.docs.flatMap((reply) => {
          const parsed = parseCloudDiscussionReply(
            reply.id,
            reply.data(),
            reply.createTime,
          );
          return parsed ? [parsed] : [];
        }),
      ),
      likedBy: likes.docs.map((like) => like.id),
    };
    return [doc.id, reactions] as const;
  });
  return reactionsAnswer(questionId, read);
}

/**
 * One metered transaction, tried again only when Firestore aborted it for contention (nothing
 * was written then). The SDK's own retry waits 30–90 s over REST, past the route's 30 s.
 */
async function inTransaction<T>(
  ctx: CloudContext,
  run: (transaction: MeteredTransaction) => Promise<T>,
  bounds: { maxReads: number; maxWrites: number },
) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await ctx.fs.transaction(run, { maxAttempts: 1, ...bounds });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (tries >= 3 || (code !== 10 && code !== 409 && code !== 'aborted')) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 100 * 2 ** (tries - 1) * (0.5 + Math.random())),
      );
    }
  }
}

/** The parent of a reply, like or report: it exists and says deleted: false, as the rules required. */
function requireActive(post: DocumentSnapshot) {
  const data = post.data();
  if (!post.exists || !data) throw notFound();
  if (data.deleted === true) {
    throw new CloudError('failed-precondition', MESSAGES.deleted, {
      reason: 'post-deleted',
    });
  }
  // A legacy post without the field: readers show it, but the rules refused this, and still do.
  if (data.deleted !== false) {
    throw new CloudError('failed-precondition', MESSAGES.inactive, {
      reason: 'post-inactive',
    });
  }
  return data;
}

/** The author's post, still editable: missing or false deleted, as the rules' edit branch read it. */
function requireOwnEditable(post: DocumentSnapshot, uid: string) {
  const data = post.data();
  if (!post.exists || !data) throw notFound();
  if (data.authorId !== uid) {
    throw new CloudError('permission-denied', MESSAGES.notOwner, { reason: 'not-owner' });
  }
  if ('deleted' in data && data.deleted !== false) {
    throw new CloudError('failed-precondition', MESSAGES.deleted, {
      reason: 'post-deleted',
    });
  }
  return data;
}

/**
 * 分享到討論版's target: the account's newest 題目詳解 on the question that an edit may still
 * change, by createdAt (anything else counts as 0), ties in document order, as the old
 * publisher chose it.
 */
export function newestOwnExplanation<T extends Readable>(
  docs: readonly T[],
  uid: string,
) {
  let newest: T | null = null;
  let newestAt = -Infinity;
  for (const doc of docs) {
    const data = doc.data();
    if (
      !data ||
      data.authorId !== uid ||
      data.type !== 'explanation' ||
      ('deleted' in data && data.deleted !== false)
    ) {
      continue;
    }
    const at = millisOf(data.createdAt) ?? 0;
    if (at > newestAt) {
      newest = doc;
      newestAt = at;
    }
  }
  return newest;
}

export interface DiscussionRouteOptions {
  /** Purges CDN copies by tag; tests record it instead. */
  invalidate?: (tags: readonly string[]) => Promise<void>;
  paperPageSize?: number;
  paperMaxPages?: number;
}

export function createDiscussionRoutes({
  invalidate = invalidateTags,
  paperPageSize = PAPER_PAGE_SIZE,
  paperMaxPages = PAPER_MAX_PAGES,
}: DiscussionRouteOptions = {}): CloudRouteTable {
  const purge = async (tags: readonly string[]) => {
    if (tags.length) await invalidate(tags);
  };

  async function createPost(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const body = jsonBody(req);
    const questionId = validQuestionId(body.questionId);
    const type = validPostType(body.type);
    const content = validContent(body.content, MAX_POST_CONTENT);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const ref = postsOf(ctx.db).doc();
    // The request's time, not serverTimestamp(): the answer then carries the stored value.
    const data = createCloudDiscussionPostData({
      questionId,
      type,
      content,
      images: [],
      authorId: ctx.uid,
      createdAt: Timestamp.fromMillis(ctx.now.getTime()),
    });
    await inTransaction(
      ctx,
      async (transaction) => {
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'posts', ctx.now);
        transaction.set(ref, data);
        transaction.set(limitsRef, counted);
      },
      { maxReads: 1, maxWrites: 2 },
    );
    await purge(postTags(questionId));
    return { post: postDto(ref.id, data) };
  }

  async function share(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const body = jsonBody(req);
    const questionId = validQuestionId(body.questionId);
    const content = validContent(body.content, MAX_POST_CONTENT);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const fresh = postsOf(ctx.db).doc();
    const result = await inTransaction(
      ctx,
      async (transaction) => {
        // Equality on two fields merges single-field indexes: no composite index needed.
        const own = await transaction.query(
          postsOf(ctx.db)
            .where('questionId', '==', questionId)
            .where('authorId', '==', ctx.uid),
          { limit: SHARE_LOOKUP_LIMIT },
        );
        const target = newestOwnExplanation(own.docs, ctx.uid);
        const stored = target?.data();
        // The same note shared again (a second click, a retry): nothing to write or count.
        if (
          target &&
          stored &&
          stored.content === content &&
          Array.isArray(stored.images) &&
          stored.images.length === 0 &&
          stored.deleted === false
        ) {
          return {
            post: postDto(target.id, stored, target.createTime),
            created: false,
            wrote: false,
          };
        }
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'posts', ctx.now);
        transaction.set(limitsRef, counted);
        if (target && stored) {
          // Text only now: the shared note's images stay on the device.
          const update = { content, images: [], deleted: false };
          transaction.update(target.ref, update);
          return {
            post: postDto(target.id, { ...stored, ...update }, target.createTime),
            created: false,
            wrote: true,
          };
        }
        const data = createCloudDiscussionPostData({
          questionId,
          type: 'explanation',
          content,
          images: [],
          authorId: ctx.uid,
          createdAt: Timestamp.fromMillis(ctx.now.getTime()),
        });
        transaction.set(fresh, data);
        return { post: postDto(fresh.id, data), created: true, wrote: true };
      },
      { maxReads: SHARE_LOOKUP_LIMIT + 1, maxWrites: 2 },
    );
    if (result.wrote) await purge(postTags(questionId));
    return { post: result.post, created: result.created };
  }

  async function editPost(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const postId = documentId(ctx.params.postId);
    const content = validContent(jsonBody(req).content, MAX_POST_CONTENT);
    const ref = postsOf(ctx.db).doc(postId);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const edited = await inTransaction(
      ctx,
      async (transaction) => {
        const post = await transaction.get(ref);
        const data = requireOwnEditable(post, ctx.uid);
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'edits', ctx.now);
        // As the old client's edit: the shown images kept, and deleted: false for a legacy post.
        const update = createCloudDiscussionPostEditData(
          content,
          publicImages(data.images),
        );
        transaction.update(ref, update);
        transaction.set(limitsRef, counted);
        const stored: DocumentData = { ...data, ...update };
        return { stored, createTime: post.createTime };
      },
      { maxReads: 2, maxWrites: 2 },
    );
    await purge(postTags(edited.stored.questionId));
    return { post: postDto(postId, edited.stored, edited.createTime) };
  }

  async function deletePost(ctx: CloudContext<'required'>) {
    const postId = documentId(ctx.params.postId);
    const ref = postsOf(ctx.db).doc(postId);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const result = await inTransaction(
      ctx,
      async (transaction) => {
        const post = await transaction.get(ref);
        const data = post.data();
        if (!post.exists || !data) throw notFound();
        if (data.authorId !== ctx.uid) {
          throw new CloudError('permission-denied', MESSAGES.notOwner, {
            reason: 'not-owner',
          });
        }
        // Deleting again changes nothing (the rules allowed the repeat).
        if (data.deleted === true) return { questionId: data.questionId, wrote: false };
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'edits', ctx.now);
        // Soft: the post stays, so its replies, likes and reports never show orphaned.
        transaction.update(ref, {
          content: '',
          deleted: true,
          deletedAt: FieldValue.serverTimestamp(),
        });
        transaction.set(limitsRef, counted);
        return { questionId: data.questionId, wrote: true };
      },
      { maxReads: 2, maxWrites: 2 },
    );
    if (result.wrote) await purge(postTags(result.questionId));
    return { ok: true };
  }

  async function addReply(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const postId = documentId(ctx.params.postId);
    const content = validContent(jsonBody(req).content, MAX_REPLY_CONTENT);
    const ref = postsOf(ctx.db).doc(postId);
    const replyRef = ref.collection('replies').doc();
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const data = {
      content,
      authorId: ctx.uid,
      authorName: ANONYMOUS_AUTHOR,
      createdAt: Timestamp.fromMillis(ctx.now.getTime()),
    };
    const questionId = await inTransaction(
      ctx,
      async (transaction) => {
        const parent = requireActive(await transaction.get(ref));
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'replies', ctx.now);
        transaction.set(replyRef, data);
        transaction.set(limitsRef, counted);
        return parent.questionId as unknown;
      },
      { maxReads: 2, maxWrites: 2 },
    );
    await purge(reactionTags(questionId));
    return { reply: parseCloudDiscussionReply(replyRef.id, data) };
  }

  async function deleteReply(ctx: CloudContext<'required'>) {
    const postId = documentId(ctx.params.postId);
    const replyId = documentId(ctx.params.replyId);
    const ref = postsOf(ctx.db).doc(postId);
    const replyRef = ref.collection('replies').doc(replyId);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const result = await inTransaction(
      ctx,
      async (transaction) => {
        const reply = await transaction.get(replyRef);
        // Already gone: deleting it again is done.
        if (!reply.exists) return { questionId: null as unknown, wrote: false };
        if (reply.data()?.authorId !== ctx.uid) {
          throw new CloudError('permission-denied', MESSAGES.notReplyAuthor, {
            reason: 'not-owner',
          });
        }
        const post = await transaction.get(ref);
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'edits', ctx.now);
        // Hard, as before: replies have no deleted state.
        transaction.delete(replyRef);
        transaction.set(limitsRef, counted);
        return { questionId: post.data()?.questionId as unknown, wrote: true };
      },
      { maxReads: 3, maxWrites: 2 },
    );
    if (result.wrote) await purge(reactionTags(result.questionId));
    return { ok: true };
  }

  async function like(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const postId = documentId(ctx.params.postId);
    const wantLiked = (req.method ?? '').toUpperCase() === 'PUT';
    const ref = postsOf(ctx.db).doc(postId);
    const likeRef = ref.collection('likes').doc(ctx.uid);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const result = await inTransaction(
      ctx,
      async (transaction) => {
        const post = await transaction.get(ref);
        const existing = await transaction.get(likeRef);
        const questionId = post.data()?.questionId as unknown;
        // Either way it ends as asked, so a stale button state is no failure.
        if (existing.exists === wantLiked) return { questionId, wrote: false };
        // Unliking needs no active post: the rules let a reader take a like back any time.
        if (wantLiked) requireActive(post);
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'likes', ctx.now);
        if (wantLiked) {
          transaction.set(likeRef, {
            userId: ctx.uid,
            createdAt: FieldValue.serverTimestamp(),
          });
        } else {
          transaction.delete(likeRef);
        }
        transaction.set(limitsRef, counted);
        return { questionId, wrote: true };
      },
      { maxReads: 3, maxWrites: 2 },
    );
    if (result.wrote) await purge(reactionTags(result.questionId));
    return { liked: wantLiked };
  }

  async function report(ctx: CloudContext<'required'>) {
    const postId = documentId(ctx.params.postId);
    const ref = postsOf(ctx.db).doc(postId);
    const reportRef = ref.collection('reports').doc(ctx.uid);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    await inTransaction(
      ctx,
      async (transaction) => {
        const post = await transaction.get(ref);
        // One report per account per post, never withdrawn: a second one is the first.
        if ((await transaction.get(reportRef)).exists) return;
        requireActive(post);
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'reports', ctx.now);
        transaction.set(reportRef, {
          reporterId: ctx.uid,
          createdAt: FieldValue.serverTimestamp(),
        });
        transaction.set(limitsRef, counted);
      },
      { maxReads: 3, maxWrites: 2 },
    );
    // Reports are private: no public answer changed, so nothing to purge.
    return { reported: true };
  }

  async function myReports(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const { postIds } = jsonBody(req);
    if (
      !Array.isArray(postIds) ||
      postIds.length > MY_REPORTS_LIMIT ||
      !postIds.every((id) => typeof id === 'string' && DOCUMENT_ID.test(id))
    ) {
      throw badRequest('invalid-post-ids', 'postIds must be up to 50 post ids');
    }
    const ids = [...new Set(postIds as string[])];
    if (!ids.length) return { reportedPostIds: [] };
    const reports = await ctx.fs.getDocs(
      ids.map((id) => postsOf(ctx.db).doc(id).collection('reports').doc(ctx.uid)),
    );
    return { reportedPostIds: ids.filter((_, index) => reports[index]?.exists) };
  }

  return [
    {
      path: '/discussions/paper/:subject/:year',
      route: {
        methods: ['GET'],
        auth: 'none',
        rate: 'anonymous',
        cache: {
          ...CACHE,
          tags: (ctx) => [paperTag(ctx.params.subject, ctx.params.year)],
        },
        async handle(ctx) {
          // An address outside the catalog is answered before any read, and never cached.
          const paper = discussionPaper(ctx.params.subject ?? '', ctx.params.year ?? '');
          if (!paper) {
            throw new CloudError('not-found', 'No such paper', { reason: 'no-paper' });
          }
          const { docs, complete } = await readPaperDocuments(ctx, paper.prefix, {
            pageSize: paperPageSize,
            maxPages: paperMaxPages,
          });
          if (!complete) {
            console.warn(`[cloud] paper ${paper.prefix} has over ${docs.length} posts`);
          }
          return paperAnswer(paper.prefix, docs);
        },
      },
    },
    {
      path: '/discussions/question/:questionId/reactions',
      route: {
        methods: ['GET'],
        auth: 'none',
        rate: 'anonymous',
        cache: {
          ...CACHE,
          tags: (ctx) => {
            const paper = discussionPaperOf(ctx.params.questionId)!;
            return [
              questionTag(ctx.params.questionId),
              paperTag(paper.subject, paper.year),
            ];
          },
        },
        async handle(ctx) {
          const questionId = ctx.params.questionId ?? '';
          if (!discussionPaperOf(questionId)) {
            throw new CloudError('not-found', 'No such question', {
              reason: 'no-question',
            });
          }
          return readReactions(ctx, questionId);
        },
      },
    },
    {
      path: '/discussions/my-reports',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: SMALL_BODY_BYTES,
        handle: myReports,
      },
    },
    {
      path: '/discussions/posts',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: CONTENT_BODY_BYTES,
        handle: createPost,
      },
    },
    {
      path: '/discussions/share',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: CONTENT_BODY_BYTES,
        handle: share,
      },
    },
    {
      path: '/discussions/posts/:postId',
      route: {
        methods: ['PATCH', 'DELETE'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: CONTENT_BODY_BYTES,
        handle: (ctx, req) =>
          (req.method ?? '').toUpperCase() === 'PATCH'
            ? editPost(ctx, req)
            : deletePost(ctx),
      },
    },
    {
      path: '/discussions/posts/:postId/replies',
      route: {
        methods: ['POST'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: SMALL_BODY_BYTES,
        handle: addReply,
      },
    },
    {
      path: '/discussions/posts/:postId/replies/:replyId',
      route: {
        methods: ['DELETE'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: SMALL_BODY_BYTES,
        handle: deleteReply,
      },
    },
    {
      path: '/discussions/posts/:postId/like',
      route: {
        methods: ['PUT', 'DELETE'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: SMALL_BODY_BYTES,
        handle: like,
      },
    },
    {
      path: '/discussions/posts/:postId/report',
      route: {
        methods: ['PUT'],
        auth: 'required',
        rate: 'authenticated',
        maxBodyBytes: SMALL_BODY_BYTES,
        handle: report,
      },
    },
  ];
}

/** The /api/cloud/discussions/* routes. */
export const discussionRoutes: CloudRouteTable = createDiscussionRoutes();
