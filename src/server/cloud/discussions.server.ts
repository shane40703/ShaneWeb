import type { NextApiRequest } from 'next';
import { isDeepStrictEqual } from 'node:util';
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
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
  discussionDocumentSegment,
  sortNewestFirst,
  type DiscussionPostDto,
  type DiscussionReplyDto,
} from '@/lib/discussion-posts';
import type { DiscussionPostType } from '@/lib/types';
import {
  decodeDiscussionCursor,
  encodeDiscussionCursor,
} from './discussion-cursor.server';
import { invalidateTags, publicAnswers } from './cdn.server';
import { nextUsageReset, usageDay } from './day.server';
import { CloudError } from './errors.server';
import type { CloudContext } from './handler.server';
import {
  allFinished,
  MAX_DOCUMENT_BYTES,
  millisOf,
  sizeUnits,
  type MeteredTransaction,
} from './metered.server';
import type { CloudRouteTable } from './router.server';

/**
 * 討論區 (discussionPosts and its replies, likes and reports). Reads are public and cached by
 * the CDN under a tag for the paper's first page, its marker pages or the question; each write
 * runs in one transaction with the account's content limits and purges the tags whose answers
 * it changed. Documents keep exactly the shapes the old rules and parsers accept, since old
 * tabs still read them.
 */

const POSTS = 'discussionPosts';

/*
 * The public reads go a page at a time, so each call reserves one page (POST_DOC_BYTES a post,
 * REPLY_DOC_BYTES a reply): most answers fit in the first. What an instance's anonymous pool
 * leased for them and did not spend stays small, and Vercel recycling the instance loses it.
 */

/** One lookahead document distinguishes the final page from an exactly full page. */
export const PAPER_PAGE_SIZE = 25;
const MARKER_PAGE_SIZE = 100;
export const REPLIES_PAGE_SIZE = 10;
const LEGACY_REACTION_POSTS = 3;
const LIKE_COUNT_LIMIT = 10_001;
/** The account's own 題目詳解 on one question, deleted ones too, that 分享到討論版 looks through. */
const SHARE_LOOKUP_LIMIT = 50;
const MY_REPORTS_LIMIT = 50;
/** A post's text is at most 5000 characters: 3 bytes each as UTF-8, with room to spare. */
const CONTENT_BODY_BYTES = 64 * 1024;
const SMALL_BODY_BYTES = 8 * 1024;
/**
 * Posts, edits and deletes purge these answers; an instance keeps its own copy 15 s only, so a
 * copy from before a write that another instance hands the CDN after the purge undoes the
 * write for 15 s at most (see CloudRouteCache.copySeconds).
 */
const CACHE = { cdnMaxAge: 60, staleWhileRevalidate: 300, copySeconds: 15 } as const;
/**
 * Vercel refuses a function answer over 4.5 MB, and then every reader of the paper or the
 * question would fail. An answer stops short of it: past this much JSON its oldest posts or
 * replies are left out, with a warning in the log.
 */
export const ANSWER_BUDGET_BYTES = 3_500_000;

/**
 * The most a post or reply the app ever wrote can be, which reads reserve and writes stay within
 * (see SIZE_UNIT_BYTES): 5000 and 2000 characters at up to 4 bytes each (the old rules counted
 * characters), the old app's four Storage image links, the other fields and the name. Only one a
 * tab wrote directly, past what the app would write, is bigger (scripts/find-oversized-documents.ts).
 */
export const POST_DOC_BYTES = 24 * 1024;
export const REPLY_DOC_BYTES = 12 * 1024;
const POST = { maxDocBytes: POST_DOC_BYTES };
const POST_UNITS = sizeUnits(POST_DOC_BYTES);
const REPLY_UNITS = sizeUnits(REPLY_DOC_BYTES);
/**
 * One post read on its own reserves Firestore's limit: the old rules took up to four images of
 * any size, so a post written before the deny-all rules may be far past POST_DOC_BYTES. Lists of
 * posts keep the server's bound (their reservations would be too big otherwise); a bigger one
 * there is recorded on the day at once (see the usage ledger).
 */
const ONE_POST = { maxDocBytes: MAX_DOCUMENT_BYTES };
const ONE_POST_UNITS = sizeUnits(MAX_DOCUMENT_BYTES);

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
  /**
   * Said once today's are used up, with reason daily-content-limit and retryAt the reset. It
   * names no time: the counts start again at Pacific midnight, 16:00 (15:00 in summer) the same
   * day in Taiwan, so the browser adds when on its own clock.
   */
  tooMany: string;
  /** The shortest wait between two of them, and where the last one's time is kept. */
  gap?: { ms: number; field: 'lastPostAt' | 'lastReplyAt'; message: string };
}

/** Per account, kept in users/{uid}/meta/discussionLimits and counted in each write's transaction. */
export const CONTENT_LIMITS: Readonly<Record<ContentLimitKind, ContentLimitRule>> = {
  posts: {
    perDay: 30,
    tooMany: '今天的發文次數已達上限。',
    gap: { ms: 60_000, field: 'lastPostAt', message: '發文太頻繁，請稍候一分鐘再試。' },
  },
  replies: {
    perDay: 100,
    tooMany: '今天的回覆次數已達上限。',
    gap: { ms: 10_000, field: 'lastReplyAt', message: '回覆太頻繁，請稍候幾秒再試。' },
  },
  reports: { perDay: 20, tooMany: '今天的檢舉次數已達上限。' },
  likes: { perDay: 300, tooMany: '今天的按讚次數已達上限。' },
  edits: { perDay: 100, tooMany: '今天的編輯與刪除次數已達上限。' },
};

const LIMIT_COUNTS: readonly ContentLimitKind[] = [
  'posts',
  'replies',
  'reports',
  'likes',
  'edits',
];

function contentLimited(
  message: string,
  retryAt: number,
  reason: 'content-limit' | 'daily-content-limit' = 'content-limit',
) {
  return new CloudError('resource-exhausted', message, { reason, retryAt });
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
    throw contentLimited(
      rule.tooMany,
      nextUsageReset(now).getTime(),
      'daily-content-limit',
    );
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

/** The paper's first page: its first posts and the questions they mark. */
export function paperTag(subject: string, year: number | string) {
  return `cloud-paper-${subject}-${year}`;
}

/** The paper's marker pages: only which questions have a post, never what one says. */
export function paperMarkersTag(subject: string, year: number | string) {
  return `cloud-paper-markers-${subject}-${year}`;
}

export function questionTag(questionId: string) {
  return `cloud-question-${questionId}`;
}

/**
 * What a write to a post makes stale: its paper's first page and its question's posts and
 * reactions. Only a post that appears or goes ('existence': a new post, a share that creates
 * one, a delete) changes the marker pages, so a text edit leaves their copies cached.
 */
export function postTags(questionId: unknown, change: 'text' | 'existence') {
  const paper = typeof questionId === 'string' ? discussionPaperOf(questionId) : null;
  if (!paper) return [];
  const tags = [paperTag(paper.subject, paper.year), questionTag(questionId as string)];
  return change === 'existence'
    ? [...tags, paperMarkersTag(paper.subject, paper.year)]
    : tags;
}

/**
 * Replies and likes appear only in the question's reactions, not in its paper's list. They
 * purge no CDN copy: each purge would cost every region a read of the whole question, and the
 * writer's page shows its own change anyway. Others see it once the copy expires.
 */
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

/** UTF-8 bytes of the JSON that res.json() sends. */
function jsonBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

function compactOversizedPost(post: DiscussionPostDto, room: number): DiscussionPostDto {
  // A historical Storage URL or hand-written field may expand sixfold when JSON-escaped.
  // Preserve the post, its normal-sized text and each complete attachment that fits.
  const compact = {
    ...post,
    content: post.content.slice(0, MAX_POST_CONTENT),
    authorName: post.authorName.slice(0, 128),
    images: [] as DiscussionPostDto['images'],
  };
  if (compact.authorId && compact.authorId.length > 128) delete compact.authorId;
  let remaining = room - jsonBytes(compact);
  for (const image of post.images.slice(0, 4)) {
    const bytes = jsonBytes(image) + 1;
    if (bytes <= remaining) {
      compact.images.push(image);
      remaining -= bytes;
    }
  }
  return compact;
}

/** Consume a contiguous prefix so oversized legacy documents cannot push other posts
 * off the end of every page. Tombstones advance the cursor too. */
function postSlice<T extends Readable>(docs: readonly T[], size: number, room: number) {
  const posts: DiscussionPostDto[] = [];
  let count = 0;
  for (const doc of docs.slice(0, size)) {
    const post = postDto(doc.id, doc.data() ?? {}, doc.createTime);
    if (post && post.questionId.length <= 80) {
      const length = jsonBytes(post) + 1;
      if (length > room && count > 0) break;
      const shown = length > room ? compactOversizedPost(post, room) : post;
      posts.push(shown);
      room -= shown === post ? length : jsonBytes(shown) + 1;
    }
    count++;
  }
  return {
    consumed: docs.slice(0, count),
    more: count < docs.length,
    posts: sortNewestFirst(posts),
  };
}

function markersOf(docs: readonly Readable[]) {
  return [
    ...new Set(
      docs.flatMap((doc) => {
        const data = doc.data();
        return data?.deleted !== true &&
          typeof data?.questionId === 'string' &&
          data.questionId.length <= 80
          ? [data.questionId]
          : [];
      }),
    ),
  ];
}

function markerCursor(prefix: string, docs: readonly Readable[], ids: string[]) {
  const last = docs.at(-1)!;
  const question = last.data()?.questionId as string;
  if (question.length > 80) {
    // An out-of-catalog legacy key cannot be placed in a URL. Resume at the next
    // addressable question; every catalog suffix is two digits, optionally after "written-".
    for (const form of ['', 'written-']) {
      for (let i = 0; i < 100; i++) {
        const candidate = prefix + form + String(i).padStart(2, '0');
        if (candidate > question)
          return encodeDiscussionCursor('markers/' + prefix, ['', candidate]);
      }
    }
    return null;
  }
  // Once one live post established the marker, jump past the entire question.
  const after = ids.includes(question) ? [question] : [question, last.id];
  return encodeDiscussionCursor('markers/' + prefix, after);
}

export function paperAnswer(
  prefix: string,
  docs: readonly Readable[],
  size = PAPER_PAGE_SIZE,
  budget = ANSWER_BUDGET_BYTES,
) {
  const page = postSlice(docs, size, budget - 16_384);
  const questionIds = markersOf(page.consumed);
  const frontier = page.more
    ? (docs[page.consumed.length].data()?.questionId as string)
    : null;
  return {
    prefix,
    questionIds,
    posts: page.posts,
    incompleteFrom: frontier !== null && frontier.length > 80 ? '' : frontier,
    nextCursor: page.more ? markerCursor(prefix, page.consumed, questionIds) : null,
  };
}

function paperRange(db: Firestore, prefix: string) {
  return postsOf(db)
    .where('questionId', '>=', prefix)
    .where('questionId', '<', prefix + '\uf8ff')
    .orderBy('questionId');
}

const earliest = new Timestamp(-62135596800, 0);
const latest = new Timestamp(253402300799, 999999999);

/** Native chronological paging covers all current writers. A short question fits in one
 * ID-ordered query, including posts predating the timestamp requirement. A longer question
 * visits native timestamps first, then legacy posts in bounded ID-ordered pages. */
async function questionPage(
  ctx: CloudContext,
  questionId: string,
  token: string | undefined,
  size: number,
) {
  const scope = 'posts/' + questionId;
  const cursor = token ? decodeDiscussionCursor(scope, token) : [];
  const base = postsOf(ctx.db).where('questionId', '==', questionId);
  const byId = base.orderBy(FieldPath.documentId());
  const options = { limit: size + 1, ...POST };
  const room = ANSWER_BUDGET_BYTES - 16_384;
  const answer = (posts: DiscussionPostDto[], after?: string[]) => ({
    questionId,
    posts,
    nextCursor: after ? encodeDiscussionCursor(scope, after) : null,
    ...(after?.[0] === 'legacy' ? { legacy: true } : {}),
  });

  let idPreview: Readable[] = [];
  let legacyAfter = cursor[1] ?? '';
  if (!token || cursor[0] === 'id') {
    const read = await ctx.fs.query(
      legacyAfter ? byId.startAfter(legacyAfter) : byId,
      options,
    );
    if (read.size <= size || token) {
      const page = postSlice(read.docs, size, room);
      return answer(page.posts, page.more ? ['id', page.consumed.at(-1)!.id] : undefined);
    }
    idPreview = read.docs;
    // Skip this prefix in the eventual legacy scan when all its dates were indexed.
    const firstLegacy = read.docs.findIndex(
      (doc) => !(doc.get('createdAt') instanceof Timestamp),
    );
    legacyAfter =
      firstLegacy === -1 ? read.docs.at(-1)!.id : (read.docs[firstLegacy - 1]?.id ?? '');
  }

  if (cursor[0] === 'legacy') {
    const scan = legacyAfter ? byId.startAfter(legacyAfter) : byId;
    // Read only the date of ordinary posts. Hydrate the rare older posts in one bounded batch.
    const read = await ctx.fs.query(scan.select('createdAt'), { limit: size + 1 });
    const scanned = read.docs.slice(0, size);
    const missing = scanned.filter((doc) => !(doc.get('createdAt') instanceof Timestamp));
    const old = await ctx.fs.getDocs(
      missing.map((doc) => doc.ref),
      POST,
    );
    const stillMissing = old.filter(
      (doc) =>
        doc.exists &&
        doc.get('questionId') === questionId &&
        !(doc.get('createdAt') instanceof Timestamp),
    );
    const page = postSlice(stillMissing, size, room);
    const last = page.more ? page.consumed.at(-1)?.id : scanned.at(-1)?.id;
    return answer(
      page.posts,
      (page.more || read.size > size) && last ? ['legacy', last] : undefined,
    );
  }

  let dated = base
    .where('createdAt', '>=', earliest)
    .where('createdAt', '<=', latest)
    .orderBy('createdAt', 'desc')
    .orderBy(FieldPath.documentId(), 'desc');
  if (cursor[0] === 'dated') {
    dated = dated.startAfter(
      new Timestamp(Number(cursor[2]), Number(cursor[3])),
      cursor[4],
    );
  }
  const read = await ctx.fs.query(dated, { ...options, indexEntryBatches: 1 });
  if (!token && !read.size) {
    // An entirely legacy question can use the already-read first page immediately.
    const legacy = postSlice(idPreview, size, room);
    return answer(
      legacy.posts,
      legacy.more ? ['id', legacy.consumed.at(-1)!.id] : undefined,
    );
  }
  const page = postSlice(read.docs, size, room);
  if (!page.more) return answer(page.posts, ['legacy', legacyAfter]);
  const last = page.consumed.at(-1)!;
  const time = last.get('createdAt') as Timestamp;
  return answer(page.posts, [
    'dated',
    legacyAfter,
    String(time.seconds),
    String(time.nanoseconds),
    last.id,
  ]);
}

function validStoredId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    !id.includes('/') &&
    id !== '.' &&
    id !== '..' &&
    !/^__.*__$/.test(id) &&
    Buffer.byteLength(id) <= 1500
  );
}

function documentId(segment: string | undefined) {
  if (!segment) throw notFound();
  if (DOCUMENT_ID.test(segment) && validStoredId(segment)) return segment;
  if (!/^~[A-Za-z0-9_-]{1,2000}$/.test(segment)) throw notFound();
  const id = Buffer.from(segment.slice(1), 'base64url').toString('utf8');
  if (!validStoredId(id) || discussionDocumentSegment(id) !== segment) throw notFound();
  return id;
}

function replyAnchor(scope: string, token: string) {
  const parts = decodeDiscussionCursor(scope, token);
  const [s, n, id] = parts;
  const seconds = Number(s);
  const nanos = Number(n);
  if (
    parts.length !== 3 ||
    !validStoredId(id) ||
    String(seconds) !== s ||
    !Number.isInteger(seconds) ||
    seconds < -62135596800 ||
    seconds > 253402300799 ||
    String(nanos) !== n ||
    !Number.isInteger(nanos) ||
    nanos < 0 ||
    nanos >= 1e9
  ) {
    throw badRequest('invalid-cursor', 'Invalid reply cursor');
  }
  return [new Timestamp(seconds, nanos), id] as const;
}

/** Leave room for the escaped post ID, signed cursor, and the head page's like count. */
export function replyPageAnswer(
  scope: string,
  postId: string,
  docs: readonly Readable[],
  budget = ANSWER_BUDGET_BYTES,
) {
  const room = budget - 32_768;
  let remaining = room;
  let consumed = 0;
  const replies: DiscussionReplyDto[] = [];
  for (const doc of docs.slice(0, REPLIES_PAGE_SIZE)) {
    const parsed = parseCloudDiscussionReply(doc.id, doc.data() ?? {}, doc.createTime);
    if (parsed) {
      const reply: DiscussionReplyDto = parsed;
      let bytes = jsonBytes(reply) + 1;
      // A manually imported record can exceed a whole response once JSON escapes its text.
      if (bytes > room && reply.authorId && reply.authorId.length > 128) {
        delete reply.authorId;
        bytes = jsonBytes(reply) + 1;
      }
      if (bytes > room) {
        const excerpt = reply.content
          .slice(0, MAX_REPLY_CONTENT)
          .replace(/[\uD800-\uDBFF]$/, '');
        reply.content = excerpt + '…（回覆內容過長，僅顯示前段）';
        bytes = jsonBytes(reply) + 1;
      }
      if (bytes > remaining) break;
      replies.push(reply);
      remaining -= bytes;
    }
    consumed++;
  }
  const last = docs[consumed - 1];
  const at = last?.data()?.createdAt as Timestamp | undefined;
  const nextCursor =
    consumed < docs.length && at
      ? encodeDiscussionCursor(scope, [
          String(at.seconds),
          String(at.nanoseconds),
          last.id,
        ])
      : null;
  return { postId, replies: replies.reverse(), nextCursor };
}

async function replyPage(
  ctx: CloudContext,
  postId: string,
  scope: string,
  anchor?: ReturnType<typeof replyAnchor>,
  budget = ANSWER_BUDGET_BYTES,
) {
  const ref = postsOf(ctx.db).doc(postId);
  // Since replies were introduced both writers and rules have required a Firestore timestamp.
  // The document ID breaks ties without losing the timestamp's precision.
  const ordered = ref
    .collection('replies')
    .where('createdAt', '>=', earliest)
    .where('createdAt', '<=', latest)
    .orderBy('createdAt', 'desc')
    .orderBy(FieldPath.documentId(), 'desc');
  const { docs } = await ctx.fs.query(anchor ? ordered.startAfter(...anchor) : ordered, {
    limit: REPLIES_PAGE_SIZE + 1,
    maxDocBytes: REPLY_DOC_BYTES,
    indexEntryBatches: 1,
  });
  return replyPageAnswer(scope, postId, docs, budget);
}

function reactionQuestion(ctx: CloudContext) {
  const id = ctx.params.questionId;
  if (!discussionPaperOf(id ?? ''))
    throw new CloudError('not-found', 'No such question', { reason: 'no-question' });
  return id;
}

async function readPostReactions(ctx: CloudContext) {
  const questionId = reactionQuestion(ctx);
  const postId = documentId(ctx.params.postId);
  if (ctx.params.postId !== discussionDocumentSegment(postId)) throw notFound();
  const scope = `replies/${questionId}/${postId}`;
  const anchor = ctx.params.cursor ? replyAnchor(scope, ctx.params.cursor) : undefined;
  const ref = postsOf(ctx.db).doc(postId);
  // Images are the one historically unbounded part of a post. Visibility needs only these fields.
  const parent = await ctx.fs.query(
    postsOf(ctx.db)
      .where(FieldPath.documentId(), '==', postId)
      .select('questionId', 'deleted', 'type', 'content', 'authorId'),
    { limit: 1, ...POST },
  );
  const doc = parent.docs[0];
  const data = doc?.data();
  if (
    !data ||
    data.questionId !== questionId ||
    !parseCloudDiscussionPost(postId, data, doc.createTime)
  ) {
    throw notFound();
  }
  if (anchor) return replyPage(ctx, postId, scope, anchor);
  // Both finish before a failure answers, so the request's log counts what each read.
  const [page, count] = await allFinished([
    replyPage(ctx, postId, scope),
    ctx.fs.count(ref.collection('likes'), { upTo: LIKE_COUNT_LIMIT }),
  ]);
  return {
    ...page,
    likes: Math.min(count, LIKE_COUNT_LIMIT - 1),
    likesLimited: count === LIKE_COUNT_LIMIT,
  };
}

async function legacyReactions(ctx: CloudContext) {
  const questionId = reactionQuestion(ctx);
  const { docs } = await ctx.fs.query(
    postsOf(ctx.db).where('questionId', '==', questionId),
    {
      limit: LEGACY_REACTION_POSTS,
      ...POST,
    },
  );
  const reactions: Record<string, { replies: DiscussionReplyDto[]; likedBy: string[] }> =
    Object.create(null);
  for (const doc of docs) {
    if (!parseCloudDiscussionPost(doc.id, doc.data(), doc.createTime)) continue;
    const [page, likes] = await allFinished([
      // Three reply previews share the response. A quarter remains for post IDs and old liker IDs.
      replyPage(
        ctx,
        doc.id,
        `replies/${questionId}/${doc.id}`,
        undefined,
        Math.floor(ANSWER_BUDGET_BYTES / 4),
      ),
      ctx.fs.query(doc.ref.collection('likes').select(), { limit: 10 }),
    ]);
    reactions[doc.id] = {
      replies: page.replies,
      likedBy: likes.docs.map((like) => like.id),
    };
  }
  return { questionId, reactions };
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
 * publisher chose it. The lookup asks for the account's explanations only; the author and
 * type are checked here too, so other posts in the list change nothing, but the answer is
 * only as new as the newest explanation the list holds.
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
  markerPageSize?: number;
}

export function createDiscussionRoutes({
  invalidate = invalidateTags,
  paperPageSize = PAPER_PAGE_SIZE,
  markerPageSize = MARKER_PAGE_SIZE,
}: DiscussionRouteOptions = {}): CloudRouteTable {
  if (
    !Number.isInteger(paperPageSize) ||
    paperPageSize < 1 ||
    paperPageSize > PAPER_PAGE_SIZE ||
    !Number.isInteger(markerPageSize) ||
    markerPageSize < 1 ||
    markerPageSize > MARKER_PAGE_SIZE
  ) {
    throw new RangeError('Discussion page size exceeds its read limit');
  }
  const purge = async (tags: readonly string[]) => {
    if (tags.length) await invalidate(tags);
  };
  // This instance's own copies only, so its next read shows the change (see reactionTags).
  const refresh = (tags: readonly string[]) => publicAnswers.forget(tags);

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
      { maxReads: 1, maxWrites: POST_UNITS + 1 },
    );
    await purge(postTags(questionId, 'existence'));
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
        // Explanations only: the author's other posts on the question would otherwise fill the
        // limit and leave the target out. Equality on three fields merges single-field
        // indexes: no composite index needed.
        const own = await transaction.query(
          postsOf(ctx.db)
            .where('questionId', '==', questionId)
            .where('authorId', '==', ctx.uid)
            .where('type', '==', 'explanation'),
          { limit: SHARE_LOOKUP_LIMIT, ...POST },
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
      { maxReads: SHARE_LOOKUP_LIMIT * POST_UNITS + 1, maxWrites: POST_UNITS + 1 },
    );
    if (result.wrote) {
      await purge(postTags(questionId, result.created ? 'existence' : 'text'));
    }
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
        const post = await transaction.get(ref, ONE_POST);
        const data = requireOwnEditable(post, ctx.uid);
        // As the old client's edit: the shown images kept, and deleted: false for a legacy post.
        const update = createCloudDiscussionPostEditData(
          content,
          publicImages(data.images),
        );
        // Saved unchanged (or a retry): nothing to count, write or purge.
        if (
          Object.entries(update).every(([field, value]) =>
            isDeepStrictEqual(data[field], value),
          )
        ) {
          return { stored: data, createTime: post.createTime, wrote: false };
        }
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'edits', ctx.now);
        transaction.update(ref, update);
        transaction.set(limitsRef, counted);
        const stored: DocumentData = { ...data, ...update };
        return { stored, createTime: post.createTime, wrote: true };
      },
      { maxReads: ONE_POST_UNITS + 1, maxWrites: POST_UNITS + 1 },
    );
    if (edited.wrote) await purge(postTags(edited.stored.questionId, 'text'));
    return { post: postDto(postId, edited.stored, edited.createTime) };
  }

  async function deletePost(ctx: CloudContext<'required'>) {
    const postId = documentId(ctx.params.postId);
    const ref = postsOf(ctx.db).doc(postId);
    const limitsRef = discussionLimitsRef(ctx.db, ctx.uid);
    const result = await inTransaction(
      ctx,
      async (transaction) => {
        const post = await transaction.get(ref, ONE_POST);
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
      { maxReads: ONE_POST_UNITS + 1, maxWrites: 2 },
    );
    if (result.wrote) await purge(postTags(result.questionId, 'existence'));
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
        const parent = requireActive(await transaction.get(ref, ONE_POST));
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'replies', ctx.now);
        transaction.set(replyRef, data);
        transaction.set(limitsRef, counted);
        return parent.questionId as unknown;
      },
      { maxReads: ONE_POST_UNITS + 1, maxWrites: REPLY_UNITS + 1 },
    );
    refresh(reactionTags(questionId));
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
        const reply = await transaction.get(replyRef, { maxDocBytes: REPLY_DOC_BYTES });
        // Already gone: deleting it again is done.
        if (!reply.exists) return { questionId: null as unknown, wrote: false };
        if (reply.data()?.authorId !== ctx.uid) {
          throw new CloudError('permission-denied', MESSAGES.notReplyAuthor, {
            reason: 'not-owner',
          });
        }
        const post = await transaction.get(ref, ONE_POST);
        const limits = await transaction.get(limitsRef);
        const counted = chargeContentLimit(limits.data(), 'edits', ctx.now);
        // Hard, as before: replies have no deleted state.
        transaction.delete(replyRef);
        transaction.set(limitsRef, counted);
        return { questionId: post.data()?.questionId as unknown, wrote: true };
      },
      { maxReads: REPLY_UNITS + ONE_POST_UNITS + 1, maxWrites: 2 },
    );
    if (result.wrote) refresh(reactionTags(result.questionId));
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
        const post = await transaction.get(ref, ONE_POST);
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
      { maxReads: ONE_POST_UNITS + 2, maxWrites: 2 },
    );
    if (result.wrote) refresh(reactionTags(result.questionId));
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
        const post = await transaction.get(ref, ONE_POST);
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
      { maxReads: ONE_POST_UNITS + 2, maxWrites: 2 },
    );
    // Reports are private: no public answer changed, so nothing to purge.
    return { reported: true };
  }

  async function myReports(ctx: CloudContext<'required'>, req: NextApiRequest) {
    const { postIds, includeLikes } = jsonBody(req);
    if (
      !Array.isArray(postIds) ||
      postIds.length > MY_REPORTS_LIMIT ||
      !postIds.every(validStoredId) ||
      (includeLikes !== undefined && typeof includeLikes !== 'boolean')
    ) {
      throw badRequest('invalid-post-ids', 'postIds must be up to 50 post ids');
    }
    const ids = [...new Set(postIds as string[])];
    if (!ids.length)
      return { reportedPostIds: [], ...(includeLikes ? { likedPostIds: [] } : {}) };
    const posts = ids.map((id) => postsOf(ctx.db).doc(id));
    const refs = posts.map((post) => post.collection('reports').doc(ctx.uid));
    if (includeLikes)
      refs.push(...posts.map((post) => post.collection('likes').doc(ctx.uid)));
    const docs = await ctx.fs.getDocs(refs);
    return {
      reportedPostIds: ids.filter((_, i) => docs[i].exists),
      ...(includeLikes
        ? { likedPostIds: ids.filter((_, i) => docs[i + ids.length].exists) }
        : {}),
    };
  }

  return [
    ...(
      [
        ['/discussions/paper/:subject/:year', paperTag],
        // Their own tag: an edit changes no marker, so it leaves these copies (postTags).
        ['/discussions/paper/:subject/:year/markers/:cursor', paperMarkersTag],
      ] as const
    ).map(
      ([path, tag]) =>
        ({
          path,
          route: {
            methods: ['GET'],
            auth: 'none',
            rate: 'anonymous',
            cache: {
              ...CACHE,
              tags: (ctx) => [tag(ctx.params.subject, ctx.params.year)],
            },
            async handle(ctx) {
              const paper = discussionPaper(
                ctx.params.subject ?? '',
                ctx.params.year ?? '',
              );
              if (!paper)
                throw new CloudError('not-found', 'No such paper', {
                  reason: 'no-paper',
                });
              const { prefix } = paper;
              if (ctx.params.cursor) {
                const after = decodeDiscussionCursor(
                  'markers/' + prefix,
                  ctx.params.cursor,
                );
                const range = paperRange(ctx.db, prefix);
                const [question, id] = after;
                let next = range;
                if (!question) next = range.startAt(id);
                else if (id)
                  next = range.orderBy(FieldPath.documentId()).startAfter(question, id);
                else next = range.startAfter(question);
                const read = await ctx.fs.query(next.select('questionId', 'deleted'), {
                  limit: markerPageSize + 1,
                  indexEntryBatches: question && id ? 1 : 0,
                });
                const docs = read.docs.slice(0, markerPageSize);
                const questionIds = markersOf(docs);
                return {
                  questionIds,
                  nextCursor:
                    read.size > markerPageSize
                      ? markerCursor(prefix, docs, questionIds)
                      : null,
                };
              }
              const read = await ctx.fs.query(paperRange(ctx.db, prefix), {
                limit: paperPageSize + 1,
                ...POST,
              });
              return paperAnswer(prefix, read.docs, paperPageSize);
            },
          },
        }) satisfies CloudRouteTable[number],
    ),
    ...[
      '/discussions/question/:questionId/posts',
      '/discussions/question/:questionId/posts/page/:cursor',
    ].map(
      (path) =>
        ({
          path,
          route: {
            methods: ['GET'],
            auth: 'none',
            rate: 'anonymous',
            cache: { ...CACHE, tags: (ctx) => [questionTag(ctx.params.questionId)] },
            async handle(ctx) {
              const questionId = ctx.params.questionId ?? '';
              if (!discussionPaperOf(questionId))
                throw new CloudError('not-found', 'No such question', {
                  reason: 'no-question',
                });
              return questionPage(ctx, questionId, ctx.params.cursor, paperPageSize);
            },
          },
        }) satisfies CloudRouteTable[number],
    ),
    {
      path: '/discussions/question/:questionId/reactions',
      route: {
        methods: ['GET'],
        auth: 'none',
        rate: 'anonymous',
        cache: {
          ...CACHE,
          // The question's own tag only: a post elsewhere in the paper changes nothing here,
          // and a post on this question purges this tag too (postTags).
          tags: (ctx) => [questionTag(ctx.params.questionId)],
        },
        async handle(ctx) {
          return legacyReactions(ctx);
        },
      },
    },
    ...[
      '/discussions/question/:questionId/posts/:postId/reactions',
      '/discussions/question/:questionId/posts/:postId/reactions/:cursor',
    ].map((path) => ({
      path,
      route: {
        methods: ['GET'] as const,
        auth: 'none' as const,
        rate: 'anonymous' as const,
        cache: {
          ...CACHE,
          tags: (ctx: CloudContext) => [questionTag(ctx.params.questionId)],
        },
        handle: readPostReactions,
      },
    })),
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
