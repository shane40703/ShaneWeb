import { parseQuestionId } from '@/lib/question-path';
import type {
  DiscussionPost,
  DiscussionPostType,
  DiscussionReply,
  ImageAttachment,
  QuestionId,
} from '@/lib/types';
import { subjects, years } from '@/question-bank/catalog';

/**
 * 討論區 posts as both sides handle them: the server turns discussionPosts documents into
 * these shapes and checks what may be written, the browser renders and sorts them. It imports
 * no Firebase SDK, so the API routes and the browser bundle share it.
 */

export const DISCUSSION_POST_TYPES = [
  'explanation',
  'supplement',
  'question',
  'correction',
] as const satisfies readonly DiscussionPostType[];

/** Every post and reply shows this name; the uid is kept only to check who may change it. */
export const ANONYMOUS_AUTHOR = '匿名使用者';
/** The stored string counts, rich-text format included, as the rules counted it. */
export const MAX_POST_CONTENT = 5000;
export const MAX_REPLY_CONTENT = 2000;

export interface SharedDiscussionPost extends DiscussionPost {
  authorId?: string;
  authorName?: string;
  likedByCurrentUser?: boolean;
  /** This account's like or unlike is on its way: its button waits for the answer. */
  likePending?: boolean;
  hasOlderReplies?: boolean;
  reactionsReady?: boolean;
  viewerReady?: boolean;
  likesLimited?: boolean;
  ownedByCurrentUser?: boolean;
}

/** A single CDN-safe spelling, including for IDs created outside the app's auto-ID writer. */
export function discussionDocumentSegment(id: string) {
  // /posts/page/:cursor is a sibling route of /posts/:postId/reactions.
  if (id !== 'page' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) return id;
  return '~' + btoa(String.fromCharCode(...new TextEncoder().encode(id)))
    .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** A post as the API sends it: what a reader takes from the document, without reactions. */
export interface DiscussionPostDto {
  id: string;
  questionId: QuestionId;
  type: DiscussionPostType;
  content: string;
  /** https addresses only. */
  images: ImageAttachment[];
  /** UTC ISO, so posts sort as strings. */
  createdAt: string;
  authorId?: string;
  authorName: string;
}

export interface DiscussionReplyDto {
  id: string;
  content: string;
  createdAt: string;
  authorId?: string;
}

export function isDiscussionPostType(value: unknown): value is DiscussionPostType {
  return (
    typeof value === 'string' &&
    (DISCUSSION_POST_TYPES as readonly string[]).includes(value)
  );
}

// Validation trims only to detect empty content; saved notes retain their indentation and blank lines.
export function normalizeDiscussionContent(content: string) {
  return content.trim() ? content : '';
}

export function createCloudDiscussionPostData({
  questionId,
  type,
  content,
  images,
  authorId,
  createdAt,
}: {
  questionId: QuestionId;
  type: DiscussionPostType;
  content: string;
  images: DiscussionPost['images'];
  authorId: string;
  createdAt: unknown;
}) {
  return {
    questionId,
    type,
    content,
    images,
    authorId,
    authorName: ANONYMOUS_AUTHOR,
    createdAt,
    deleted: false,
  };
}

export function createCloudDiscussionPostEditData(
  content: string,
  images: DiscussionPost['images'],
) {
  return {
    content,
    images,
    deleted: false,
  };
}

/** Readers keep one 題目詳解 per author per question: the first, so the newest once sorted. */
export function deduplicateAuthorExplanations<T extends SharedDiscussionPost>(
  posts: T[],
) {
  const seen = new Set<string>();
  return posts.filter((post) => {
    if (post.type !== 'explanation' || !post.authorId) return true;
    const key = `${post.questionId}:${post.authorId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Newest first by ISO createdAt, as every list shows posts; equal times keep their order. */
export function sortNewestFirst<T extends { createdAt: string }>(items: readonly T[]) {
  return [...items].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** Oldest first, as replies read. */
export function sortOldestFirst<T extends { createdAt: string }>(items: readonly T[]) {
  return [...items].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

function isoOf(value: unknown) {
  if (
    value &&
    typeof value === 'object' &&
    'toDate' in value &&
    typeof value.toDate === 'function'
  ) {
    const date: unknown = value.toDate();
    if (date instanceof Date && !Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

/**
 * A Timestamp as UTC ISO. A document without one (none since the rules required it) takes the
 * document's own creation time when the caller has it, so its place stays the same.
 */
function timestampToIso(value: unknown, fallback?: unknown) {
  return isoOf(value) ?? isoOf(fallback) ?? new Date().toISOString();
}

/** Stored images that may be shown: complete, with an https address (never a data: URL). */
export function publicImages(value: unknown): ImageAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((image: unknown) => {
    if (
      !image ||
      typeof image !== 'object' ||
      !('id' in image) ||
      !('name' in image) ||
      !('type' in image) ||
      !('dataUrl' in image) ||
      typeof image.id !== 'string' ||
      typeof image.name !== 'string' ||
      typeof image.type !== 'string' ||
      typeof image.dataUrl !== 'string' ||
      !image.dataUrl.startsWith('https://')
    )
      return [];
    return [{ id: image.id, name: image.name, type: image.type, dataUrl: image.dataUrl }];
  });
}

/** A discussionPosts document as readers show it; null for a deleted or malformed one. */
export function parseCloudDiscussionPost(
  id: string,
  data: Record<string, unknown>,
  createTime?: unknown,
) {
  if (
    data.deleted === true ||
    typeof data.questionId !== 'string' ||
    !isDiscussionPostType(data.type) ||
    typeof data.content !== 'string' ||
    typeof data.authorId !== 'string'
  ) {
    return null;
  }
  return {
    id,
    questionId: data.questionId as QuestionId,
    type: data.type,
    content: data.content,
    images: publicImages(data.images),
    createdAt: timestampToIso(data.createdAt, createTime),
    likes: 0,
    replies: [],
    reported: false,
    authorId: data.authorId,
    authorName:
      typeof data.authorName === 'string' && data.authorName.trim()
        ? data.authorName
        : ANONYMOUS_AUTHOR,
  } satisfies SharedDiscussionPost;
}

export function parseCloudDiscussionReply(
  id: string,
  data: Record<string, unknown>,
  createTime?: unknown,
) {
  if (typeof data.content !== 'string' || typeof data.authorId !== 'string') {
    return null;
  }
  return {
    id,
    content: data.content,
    createdAt: timestampToIso(data.createdAt, createTime),
    authorId: data.authorId,
  } satisfies DiscussionReply & { authorId: string };
}

/** The fields of a post that cross the API, in one order, so two copies compare as text. */
export function discussionPostDto(post: SharedDiscussionPost): DiscussionPostDto {
  return {
    id: post.id,
    questionId: post.questionId,
    type: post.type,
    content: post.content,
    images: post.images,
    createdAt: post.createdAt,
    ...(post.authorId === undefined ? {} : { authorId: post.authorId }),
    authorName: post.authorName ?? ANONYMOUS_AUTHOR,
  };
}

const isIsoTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** A post from the API, checked again (a proxy may have changed it); null when unusable. */
export function parseDiscussionPostDto(value: unknown): SharedDiscussionPost | null {
  if (!value || typeof value !== 'object') return null;
  const dto = value as Record<string, unknown>;
  if (
    typeof dto.id !== 'string' ||
    !dto.id ||
    typeof dto.questionId !== 'string' ||
    !isDiscussionPostType(dto.type) ||
    typeof dto.content !== 'string' ||
    !isIsoTime(dto.createdAt)
  ) {
    return null;
  }
  return {
    id: dto.id,
    questionId: dto.questionId,
    type: dto.type,
    content: dto.content,
    images: publicImages(dto.images),
    createdAt: dto.createdAt,
    likes: 0,
    replies: [],
    reported: false,
    ...(typeof dto.authorId === 'string' ? { authorId: dto.authorId } : {}),
    authorName:
      typeof dto.authorName === 'string' && dto.authorName.trim()
        ? dto.authorName
        : ANONYMOUS_AUTHOR,
  };
}

export function parseDiscussionReplyDto(
  value: unknown,
): (DiscussionReply & { authorId: string }) | null {
  if (!value || typeof value !== 'object') return null;
  const dto = value as Record<string, unknown>;
  if (
    typeof dto.id !== 'string' ||
    !dto.id ||
    typeof dto.content !== 'string' ||
    typeof dto.authorId !== 'string' ||
    !isIsoTime(dto.createdAt)
  ) {
    return null;
  }
  return {
    id: dto.id,
    content: dto.content,
    createdAt: dto.createdAt,
    authorId: dto.authorId,
  };
}

export interface DiscussionPaper {
  subject: string;
  year: number;
  /** The paper's question id prefix, as 'law-114-': it covers 'law-114-01' and 'law-114-written-01'. */
  prefix: string;
}

const SUBJECT_IDS: readonly string[] = subjects.map((subject) => subject.id);

/**
 * A catalog paper from the API's {subject}/{year} path; null otherwise. One spelling only
 * ('114', never '0114'), so each paper has a single cached address.
 */
export function discussionPaper(subject: string, year: string): DiscussionPaper | null {
  if (!SUBJECT_IDS.includes(subject) || !/^\d{3}$/.test(year)) return null;
  const number = Number(year);
  return years.includes(number)
    ? { subject, year: number, prefix: `${subject}-${number}-` }
    : null;
}

/** The catalog paper a question id belongs to; null for anything that is not one. */
export function discussionPaperOf(questionId: string): DiscussionPaper | null {
  const parsed = parseQuestionId(questionId);
  return parsed ? discussionPaper(parsed.subject, String(parsed.year)) : null;
}

/** The catalog paper of a prefix such as 'law-114-'. */
export function discussionPaperOfPrefix(prefix: string): DiscussionPaper | null {
  const match = /^([a-z]+)-(\d{3})-$/.exec(prefix);
  return match ? discussionPaper(match[1], match[2]) : null;
}

/**
 * HH:mm on this device's clock, with 明天 when that is the next day here: Pacific midnight is
 * 16:00 (15:00 in summer) in Taiwan. Rounded up: at 15:59:30 the budget is still spent at 15:59.
 */
function resumeClock(until: number, now: number) {
  const at = new Date(Math.ceil(until / 60_000) * 60_000);
  const day = at.toDateString() === new Date(now).toDateString() ? '' : '明天 ';
  return `${day}${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/** Why 送出共享投稿, 回覆, 按讚, 檢舉 and 分享到討論版 wait, and until when (local time). */
export function discussionPausedMessage(pausedUntil: number, now = Date.now()) {
  return `今天的雲端額度已用完，${resumeClock(pausedUntil, now)} 後可以再發文。`;
}

/**
 * A public read refused for the address's daily allowance (ip-daily-limit): people behind one
 * address (a school, a carrier) share it, so it says so rather than blaming the connection.
 */
export function addressLimitMessage(resetAt: number, now = Date.now()) {
  return `這個網路今天讀取共享投稿的次數已達上限，${resumeClock(resetAt, now)} 後重新整理網頁即可讀取。`;
}

/**
 * An account's daily count used up, as the server says it (「今天的發文次數已達上限。」), and when
 * the counts start again here. They reset with the budget, so before 16:00 that is today.
 */
export function dailyLimitMessage(message: string, resetAt: number, now = Date.now()) {
  return `${message.replace(/。$/, '')}，${resumeClock(resetAt, now)} 後可以再試。`;
}
