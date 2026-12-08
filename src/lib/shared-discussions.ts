import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useOptionalCloudSync } from '@/components/cloud-sync-provider';
import { CloudApiError, cloudFetch, isCloudPaused } from '@/lib/cloud-api';
import { createVisiblePoller } from '@/lib/cloud-poll';
import {
  addressLimitMessage,
  dailyLimitMessage,
  deduplicateAuthorExplanations,
  discussionPaperOf,
  discussionPaperOfPrefix,
  discussionPausedMessage,
  discussionPostDto,
  normalizeDiscussionContent,
  parseDiscussionPostDto,
  parseDiscussionReplyDto,
  discussionDocumentSegment,
  sortNewestFirst,
  sortOldestFirst,
  type DiscussionPostDto,
  type DiscussionReplyDto,
  type SharedDiscussionPost,
} from '@/lib/discussion-posts';
import {
  firebaseConfigurationAvailable,
  firebaseRunsHere,
  getFirebaseServices,
} from '@/lib/firebase-client';
import type { DiscussionPost, DiscussionPostType, QuestionId } from '@/lib/types';
import { useAppState } from '@/state/app-state';

export {
  createCloudDiscussionPostData,
  createCloudDiscussionPostEditData,
  deduplicateAuthorExplanations,
  normalizeDiscussionContent,
  parseCloudDiscussionPost,
  parseCloudDiscussionReply,
  type SharedDiscussionPost,
} from '@/lib/discussion-posts';

/**
 * 討論區 in the browser. Without Firebase configuration everything stays in AppState, as it
 * always did. With it, posts come from /api/cloud/discussions: one cached read per paper that
 * every view of a question shares, replies and likes read only while 討論區 shows, and writes
 * that return what they stored, so the writer sees it before the CDN's copy catches up.
 */

export interface DiscussionPublishResult {
  imagesShared: boolean;
}

const READ_FAILURE = '無法讀取共享投稿，請檢查網路連線後重試。';
/** Nothing the network or a retry can fix: a deployment without the server's key. */
const READ_UNAVAILABLE = '共享投稿暫時無法使用。';
const READ_PAUSED = '今天的雲端額度已用完，暫時無法讀取共享投稿。';
const READ_TOO_OFTEN = '讀取共享投稿太頻繁，請稍候再試。';

/** What a failed read of the posts says, by why it failed. */
function readFailureOf(error: unknown) {
  if (error instanceof CloudApiError) {
    if (error.reason === 'not-configured') return READ_UNAVAILABLE;
    // Many people behind one address (a school, a carrier) share its daily allowance.
    if (error.reason === 'ip-daily-limit' && typeof error.retryAt === 'number') {
      return addressLimitMessage(error.retryAt);
    }
    if (error.reason === 'rate-limited') return READ_TOO_OFTEN;
  }
  return isCloudPaused(error) ? READ_PAUSED : READ_FAILURE;
}

/** 討論區 open and the page visible: posts read again this often (replies and likes are not). */
const PAPER_POLL_MS = 60_000;
/** A tab coming back reads again only when its last read is at least this old. */
const VISIBLE_MIN_GAP_MS = 30_000;
/** A view that opens within this long of a paper's read takes that read as current. */
const PAPER_FRESH_MS = 60_000;
/**
 * How long this tab shows its own writes over what it reads. A read may still be older than a
 * write for a while after one that showed it: the CDN keeps a copy 60 s and may serve it 300 s
 * past that while it fetches anew, and another server instance may hand it a copy from before
 * the write for 15 s (its copySeconds). Eight minutes covers all of it and the next poll.
 * Replies and likes are read once per page load, not polled: this tab's own stay as long as
 * the page does, and the eight minutes only decide whether the next page load shows them.
 */
const OVERLAY_TTL_MS = 8 * 60_000;
const OVERLAY_STORAGE_KEY = 'shaneweb:discussion-overlay';
/** A spent budget without a reset time, or Firestore's own quota, is tried again after this. */
const DEFAULT_PAUSE_MS = 5 * 60_000;
const AUTOMATIC_REACTION_POSTS = 3;

const subscribeToNothing = () => () => undefined;
const assumeRunning = () => false;
// Asked during render, so it must start nothing: getFirebaseServices() would start Firebase.
const servicesMissing = () => !firebaseRunsHere();

/**
 * Firebase can be configured and still not run on this device (it is held back for crawlers):
 * nothing is read then, so nothing may wait for it. A store, as in useClientReady, so no
 * effect sets state; the server cannot tell, so hydration renders the wait as it always did.
 */
function useFirebaseUnavailable(enabled: boolean) {
  return useSyncExternalStore(
    subscribeToNothing,
    enabled ? servicesMissing : assumeRunning,
    assumeRunning,
  );
}

const nothing = () => null;

// ---- Paused: a daily budget is spent ----

let pausedUntil: number | null = null;
let pauseTimer: ReturnType<typeof setTimeout> | null = null;
const pauseListeners = new Set<() => void>();

function setPausedUntil(next: number | null) {
  if (pausedUntil === next) return;
  pausedUntil = next;
  if (pauseTimer !== null) clearTimeout(pauseTimer);
  pauseTimer = null;
  if (next !== null) {
    // Writes may be tried again once the budget resets, whether or not anything read since.
    // Nothing here can ask sooner without a write, so the buttons stay off until then: a
    // reload, or an edit or deletion that goes through, ends it early (the owner may lift a
    // pause or raise the limit before the reset).
    pauseTimer = setTimeout(
      () => setPausedUntil(null),
      Math.min(2 ** 31 - 1, Math.max(0, next - Date.now())),
    );
  }
  pauseListeners.forEach((listener) => listener());
}

/**
 * Any discussion call that finds the day's budget spent pauses every discussion write on the
 * page. A spent share of requests without an account (anonymous-budget) stops the public reads
 * alone: posting and the other signed-in calls run on the rest of the budget. Firestore's own
 * quota (firestore-quota) names the next reset too, which is when Spark's free quota comes back,
 * but on Blaze it is a passing throttle: it pauses DEFAULT_PAUSE_MS at most. A pause is never
 * shortened this way: only a write that goes through lifts one early.
 */
function noteFailure(error: unknown) {
  if (!isCloudPaused(error) || error.reason === 'anonymous-budget') return;
  const now = Date.now();
  const longest = error.reason === 'firestore-quota' ? now + DEFAULT_PAUSE_MS : Infinity;
  const until =
    typeof error.retryAt === 'number' && error.retryAt > now
      ? Math.min(error.retryAt, longest)
      : now + DEFAULT_PAUSE_MS;
  setPausedUntil(Math.max(until, pausedUntil ?? 0));
}

/**
 * A write that goes through lifts it early. Reads prove nothing: a public one may come from
 * the CDN's copy, which answers whatever the budget, so it would lift the pause every minute
 * while writes are still refused. Otherwise it lasts until the time the server named.
 */
function noteWritten() {
  setPausedUntil(null);
}

const subscribePause = (listener: () => void) => {
  pauseListeners.add(listener);
  return () => {
    pauseListeners.delete(listener);
  };
};
const currentPause = () => pausedUntil;

function usePausedUntil(enabled: boolean) {
  return useSyncExternalStore(subscribePause, enabled ? currentPause : nothing, nothing);
}

// ---- The overlay: this tab's own writes, shown over every read for OVERLAY_TTL_MS ----

interface OverlayPost {
  questionId: string;
  /** As stored; null once deleted. */
  post: DiscussionPostDto | null;
  at: number;
}

interface OverlayReply {
  postId: string;
  /** As stored; null once deleted. */
  reply: DiscussionReplyDto | null;
  at: number;
}

interface OverlayLike {
  postId: string;
  uid: string;
  liked: boolean;
  /**
   * The count shown since this like: the page reads no count again, and the one read at a page
   * load may come from a copy older than the like. None in an entry an older version wrote.
   */
  likes?: number;
  /** Not answered yet: kept off sessionStorage, so a page load shows only likes the server has. */
  pending?: true;
  at: number;
}

interface Overlay {
  posts: Readonly<Record<string, OverlayPost>>;
  replies: Readonly<Record<string, OverlayReply>>;
  /** By `${postId}/${uid}`. */
  likes: Readonly<Record<string, OverlayLike>>;
}

const EMPTY_OVERLAY: Overlay = { posts: {}, replies: {}, likes: {} };
/** Null until read from sessionStorage, which keeps it across a full page load. */
let overlayState: Overlay | null = null;
let overlayTimer: ReturnType<typeof setTimeout> | null = null;
const overlayListeners = new Set<() => void>();

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Entries newer than the TTL; the same object when none expired. Replies and likes leave only at
 * a page load (`all`): the page does not read them again, so its own stay over the one read.
 */
function pruneOverlay(current: Overlay, now: number, all = false): Overlay {
  const live = <T extends { at: number }>(entries: Readonly<Record<string, T>>) => {
    const kept = Object.entries(entries).filter(
      ([, entry]) => entry.at + OVERLAY_TTL_MS > now,
    );
    return kept.length === Object.keys(entries).length
      ? entries
      : Object.fromEntries(kept);
  };
  const posts = live(current.posts);
  const replies = all ? live(current.replies) : current.replies;
  const likes = all ? live(current.likes) : current.likes;
  return posts === current.posts && replies === current.replies && likes === current.likes
    ? current
    : { posts, replies, likes };
}

/** The object entries of one stored map; anything else in it is dropped. */
function storedEntries(value: unknown): Array<[string, Record<string, unknown>]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      Boolean(entry[1]) && typeof entry[1] === 'object',
  );
}

/** What sessionStorage holds, each entry checked again: another version may have written it. */
function storedOverlay(): Overlay {
  let raw: unknown;
  try {
    raw = JSON.parse(sessionStorage.getItem(OVERLAY_STORAGE_KEY) ?? 'null');
  } catch {
    return EMPTY_OVERLAY;
  }
  if (!raw || typeof raw !== 'object') return EMPTY_OVERLAY;
  const source = raw as Record<string, unknown>;
  const posts: Record<string, OverlayPost> = {};
  for (const [id, entry] of storedEntries(source.posts)) {
    const post = entry.post === null ? null : parseDiscussionPostDto(entry.post);
    if (typeof entry.questionId !== 'string' || !isTime(entry.at)) continue;
    if (entry.post !== null && (!post || post.id !== id)) continue;
    posts[id] = {
      questionId: entry.questionId,
      post: post && discussionPostDto(post),
      at: entry.at,
    };
  }
  const replies: Record<string, OverlayReply> = {};
  for (const [id, entry] of storedEntries(source.replies)) {
    const reply = entry.reply === null ? null : parseDiscussionReplyDto(entry.reply);
    if (typeof entry.postId !== 'string' || !isTime(entry.at)) continue;
    if (entry.reply !== null && (!reply || reply.id !== id)) continue;
    replies[id] = { postId: entry.postId, reply, at: entry.at };
  }
  const likes: Record<string, OverlayLike> = {};
  for (const [key, entry] of storedEntries(source.likes)) {
    if (
      typeof entry.postId !== 'string' ||
      typeof entry.uid !== 'string' ||
      typeof entry.liked !== 'boolean' ||
      !isTime(entry.at)
    ) {
      continue;
    }
    likes[key] = {
      postId: entry.postId,
      uid: entry.uid,
      liked: entry.liked,
      ...(Number.isSafeInteger(entry.likes) && (entry.likes as number) >= 0
        ? { likes: entry.likes as number }
        : {}),
      at: entry.at,
    };
  }
  return { posts, replies, likes };
}

function overlaySnapshot(): Overlay {
  if (overlayState === null) {
    overlayState =
      typeof window === 'undefined'
        ? EMPTY_OVERLAY
        : pruneOverlay(storedOverlay(), Date.now(), true);
    scheduleOverlayPrune();
  }
  return overlayState;
}

function scheduleOverlayPrune() {
  if (overlayTimer !== null) clearTimeout(overlayTimer);
  overlayTimer = null;
  const current = overlayState ?? EMPTY_OVERLAY;
  // Only posts leave while the page lasts (see pruneOverlay).
  const times = Object.values(current.posts).map((entry) => entry.at);
  if (!times.length) return;
  const due = Math.min(...times) + OVERLAY_TTL_MS - Date.now();
  overlayTimer = setTimeout(
    () => {
      overlayTimer = null;
      updateOverlay((value) => value);
      // A timer and Date.now() round differently, and a clock being corrected can fall behind:
      // run a little before its time, it pruned nothing and armed no timer, so wait again.
      if (overlayTimer === null) scheduleOverlayPrune();
    },
    Math.min(2 ** 31 - 1, Math.max(0, due)),
  );
}

/** Applies `change` (and the TTL), keeps the result for this tab's session and tells every view. */
function updateOverlay(change: (current: Overlay) => Overlay) {
  const current = overlaySnapshot();
  const next = pruneOverlay(change(current), Date.now());
  if (next === current) return;
  overlayState = next;
  try {
    const likes = Object.fromEntries(
      Object.entries(next.likes).filter(([, entry]) => !entry.pending),
    );
    const empty =
      !Object.keys(next.posts).length &&
      !Object.keys(next.replies).length &&
      !Object.keys(likes).length;
    if (empty) sessionStorage.removeItem(OVERLAY_STORAGE_KEY);
    else sessionStorage.setItem(OVERLAY_STORAGE_KEY, JSON.stringify({ ...next, likes }));
  } catch {
    // Blocked storage: the overlay still lasts until this page goes.
  }
  scheduleOverlayPrune();
  overlayListeners.forEach((listener) => listener());
}

function rememberPost(value: unknown) {
  const post = parseDiscussionPostDto(value);
  if (!post) return;
  const stored = discussionPostDto(post);
  updateOverlay((current) => ({
    ...current,
    posts: {
      ...current.posts,
      [stored.id]: { questionId: stored.questionId, post: stored, at: Date.now() },
    },
  }));
}

function rememberDeletedPost(postId: string, questionId: string) {
  updateOverlay((current) => ({
    ...current,
    posts: { ...current.posts, [postId]: { questionId, post: null, at: Date.now() } },
  }));
}

function rememberReply(
  postId: string,
  replyId: string,
  reply: DiscussionReplyDto | null,
) {
  updateOverlay((current) => ({
    ...current,
    replies: { ...current.replies, [replyId]: { postId, reply, at: Date.now() } },
  }));
}

function rememberLike(
  postId: string,
  uid: string,
  liked: boolean | null,
  count?: number,
  pending = false,
) {
  updateOverlay((current) => {
    const likes = { ...current.likes };
    if (liked === null) delete likes[`${postId}/${uid}`];
    else
      likes[`${postId}/${uid}`] = {
        postId,
        uid,
        liked,
        ...(count === undefined ? {} : { likes: count }),
        ...(pending ? { pending: true as const } : {}),
        at: Date.now(),
      };
    return { ...current, likes };
  });
}

const subscribeOverlay = (listener: () => void) => {
  overlayListeners.add(listener);
  return () => {
    overlayListeners.delete(listener);
  };
};
const emptyOverlay = () => EMPTY_OVERLAY;

function useOverlay(enabled: boolean) {
  return useSyncExternalStore(
    subscribeOverlay,
    enabled ? overlaySnapshot : emptyOverlay,
    emptyOverlay,
  );
}

// ---- Papers: one read of a paper serves every view of its questions ----

/** A paper's posts as the API last answered. */
interface PaperRead {
  /** The questions with shared content, for the tiles, as the server listed them. */
  questionIds: readonly string[];
  /** Each question's posts, newest first, before one explanation per author is kept. */
  byQuestion: ReadonlyMap<string, readonly SharedDiscussionPost[]>;
  /** The read as text, so an answer that changes nothing keeps the read as it is. */
  key: string;
  nextCursor: string | null;
  incompleteFrom: string | null;
  legacy: boolean;
}

interface PaperEntry {
  /** The last successful first page for this paper or question. */
  read: PaperRead | null;
  /** When the last good read arrived, and when a read last started. */
  fetchedAt: number;
  askedAt: number;
  request: Promise<PaperRead> | null;
  /** What the last read's failure says; empty once a read arrives. */
  failure: string;
  listeners: Set<() => void>;
}

const papers = new Map<string, PaperEntry>();
const MAX_IDLE_PAGES = 32;
// The serialized comparison key covers all retained text, including long legacy image URLs.
const MAX_IDLE_PAGE_CHARACTERS = 2 * 1024 * 1024;

function trimIdlePages() {
  let pagesLeft = MAX_IDLE_PAGES;
  let charactersLeft = MAX_IDLE_PAGE_CHARACTERS;
  // paperEntry moves each accessed page to the end. Keep the most recently used idle pages.
  for (const [prefix, entry] of [...papers].reverse()) {
    if (entry.listeners.size || entry.request) continue;
    const characters = entry.read?.key.length ?? 0;
    if (pagesLeft === 0 || characters > charactersLeft) {
      papers.delete(prefix);
    } else {
      pagesLeft--;
      charactersLeft -= characters;
    }
  }
}

/** The words for the last failed read of the paper. */
const failureOf = (prefix: string | null) =>
  (prefix !== null && papers.get(prefix)?.failure) || READ_FAILURE;

function paperEntry(prefix: string) {
  let entry = papers.get(prefix);
  if (entry) {
    papers.delete(prefix);
  } else {
    entry = {
      read: null,
      fetchedAt: -Infinity,
      askedAt: -Infinity,
      request: null,
      failure: '',
      listeners: new Set(),
    };
  }
  papers.set(prefix, entry);
  return entry;
}

function unreadable() {
  return new CloudApiError({
    code: 'unavailable',
    message: 'The discussion answer could not be read',
    status: 200,
  });
}

function readPage(answer: unknown, previous: PaperRead | null, scope: string): PaperRead {
  if (!answer || typeof answer !== 'object') throw unreadable();
  const data = answer as Record<string, unknown>;
  const isQuestion = discussionPaperOf(scope) !== null;
  const posts = scope === 'markers' ? [] : data.posts;
  const questionIds = isQuestion ? [scope] : data.questionIds;
  if (
    !Array.isArray(questionIds) ||
    !Array.isArray(posts) ||
    (isQuestion && data.questionId !== scope)
  )
    throw unreadable();
  if (
    data.nextCursor != null &&
    (typeof data.nextCursor !== 'string' || !data.nextCursor)
  )
    throw unreadable();
  const nextCursor = typeof data.nextCursor === 'string' ? data.nextCursor : null;
  // Old deployments omit nextCursor altogether. A continuation without a frontier
  // makes every question uncertain until its own route answers.
  const incompleteFrom = nextCursor
    ? typeof data.incompleteFrom === 'string'
      ? data.incompleteFrom
      : ''
    : null;
  const legacy = data.legacy === true;
  const ids = [
    ...new Set(questionIds.filter((id): id is string => typeof id === 'string')),
  ];
  const parsed = sortNewestFirst(
    posts.flatMap((post: unknown) => {
      const read = parseDiscussionPostDto(post);
      return read ? [read] : [];
    }),
  );
  const key = JSON.stringify([ids, parsed, nextCursor, incompleteFrom, legacy]);
  if (previous?.key === key) return previous;
  const byQuestion = new Map<string, SharedDiscussionPost[]>();
  for (const post of parsed) {
    const list = byQuestion.get(post.questionId);
    if (list) list.push(post);
    else byQuestion.set(post.questionId, [post]);
  }
  return { questionIds: ids, byQuestion, key, nextCursor, incompleteFrom, legacy };
}

function readPath(resource: string) {
  if (discussionPaperOf(resource)) return '/discussions/question/' + resource + '/posts';
  const paper = discussionPaperOfPrefix(resource);
  return paper ? '/discussions/paper/' + paper.subject + '/' + paper.year : null;
}

/** Reads the paper; a read already on its way is shared. Fails as cloudFetch does. */
function fetchPaper(prefix: string): Promise<PaperRead> {
  const entry = paperEntry(prefix);
  if (entry.request) return entry.request;
  const path = readPath(prefix);
  if (!path) return Promise.reject(unreadable());
  entry.askedAt = Date.now();
  const request = cloudFetch<unknown>(path)
    .then(
      (answer) => {
        const read = readPage(answer, entry.read, prefix);
        entry.read = read;
        entry.fetchedAt = Date.now();
        entry.failure = '';
        return read;
      },
      (error: unknown) => {
        noteFailure(error);
        entry.failure = readFailureOf(error);
        throw error;
      },
    )
    .finally(() => {
      if (entry.request === request) entry.request = null;
      entry.listeners.forEach((listener) => listener());
      trimIdlePages();
    });
  entry.request = request;
  // Whoever asked handles the failure; this only keeps it from being reported as unhandled.
  request.catch(() => undefined);
  return request;
}

/** The paper's read when one arrived within `maxAgeMs`, otherwise a new one. */
function loadPaper(prefix: string, maxAgeMs: number) {
  const entry = paperEntry(prefix);
  if (!entry.request && entry.read && Date.now() - entry.fetchedAt < maxAgeMs) {
    return Promise.resolve(entry.read);
  }
  return fetchPaper(prefix);
}

/** The paper's last good read, kept current by every read of it on the page. */
function usePaperCopy(prefix: string | null) {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (prefix === null) return () => undefined;
      const { listeners } = paperEntry(prefix);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        trimIdlePages();
      };
    },
    [prefix],
  );
  const snapshot = useCallback(
    () => (prefix === null ? null : (papers.get(prefix)?.read ?? null)),
    [prefix],
  );
  return useSyncExternalStore(subscribe, snapshot, nothing);
}

/** Follow marker pages in the background and load post pages on request. A refresh
 * with a different first page or a different question discards its continuations. */
function useExtraPages(
  resource: string | null,
  head: PaperRead | null,
  kind: 'markers' | 'posts',
) {
  const [tail, setTail] = useState<{
    head: PaperRead;
    pages: PaperRead[];
    busy: boolean;
    error: string;
  } | null>(null);
  const pending = useRef<PaperRead | null>(null);
  const current = tail?.head === head ? tail : null;
  const last = current?.pages.at(-1) ?? head;
  const cursor = last?.nextCursor ?? null;
  const load = useCallback(async (restart = false) => {
    const next = restart ? head?.nextCursor : cursor;
    if (!resource || !next || !head || pending.current === head) return;
    const path = readPath(resource);
    if (!path) return;
    pending.current = head;
    const pages = restart ? [] : (current?.pages ?? []);
    setTail({ head, pages, busy: true, error: '' });
    try {
      const data = await cloudFetch<unknown>(
        path + (kind === 'markers' ? '/markers/' : '/page/') + next,
      );
      const page = readPage(data, null, kind === 'markers' ? 'markers' : resource);
      if (
        page.nextCursor !== null &&
        (page.nextCursor === head.nextCursor ||
          pages.some((previous) => previous.nextCursor === page.nextCursor))
      ) {
        throw unreadable();
      }
      setTail((old) =>
        old?.head === head
          ? { head, pages: [...pages, page], busy: false, error: '' }
          : old,
      );
    } catch (error) {
      noteFailure(error);
      setTail((old) =>
        old?.head === head
          ? { head, pages, busy: false, error: readFailureOf(error) }
          : old,
      );
    } finally {
      if (pending.current === head) pending.current = null;
    }
  }, [current, cursor, head, kind, resource]);
  useEffect(() => {
    if (kind === 'markers' && cursor && !current?.busy && !current?.error) {
      void load();
    }
  }, [current, cursor, kind, load]);
  return {
    pages: current?.pages,
    load,
    hasMore: Boolean(cursor),
    legacy: last?.legacy ?? false,
    loading: current?.busy ?? false,
    error: current?.error ?? '',
  };
}

const NO_POSTS: SharedDiscussionPost[] = [];
const folded = new WeakMap<readonly SharedDiscussionPost[], SharedDiscussionPost[]>();

/** One explanation per author, worked out once per read, so an unchanged question keeps its list. */
function foldExplanations(posts: readonly SharedDiscussionPost[]) {
  let result = folded.get(posts);
  if (!result) {
    result = deduplicateAuthorExplanations([...posts]);
    folded.set(posts, result);
  }
  return result;
}

function overlayPostsOf(current: Overlay, matches: (questionId: string) => boolean) {
  return Object.entries(current.posts).filter(([, entry]) => matches(entry.questionId));
}

/** A question's posts: the read, with this tab's own changes on top, as every reader lists them. */
function questionPostsFrom(
  posts: readonly SharedDiscussionPost[],
  own: ReadonlyArray<readonly [string, OverlayPost]>,
) {
  if (!own.length) return foldExplanations(posts);
  const changed = new Map(own);
  const merged = posts.filter((post) => !changed.has(post.id));
  for (const [, entry] of own) {
    const post = entry.post && parseDiscussionPostDto(entry.post);
    if (post) merged.push(post);
  }
  // Sorted before folding, so the newest explanation of each author is the one kept.
  return deduplicateAuthorExplanations(sortNewestFirst(merged));
}

function mergePaper(read: PaperRead | null, current: Overlay, prefix: string | null) {
  const posts = new Map<string, SharedDiscussionPost[]>();
  const questionIds = new Set(read?.questionIds ?? []);
  if (prefix === null) return { questionIds: [...questionIds], posts };
  const own = overlayPostsOf(current, (questionId) => questionId.startsWith(prefix));
  const questions = new Set([
    ...(read?.byQuestion.keys() ?? []),
    ...own.map(([, entry]) => entry.questionId),
  ]);
  for (const questionId of questions) {
    const list = questionPostsFrom(
      read?.byQuestion.get(questionId) ?? NO_POSTS,
      own.filter(([, entry]) => entry.questionId === questionId),
    );
    if (list.length) posts.set(questionId, list);
    if (own.some(([, entry]) => entry.questionId === questionId && entry.post)) {
      questionIds.add(questionId);
    }
  }
  return { questionIds: [...questionIds], posts };
}

/**
 * Share a bounded preview between the question and the tiles. The first unconsumed question
 * marks the start of uncertain coverage. Additional marker pages contain only question IDs.
 * A stale preview can show known posts while a fresh read settles.
 */
export function usePaperDiscussions(
  prefix: string | null,
  { poll = false }: { poll?: boolean } = {},
) {
  const { state } = useAppState();
  const enabled = firebaseConfigurationAvailable();
  const unavailable = useFirebaseUnavailable(enabled);
  const catalogPaper = prefix !== null && discussionPaperOfPrefix(prefix) !== null;
  // Without Firebase, without a paper, or for a paper outside the catalog, nothing is read.
  const readPrefix = enabled && !unavailable && catalogPaper ? prefix : null;
  const copy = usePaperCopy(readPrefix);
  const overlay = useOverlay(enabled);
  // The paper whose new read has answered, and the one it failed for.
  const [settledPrefix, setSettledPrefix] = useState<string | null>(null);
  const [failedPrefix, setFailedPrefix] = useState<string | null>(null);
  // Each paper on screen is read anew, back from its overview or another paper too: until that
  // read answers, an earlier answer or failure is not this one's.
  const [readingFor, setReadingFor] = useState(prefix);
  if (readingFor !== prefix) {
    setReadingFor(prefix);
    setSettledPrefix(null);
    setFailedPrefix(null);
  }

  useEffect(() => {
    if (readPrefix === null || !getFirebaseServices()) return;
    let active = true;
    void fetchPaper(readPrefix).then(
      () => {
        if (!active) return;
        setSettledPrefix(readPrefix);
        setFailedPrefix(null);
      },
      () => {
        // A failed read ends the wait too, or the paper's questions would wait for good.
        if (!active) return;
        setSettledPrefix(readPrefix);
        setFailedPrefix(readPrefix);
      },
    );
    return () => {
      active = false;
    };
  }, [readPrefix]);

  useEffect(() => {
    if (readPrefix === null || !getFirebaseServices()) return;
    let active = true;
    // A failed refresh leaves the read on screen as it is; the poller tries again later.
    const refresh = async () => {
      await fetchPaper(readPrefix);
      if (active) setFailedPrefix(null);
    };
    if (poll) {
      const entry = paperEntry(readPrefix);
      const poller = createVisiblePoller({
        intervalMs: PAPER_POLL_MS,
        minGapMs: VISIBLE_MIN_GAP_MS,
        // Opening 討論區 after a while away reads at once; right after a read, a minute later.
        immediate: entry.request === null && Date.now() - entry.askedAt >= PAPER_POLL_MS,
        lastRunAt: entry.askedAt,
        run: refresh,
      });
      poller.start();
      return () => {
        active = false;
        poller.stop();
      };
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - paperEntry(readPrefix).askedAt < VISIBLE_MIN_GAP_MS) return;
      refresh().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [poll, readPrefix]);

  const merged = useMemo(
    () => mergePaper(copy, overlay, readPrefix),
    [copy, overlay, readPrefix],
  );
  const markers = useExtraPages(readPrefix, copy, 'markers');
  const questionIds = useMemo(
    () =>
      new Set(
        enabled
          ? [
              ...merged.questionIds,
              ...(markers.pages ?? []).flatMap((page) => page.questionIds),
            ]
          : state.discussionPosts.map((post) => post.questionId),
      ),
    [enabled, merged.questionIds, markers.pages, state.discussionPosts],
  );
  const reading = readPrefix !== null;
  const settled = !reading || settledPrefix === prefix;
  const failed = reading && failedPrefix === prefix;
  return {
    questionIds,
    incompleteFrom: copy?.incompleteFrom ?? null,
    hasMoreMarkers: markers.hasMore,
    loadMoreMarkers: markers.load,
    canRefreshMarkers: !markers.hasMore && Boolean(markers.pages?.length),
    markerError: markers.error,
    posts: merged.posts as ReadonlyMap<string, SharedDiscussionPost[]>,
    ready: !reading || settled || copy !== null,
    settled,
    failed,
    error: failed && copy === null ? failureOf(readPrefix) : '',
  };
}

/** A paper's read, as usePaperDiscussions gives it to the questions of that paper. */
export type PaperDiscussions = Pick<
  ReturnType<typeof usePaperDiscussions>,
  'posts' | 'ready' | 'settled' | 'failed' | 'error' | 'incompleteFrom'
>;

// ---- Reactions: replies and likes of one question's posts ----

interface ReplyPage {
  replies: DiscussionReplyDto[];
  nextCursor: string | null;
}

interface PostReactions extends ReplyPage {
  head: ReplyPage;
  likes: number;
  likesLimited: boolean;
}

function reactionsPath(questionId: string, postId: string) {
  return `/discussions/question/${questionId}/posts/${discussionDocumentSegment(postId)}/reactions`;
}

// ---- What the page read of replies and likes: each post's once per page load ----

/** By post id: this account's own like, for each post whose like was read, and its reports. */
interface ViewerReads {
  liked: ReadonlyMap<string, boolean>;
  reported: ReadonlySet<string>;
}

interface ReactionReads {
  /** By reactions path. */
  posts: ReadonlyMap<string, PostReactions>;
  /** By uid. */
  viewers: ReadonlyMap<string, ViewerReads>;
}

const NO_REACTION_READS: ReactionReads = { posts: new Map(), viewers: new Map() };
const NO_VIEWER: ViewerReads = { liked: new Map(), reported: new Set() };
/**
 * Every view shares these, and they last as long as the page, as this tab's own likes and
 * replies in the overlay do: leaving 歷屆試題 for another page and coming back reads nothing
 * again. Only a page load reads anew.
 */
let reactionReadState: ReactionReads = NO_REACTION_READS;
/** Reaction paths read, and by uid the posts whose own like and report were read. */
const readReactionPaths = new Set<string>();
const checkedViewerPosts = new Map<string, Set<string>>();
const reactionListeners = new Set<() => void>();

function updateReactionReads(change: (current: ReactionReads) => ReactionReads) {
  const next = change(reactionReadState);
  if (next === reactionReadState) return;
  reactionReadState = next;
  reactionListeners.forEach((listener) => listener());
}

function updateViewerReads(uid: string, change: (current: ViewerReads) => ViewerReads) {
  updateReactionReads((current) => {
    const before = current.viewers.get(uid) ?? NO_VIEWER;
    const after = change(before);
    return after === before
      ? current
      : { ...current, viewers: new Map(current.viewers).set(uid, after) };
  });
}

function checkedPostsOf(uid: string) {
  let checked = checkedViewerPosts.get(uid);
  if (!checked) {
    checked = new Set();
    checkedViewerPosts.set(uid, checked);
  }
  return checked;
}

const subscribeReactionReads = (listener: () => void) => {
  reactionListeners.add(listener);
  return () => {
    reactionListeners.delete(listener);
  };
};
const reactionReadsSnapshot = () => reactionReadState;
const noReactionReads = () => NO_REACTION_READS;

function parseReplyPage(postId: string, value: unknown): ReplyPage {
  const row = value as Record<string, unknown> | null;
  if (
    !row ||
    row.postId !== postId ||
    !Array.isArray(row.replies) ||
    !(
      row.nextCursor === null ||
      (typeof row.nextCursor === 'string' &&
        /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/.test(row.nextCursor))
    )
  )
    throw unreadable();
  return {
    replies: sortOldestFirst(
      row.replies.flatMap((item: unknown) => {
        const reply = parseDiscussionReplyDto(item);
        return reply ? [reply] : [];
      }),
    ),
    nextCursor: row.nextCursor,
  };
}

function reactionsOf(
  postId: string,
  fetched: PostReactions | undefined,
  current: Overlay,
  uid: string | null,
  likedByMe: boolean,
) {
  const own = Object.entries(current.replies).filter(
    ([, entry]) => entry.postId === postId,
  );
  const gone = new Set(own.filter(([, entry]) => !entry.reply).map(([id]) => id));
  const replies = (fetched?.replies ?? []).filter((reply) => !gone.has(reply.id));
  for (const [id, entry] of own) {
    if (entry.reply && !replies.some((reply) => reply.id === id))
      replies.push(entry.reply);
  }
  const like = uid === null ? undefined : current.likes[`${postId}/${uid}`];
  const liked = like?.liked ?? likedByMe;
  const likes = fetched?.likes ?? 0;
  // The count this tab last showed after a like on the post, whoever was signed in for it: the
  // page reads no count again, and the public count has that like, signed out too.
  let latest: OverlayLike | undefined;
  for (const entry of Object.values(current.likes)) {
    if (entry.postId !== postId || entry.likes === undefined) continue;
    if (!latest || entry.at >= latest.at) latest = entry;
  }
  const counted = latest?.likes;
  return {
    replies: own.length ? sortOldestFirst(replies) : replies,
    likes: fetched?.likesLimited
      ? likes
      : counted !== undefined
        ? Math.max(Number(liked), counted)
        : Math.max(Number(liked), likes + Number(liked) - Number(likedByMe)),
    likesLimited: fetched?.likesLimited ?? false,
    likedByCurrentUser: liked,
    hasOlderReplies: Boolean(fetched?.nextCursor),
    reactionsReady: Boolean(fetched),
  };
}

// ---- Writes ----

/** Chinese text by the server (limits, owner checks) is shown as it is. */
const CHINESE = /[\u3400-\u9fff]/;

/** What a failed write's toast says. */
function writeFailure(error: unknown): Error {
  if (!(error instanceof CloudApiError)) {
    return error instanceof Error ? error : new Error('請稍後再試。');
  }
  // Asked of a copy: the guard would otherwise narrow error to never below.
  const failure: unknown = error;
  if (isCloudPaused(failure)) {
    return new Error(
      discussionPausedMessage(pausedUntil ?? Date.now() + DEFAULT_PAUSE_MS),
    );
  }
  if (
    error.reason === 'daily-content-limit' &&
    typeof error.retryAt === 'number' &&
    CHINESE.test(error.message)
  ) {
    return new Error(dailyLimitMessage(error.message, error.retryAt));
  }
  if (CHINESE.test(error.message)) return new Error(error.message);
  if (error.reason === 'rate-limited') return new Error('操作太頻繁，請稍候再試。');
  switch (error.code) {
    case 'unauthenticated':
      return new Error('請先使用 Google 登入後再操作。');
    case 'permission-denied':
      return new Error('只能修改自己的投稿。');
    case 'not-found':
      return new Error('找不到這則投稿，可能已被刪除。');
    case 'failed-precondition':
      if (error.reason === 'not-configured') {
        return new Error('雲端討論暫時無法使用，請稍後再試。');
      }
      // Firestore's own failed preconditions (a missing index, an expired transaction) say
      // nothing about the post; only the server's post-deleted says it is gone.
      return new Error(
        error.reason === 'post-deleted' ? '這則投稿已刪除。' : '請稍後再試。',
      );
    case 'invalid-argument':
      return new Error('內容不能空白，且投稿最多 5000 字、回覆最多 2000 字。');
    case 'unavailable':
    case 'deadline-exceeded':
      return new Error('無法連線到伺服器，請檢查網路連線後再試。');
    default:
      return new Error('請稍後再試。');
  }
}

/** The server says the post is gone: deleted, or not there at all. */
const POST_GONE = new Set(['post-deleted', 'no-post']);

/**
 * A signed-in write: success lifts a pause, failure explains itself in Chinese. `gone` runs when
 * the server says the post is gone, so it leaves this tab at once: the overlay would otherwise
 * keep showing this tab's own copy of it for minutes.
 */
async function write<T extends object>(
  path: string,
  options: { method: string; body?: unknown },
  gone?: () => void,
): Promise<Partial<T>> {
  try {
    const answer = await cloudFetch<T | undefined>(path, { ...options, auth: true });
    noteWritten();
    return answer ?? {};
  } catch (error) {
    noteFailure(error);
    if (
      gone &&
      error instanceof CloudApiError &&
      error.reason !== undefined &&
      POST_GONE.has(error.reason)
    ) {
      gone();
    }
    throw writeFailure(error);
  }
}

export function useDiscussionPublisher(questionId: QuestionId) {
  const { state, dispatch } = useAppState();
  const enabled = firebaseConfigurationAvailable();
  const pausedUntilAt = usePausedUntil(enabled);

  const publish = useCallback(
    async (
      type: DiscussionPostType,
      content: string,
      images: DiscussionPost['images'] = [],
    ) => {
      const formatted = normalizeDiscussionContent(content);
      if (!formatted && !images.length) {
        throw new Error('請先輸入要分享的內容或加入圖片。');
      }
      if (formatted.length > 5000) {
        throw new Error(
          '分享內容含格式最多 5,000 字元，請刪減文字或格式後再分享；原筆記仍會保留。',
        );
      }
      if (!enabled) {
        const existingPost =
          type === 'explanation'
            ? state.discussionPosts.find(
                (post) => post.questionId === questionId && post.type === type,
              )
            : undefined;
        if (existingPost) {
          dispatch({
            type: 'edit-discussion-post',
            postId: existingPost.id,
            content: formatted,
            images,
          });
          return { imagesShared: true } satisfies DiscussionPublishResult;
        }
        const now = new Date().toISOString();
        dispatch({
          type: 'add-discussion-post',
          post: {
            id: `post-${questionId}-${now}`,
            questionId,
            type,
            content: formatted,
            images,
            createdAt: now,
            likes: 0,
            replies: [],
            reported: false,
          },
        });
        return { imagesShared: true } satisfies DiscussionPublishResult;
      }
      const firebase = getFirebaseServices();
      if (!firebase) throw new Error('Firebase 尚未完成設定。');
      if (!firebase.auth.currentUser) throw new Error('請先使用 Google 登入後再分享。');
      // Shared posts are text only; a note's images stay on this device.
      if (!formatted) {
        throw new Error(
          '目前方案無法共享圖片。請加入文字後再分享；圖片仍會保存在本機筆記。',
        );
      }
      // The author's one 題目詳解 per question: the server updates it or creates it, in one go.
      const answer =
        type === 'explanation'
          ? await write<{ post: unknown }>('/discussions/share', {
              method: 'POST',
              body: { questionId, content: formatted },
            })
          : await write<{ post: unknown }>('/discussions/posts', {
              method: 'POST',
              body: { questionId, type, content: formatted },
            });
      rememberPost(answer.post);
      return { imagesShared: images.length === 0 } satisfies DiscussionPublishResult;
    },
    [dispatch, enabled, questionId, state.discussionPosts],
  );

  return {
    publish,
    enabled,
    /** A daily budget is spent: 分享到討論版 waits until `pausedUntil`. */
    paused: pausedUntilAt !== null,
    pausedUntil: pausedUntilAt,
  };
}

/**
 * A question's posts. Passing questionOnly reads the active question without a paper overview.
 * Without either option, the posts come from the read of the question's paper, which every view of
 * the paper's questions on the page shares: a read younger than a minute is taken as it is,
 * an older one shows its posts at once while a new one is made (its "none" may be out of
 * date, so that waits for the new one), and the tab coming back reads again.
 * `reactions: false` reads the posts alone, for views that show no replies or likes:
 * otherwise the question's replies and likes are read too, and, signed in, which of them this
 * account liked or reported: once per post per page load, so what changed since shows after a
 * reload. `poll` (討論區 open, the tab visible) reads the posts alone again every minute.
 * `waitForServer` keeps `loading` until a new read (or one under a minute old) has answered,
 * beside an older read's posts too, for a view that reads on demand.
 * `paper` takes the posts from usePaperDiscussions: `loading` lasts until it is ready, and
 * until it has settled only posts end the wait.
 * A failed read is the question's error, unless an earlier read still shows posts of it:
 * those stay, possibly stale, but that read's "none" never stands in for an answer.
 */
export function useSharedDiscussions(
  questionId: QuestionId | null,
  {
    reactions = true,
    waitForServer = false,
    paper,
    questionOnly = false,
    poll = false,
  }: {
    reactions?: boolean;
    waitForServer?: boolean;
    paper?: PaperDiscussions;
    questionOnly?: boolean;
    poll?: boolean;
  } = {},
) {
  const { state, dispatch } = useAppState();
  const cloud = useOptionalCloudSync();
  const user = cloud?.user ?? null;
  const uid = user?.uid ?? null;
  const signIn = cloud?.signIn ?? (async () => {});
  const enabled = firebaseConfigurationAvailable();
  const unavailable = useFirebaseUnavailable(enabled);
  const overlay = useOverlay(enabled);
  const pausedUntilAt = usePausedUntil(enabled);
  const valid =
    enabled && !unavailable && questionId !== null && discussionPaperOf(questionId);
  const ownPrefix = valid && !paper && !questionOnly ? valid.prefix : null;
  const ownPaper = usePaperCopy(ownPrefix);
  const frontier = paper?.incompleteFrom ?? ownPaper?.incompleteFrom ?? null;
  const direct = Boolean(
    valid &&
    questionId !== null &&
    (questionOnly || (frontier !== null && questionId >= frontier)),
  );
  const fromPaper = Boolean(paper && !direct);
  const resource = direct ? questionId : ownPrefix;
  const copy = usePaperCopy(resource);
  const tail = useExtraPages(direct ? questionId : null, direct ? copy : null, 'posts');
  const [loadedQuestionId, setLoadedQuestionId] = useState<string | null>(null);
  const [failedQuestionId, setFailedQuestionId] = useState<string | null>(null);

  useEffect(() => {
    if (resource === null || questionId === null || !getFirebaseServices()) return;
    let active = true;
    const load = () =>
      loadPaper(resource, PAPER_FRESH_MS).then(
        () => {
          if (!active) return;
          setLoadedQuestionId(resource);
          setFailedQuestionId(null);
        },
        () => {
          if (!active) return;
          setLoadedQuestionId(resource);
          setFailedQuestionId(resource);
        },
      );
    void load();
    const poller =
      direct && poll
        ? createVisiblePoller({
            intervalMs: PAPER_POLL_MS,
            minGapMs: VISIBLE_MIN_GAP_MS,
            immediate: false,
            lastRunAt: paperEntry(resource).askedAt,
            run: async () => {
              await fetchPaper(resource);
              if (active) {
                setFailedQuestionId(null);
                setLoadedQuestionId(resource);
              }
            },
          })
        : null;
    poller?.start();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      active = false;
      poller?.stop();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [direct, poll, resource, questionId]);

  // The paper's read keeps each question's list as it is until one of its posts changes.
  const questionPosts = useMemo(() => {
    if (questionId === null) return NO_POSTS;
    if (paper && fromPaper) return paper.posts.get(questionId) ?? NO_POSTS;
    const first = copy
      ? (copy.byQuestion.get(questionId) ?? NO_POSTS)
      : (paper?.posts.get(questionId) ?? NO_POSTS);
    let loaded = first;
    if (tail.pages?.length) {
      const unique = new Map(first.map((post) => [post.id, post]));
      for (const page of tail.pages) {
        for (const post of page.byQuestion.get(questionId) ?? []) {
          if (!unique.has(post.id)) unique.set(post.id, post);
        }
      }
      loaded = sortNewestFirst([...unique.values()]);
    }
    return questionPostsFrom(
      loaded,
      overlayPostsOf(overlay, (id) => id === questionId),
    );
  }, [copy, overlay, paper, fromPaper, questionId, tail.pages]);
  // Replies and likes are read for three previews and one explicitly opened older post.
  const [selected, setSelected] = useState<{ questionId: string; postId: string } | null>(
    null,
  );
  const postIds = questionPosts.slice(0, AUTOMATIC_REACTION_POSTS).map((post) => post.id);
  if (
    selected &&
    selected.questionId === questionId &&
    questionPosts.some((post) => post.id === selected.postId)
  ) {
    postIds.push(selected.postId);
  }
  const postIdsKey = [...new Set(postIds)].sort().join('/');
  // What the page has read of the replies and likes, and of this account's own like and report:
  // each post's once per page load, when it first shows, shared by every view (see
  // reactionReadState). This tab's own likes and reports show at once, another device's after
  // a reload.
  const readState = useSyncExternalStore(
    subscribeReactionReads,
    reactionReadsSnapshot,
    noReactionReads,
  );
  const reactionReads = readState.posts;
  const viewer = (uid !== null && readState.viewers.get(uid)) || NO_VIEWER;
  const viewerChecked = uid === null ? null : checkedPostsOf(uid);
  const [readAttempt, setReadAttempt] = useState(0);
  const readingReactions =
    enabled && !unavailable && reactions && questionId !== null && postIdsKey !== '';
  const openReactions = useCallback(
    (postId: string) => {
      if (!questionId) return;
      setSelected({ questionId, postId });
      setReadAttempt((attempt) => attempt + 1);
    },
    [questionId],
  );

  useEffect(() => {
    if (!readingReactions || !questionId || !getFirebaseServices()) return;
    const ids = postIdsKey.split('/');
    const paths = ids.map((id) => reactionsPath(questionId, id));
    // Each post's replies and likes, and this account's own like and report, are read once per
    // page load, when the post first shows: nothing reads them again until the page loads anew.
    const unread =
      paths.some((path) => !readReactionPaths.has(path)) ||
      (viewerChecked !== null && ids.some((id) => !viewerChecked.has(id)));
    if (!unread) return;
    const run = async (signal: AbortSignal) => {
      const heads = await Promise.allSettled(
        paths.map(async (path, i) => {
          if (readReactionPaths.has(path)) return;
          const value = await cloudFetch<{ likes: number; likesLimited?: boolean }>(
            path,
            { signal },
          );
          const head = parseReplyPage(ids[i], value);
          if (!Number.isSafeInteger(value.likes) || value.likes < 0) throw unreadable();
          if (signal.aborted) return;
          readReactionPaths.add(path);
          updateReactionReads((current) => {
            const existing = current.posts.get(path);
            // A moving boundary invalidates older pages. Unchanged boundaries retain them.
            const preserve = existing && existing.head.nextCursor === head.nextCursor;
            const older = preserve
              ? existing.replies.filter(
                  (reply) =>
                    !existing.head.replies.some((previous) => previous.id === reply.id),
                )
              : [];
            return {
              ...current,
              posts: new Map(current.posts).set(path, {
                head,
                replies: [...older, ...head.replies],
                nextCursor: preserve ? existing.nextCursor : head.nextCursor,
                likes: value.likes,
                likesLimited: value.likesLimited === true,
              }),
            };
          });
        }),
      );
      const failed = heads.find((result) => result.status === 'rejected');
      if (signal.aborted) return;
      if (!viewerChecked || uid === null) {
        if (failed) throw failed.reason;
        return;
      }
      const missing = ids.filter((id) => !viewerChecked.has(id));
      if (!missing.length) {
        if (failed) throw failed.reason;
        return;
      }
      const answer = await cloudFetch<{
        reportedPostIds: string[];
        likedPostIds: string[];
      }>('/discussions/my-reports', {
        method: 'POST',
        auth: true,
        body: { postIds: missing, includeLikes: true },
        signal,
      });
      if (signal.aborted) return;
      if (!Array.isArray(answer?.reportedPostIds) || !Array.isArray(answer.likedPostIds))
        throw unreadable();
      missing.forEach((id) => viewerChecked.add(id));
      updateViewerReads(uid, (current) => {
        const liked = new Map(current.liked);
        for (const id of missing) liked.set(id, answer.likedPostIds.includes(id));
        return {
          liked,
          reported: new Set([...current.reported, ...answer.reportedPostIds]),
        };
      });
      if (failed) throw failed.reason;
    };
    const controller = new AbortController();
    run(controller.signal).catch(noteFailure);
    return () => controller.abort();
  }, [postIdsKey, questionId, readingReactions, uid, viewerChecked, readAttempt]);

  const pendingPages = useRef(new Set<string>());
  const loadMoreReplies = useCallback(
    async (postId: string) => {
      if (!questionId) return;
      const path = reactionsPath(questionId, postId);
      const cursor = reactionReads.get(path)?.nextCursor;
      if (!cursor || pendingPages.current.has(path)) return;
      pendingPages.current.add(path);
      try {
        const answer = await cloudFetch<unknown>(`${path}/${cursor}`);
        const page = parseReplyPage(postId, answer);
        updateReactionReads((current) => {
          const existing = current.posts.get(path);
          if (!existing || existing.nextCursor !== cursor) return current;
          const ids = new Set(existing.replies.map((reply) => reply.id));
          return {
            ...current,
            posts: new Map(current.posts).set(path, {
              ...existing,
              nextCursor: page.nextCursor,
              replies: [
                ...page.replies.filter((reply) => !ids.has(reply.id)),
                ...existing.replies,
              ],
            }),
          };
        });
      } catch (error) {
        noteFailure(error);
        throw new Error(readFailureOf(error));
      } finally {
        pendingPages.current.delete(path);
      }
    },
    [questionId, reactionReads],
  );
  const posts = useMemo<SharedDiscussionPost[]>(() => {
    if (!enabled) {
      return state.discussionPosts
        .filter((post) => post.questionId === questionId)
        .map((post) => ({ ...post, ownedByCurrentUser: true }));
    }
    return questionPosts
      .filter((post) => post.questionId === questionId)
      .map((post) => ({
        ...post,
        // Only the reaction reads keep these current, so without them a post has none.
        ...(reactions
          ? {
              ...reactionsOf(
                post.id,
                reactionReads.get(reactionsPath(post.questionId, post.id)),
                overlay,
                uid,
                viewer.liked.get(post.id) === true,
              ),
              reported: viewer.reported.has(post.id),
              viewerReady: uid === null || viewer.liked.has(post.id),
            }
          : { replies: [], likes: 0, likedByCurrentUser: false, reported: false }),
        ownedByCurrentUser: Boolean(uid && post.authorId === uid),
      }));
  }, [
    enabled,
    questionId,
    questionPosts,
    overlay,
    reactions,
    viewer,
    reactionReads,
    state.discussionPosts,
    uid,
  ]);

  const requireUser = useCallback(() => {
    if (!user) throw new Error('請先使用 Google 登入後再操作。');
    return user;
  }, [user]);

  /** A post the server says is gone leaves this tab at once, this tab's own copy included. */
  const goneFrom = useCallback(
    (postId: string) => () => {
      if (questionId) rememberDeletedPost(postId, questionId);
    },
    [questionId],
  );

  const addPost = useCallback(
    async (type: DiscussionPostType, content: string) => {
      const formatted = normalizeDiscussionContent(content);
      if (!formatted || !questionId) return;
      if (!enabled) {
        const now = new Date().toISOString();
        dispatch({
          type: 'add-discussion-post',
          post: {
            id: `post-${now}`,
            questionId,
            type,
            content: formatted,
            images: [],
            createdAt: now,
            likes: 0,
            replies: [],
            reported: false,
          },
        });
        return;
      }
      requireUser();
      if (!getFirebaseServices()) return;
      const answer = await write<{ post: unknown }>('/discussions/posts', {
        method: 'POST',
        body: { questionId, type, content: formatted },
      });
      rememberPost(answer.post);
    },
    [dispatch, enabled, questionId, requireUser],
  );

  const addReply = useCallback(
    async (postId: string, content: string) => {
      const formatted = normalizeDiscussionContent(content);
      if (!formatted) return;
      if (!enabled) {
        dispatch({
          type: 'add-discussion-reply',
          postId,
          reply: {
            id: `reply-${postId}-${new Date().toISOString()}`,
            content: formatted,
            createdAt: new Date().toISOString(),
          },
        });
        return;
      }
      requireUser();
      if (!getFirebaseServices()) return;
      const answer = await write<{ reply: unknown }>(
        `/discussions/posts/${discussionDocumentSegment(postId)}/replies`,
        { method: 'POST', body: { content: formatted } },
        goneFrom(postId),
      );
      const reply = parseDiscussionReplyDto(answer.reply);
      if (reply) rememberReply(postId, reply.id, reply);
    },
    [dispatch, enabled, goneFrom, requireUser],
  );

  const toggleLike = useCallback(
    async (postId: string, liked: boolean) => {
      if (!enabled) {
        dispatch({ type: 'like-discussion-post', postId });
        return;
      }
      const activeUser = requireUser();
      if (!getFirebaseServices()) return;
      const previous = overlay.likes[`${postId}/${activeUser.uid}`];
      // The count as shown, give or take this like: the page reads no count again, and the one
      // it read is from before the like. A heart showing an older state (changed on another
      // device since the page loaded) counts the same way, since that read is older still.
      const shown = posts.find((candidate) => candidate.id === postId);
      const countFor = (next: boolean) =>
        shown && !shown.likesLimited
          ? Math.max(Number(next), shown.likes + Number(next) - Number(liked))
          : undefined;
      // Shown at once and kept until the page loads again; put back if the server refuses. Until
      // the server answers it stays off the stored copy: a reload meanwhile shows the server's.
      rememberLike(postId, activeUser.uid, !liked, countFor(!liked), true);
      try {
        const answer = await write<{ liked: unknown }>(
          `/discussions/posts/${discussionDocumentSegment(postId)}/like`,
          { method: liked ? 'DELETE' : 'PUT' },
          goneFrom(postId),
        );
        const now = typeof answer.liked === 'boolean' ? answer.liked : !liked;
        rememberLike(postId, activeUser.uid, now, countFor(now));
      } catch (error) {
        rememberLike(
          postId,
          activeUser.uid,
          previous ? previous.liked : null,
          previous?.likes,
          previous?.pending === true,
        );
        throw error;
      }
    },
    [dispatch, enabled, goneFrom, overlay, posts, requireUser],
  );

  const reportPost = useCallback(
    async (postId: string) => {
      if (!enabled) {
        dispatch({ type: 'report-discussion-post', postId });
        return;
      }
      const account = requireUser();
      if (!getFirebaseServices()) return;
      await write(
        `/discussions/posts/${discussionDocumentSegment(postId)}/report`,
        { method: 'PUT' },
        goneFrom(postId),
      );
      updateViewerReads(account.uid, (current) => ({
        ...current,
        reported: new Set([...current.reported, postId]),
      }));
    },
    [dispatch, enabled, goneFrom, requireUser],
  );

  const editPost = useCallback(
    async (postId: string, content: string) => {
      const formatted = normalizeDiscussionContent(content);
      if (!formatted) throw new Error('投稿內容不可為空白。');
      if (!enabled) {
        dispatch({ type: 'edit-discussion-post', postId, content: formatted });
        return;
      }
      requireUser();
      if (!getFirebaseServices()) return;
      const post = posts.find((candidate) => candidate.id === postId);
      if (!post) throw new Error('找不到要編輯的投稿，請重新整理後再試。');
      const answer = await write<{ post: unknown }>(
        `/discussions/posts/${discussionDocumentSegment(postId)}`,
        { method: 'PATCH', body: { content: formatted } },
        () => rememberDeletedPost(postId, post.questionId),
      );
      rememberPost(answer.post);
    },
    [dispatch, enabled, posts, requireUser],
  );

  const deletePost = useCallback(
    async (postId: string) => {
      if (!enabled) {
        dispatch({ type: 'delete-discussion-post', postId });
        return;
      }
      requireUser();
      if (!getFirebaseServices()) return;
      await write(`/discussions/posts/${discussionDocumentSegment(postId)}`, {
        method: 'DELETE',
      });
      const postQuestionId =
        posts.find((candidate) => candidate.id === postId)?.questionId ?? questionId;
      if (postQuestionId) rememberDeletedPost(postId, postQuestionId);
    },
    [dispatch, enabled, posts, questionId, requireUser],
  );

  const deleteReply = useCallback(
    async (postId: string, replyId: string) => {
      if (!enabled) {
        dispatch({ type: 'delete-discussion-reply', postId, replyId });
        return;
      }
      requireUser();
      if (!getFirebaseServices()) return;
      await write(
        `/discussions/posts/${discussionDocumentSegment(postId)}/replies/${discussionDocumentSegment(replyId)}`,
        {
          method: 'DELETE',
        },
      );
      rememberReply(postId, replyId, null);
    },
    [dispatch, enabled, requireUser],
  );

  // An earlier read's posts end the wait at once; its "none" may be stale, so that waits.
  const loaded =
    paper && fromPaper
      ? paper.ready && (paper.settled || questionPosts.length > 0)
      : loadedQuestionId === resource ||
        (!waitForServer && copy !== null && questionPosts.length > 0);
  // Nothing to read (no question, a crawler, a question outside the catalog): no wait.
  const reading =
    enabled && !unavailable && questionId !== null && (fromPaper || resource !== null);
  // A failed read goes unsaid only beside an earlier read's posts of this question.
  const error =
    paper && fromPaper
      ? paper.error ||
        (paper.failed && questionPosts.length === 0
          ? failureOf(
              questionId === null
                ? null
                : (discussionPaperOf(questionId)?.prefix ?? null),
            )
          : '')
      : reading &&
          failedQuestionId === resource &&
          (copy === null || questionPosts.length === 0)
        ? failureOf(resource)
        : '';

  return {
    posts,
    enabled,
    loading: reading && !loaded,
    error: tail.error || error,
    hasMorePosts: tail.hasMore,
    loadingMorePosts: tail.loading,
    loadMorePosts: tail.load,
    morePostsLabel: tail.legacy ? '查詢較早版本的投稿' : '載入更多投稿',
    /** A daily budget is spent: posting, replying, liking and reporting wait until `pausedUntil`. */
    paused: pausedUntilAt !== null,
    pausedUntil: pausedUntilAt,
    user,
    signIn,
    addPost,
    addReply,
    toggleLike,
    openReactions,
    loadMoreReplies,
    reportPost,
    editPost,
    deletePost,
    deleteReply,
  };
}

/** Tests only: forget every read, this tab's own writes and the pause, as a new page would. */
export function forgetSharedDiscussions() {
  papers.clear();
  reactionReadState = NO_REACTION_READS;
  readReactionPaths.clear();
  checkedViewerPosts.clear();
  overlayState = null;
  if (overlayTimer !== null) clearTimeout(overlayTimer);
  overlayTimer = null;
  setPausedUntil(null);
  try {
    sessionStorage.removeItem(OVERLAY_STORAGE_KEY);
  } catch {
    // Nothing kept.
  }
}
