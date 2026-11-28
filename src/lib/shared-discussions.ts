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
import { createVisiblePoller, defaultPollBackoff } from '@/lib/cloud-poll';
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

/** 討論區 open and the page visible: posts and reactions read again this often. */
const PAPER_POLL_MS = 60_000;
const REACTIONS_POLL_MS = 60_000;
/** A tab coming back reads again only when its last read is at least this old. */
const VISIBLE_MIN_GAP_MS = 30_000;
/** A view that opens within this long of a paper's read takes that read as current. */
const PAPER_FRESH_MS = 60_000;
/**
 * How long this tab shows its own writes over what it reads. A read may still be older than a
 * write for a while after one that showed it: the CDN keeps a copy 60 s and may serve it 300 s
 * past that while it fetches anew, and another server instance may hand it a copy from before
 * the write for 15 s (its copySeconds). Eight minutes covers all of it and the next poll.
 */
const OVERLAY_TTL_MS = 8 * 60_000;
const OVERLAY_STORAGE_KEY = 'shaneweb:discussion-overlay';
/** A spent budget without a reset time, or Firestore's own quota, is tried again after this. */
const DEFAULT_PAUSE_MS = 5 * 60_000;
const MY_REPORTS_BATCH = 50;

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

/** Entries newer than the TTL; the same object when none expired. */
function pruneOverlay(current: Overlay, now: number): Overlay {
  const live = <T extends { at: number }>(entries: Readonly<Record<string, T>>) => {
    const kept = Object.entries(entries).filter(
      ([, entry]) => entry.at + OVERLAY_TTL_MS > now,
    );
    return kept.length === Object.keys(entries).length
      ? entries
      : Object.fromEntries(kept);
  };
  const posts = live(current.posts);
  const replies = live(current.replies);
  const likes = live(current.likes);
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
        : pruneOverlay(storedOverlay(), Date.now());
    scheduleOverlayPrune();
  }
  return overlayState;
}

function scheduleOverlayPrune() {
  if (overlayTimer !== null) clearTimeout(overlayTimer);
  overlayTimer = null;
  const current = overlayState ?? EMPTY_OVERLAY;
  const times = [current.posts, current.replies, current.likes].flatMap((entries) =>
    Object.values(entries).map((entry) => entry.at),
  );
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
    const empty =
      !Object.keys(next.posts).length &&
      !Object.keys(next.replies).length &&
      !Object.keys(next.likes).length;
    if (empty) sessionStorage.removeItem(OVERLAY_STORAGE_KEY);
    else sessionStorage.setItem(OVERLAY_STORAGE_KEY, JSON.stringify(next));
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

function rememberLike(postId: string, uid: string, liked: boolean | null) {
  updateOverlay((current) => {
    const likes = { ...current.likes };
    if (liked === null) delete likes[`${postId}/${uid}`];
    else likes[`${postId}/${uid}`] = { postId, uid, liked, at: Date.now() };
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
}

interface PaperEntry {
  /** The last good read: complete for the paper, possibly stale. */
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

/** The words for the last failed read of the paper. */
const failureOf = (prefix: string | null) =>
  (prefix !== null && papers.get(prefix)?.failure) || READ_FAILURE;

function paperEntry(prefix: string) {
  let entry = papers.get(prefix);
  if (!entry) {
    entry = {
      read: null,
      fetchedAt: -Infinity,
      askedAt: -Infinity,
      request: null,
      failure: '',
      listeners: new Set(),
    };
    papers.set(prefix, entry);
  }
  return entry;
}

function unreadable() {
  return new CloudApiError({
    code: 'unavailable',
    message: 'The discussion answer could not be read',
    status: 200,
  });
}

function readPaper(answer: unknown, previous: PaperRead | null): PaperRead {
  const { questionIds, posts } =
    answer && typeof answer === 'object'
      ? (answer as { questionIds?: unknown; posts?: unknown })
      : {};
  if (!Array.isArray(questionIds) || !Array.isArray(posts)) throw unreadable();
  const ids = [
    ...new Set(questionIds.filter((id): id is string => typeof id === 'string')),
  ];
  const parsed = sortNewestFirst(
    posts.flatMap((post: unknown) => {
      const read = parseDiscussionPostDto(post);
      return read ? [read] : [];
    }),
  );
  const key = JSON.stringify([ids, parsed]);
  if (previous?.key === key) return previous;
  const byQuestion = new Map<string, SharedDiscussionPost[]>();
  for (const post of parsed) {
    const list = byQuestion.get(post.questionId);
    if (list) list.push(post);
    else byQuestion.set(post.questionId, [post]);
  }
  return { questionIds: ids, byQuestion, key };
}

/** Reads the paper; a read already on its way is shared. Fails as cloudFetch does. */
function fetchPaper(prefix: string): Promise<PaperRead> {
  const entry = paperEntry(prefix);
  if (entry.request) return entry.request;
  const paper = discussionPaperOfPrefix(prefix);
  if (!paper) {
    return Promise.reject(
      new CloudApiError({ code: 'not-found', message: 'Not a catalog paper' }),
    );
  }
  entry.askedAt = Date.now();
  const request = cloudFetch<unknown>(`/discussions/paper/${paper.subject}/${paper.year}`)
    .then(
      (answer) => {
        const read = readPaper(answer, entry.read);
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
 * One paper's shared posts. `prefix` is the paper's id prefix: the API reads the posts of the
 * paper's questions alone, so opening a paper costs its posts and not everyone's.
 * `questionIds` says which questions have shared content, for its tiles; `posts` holds each
 * question's posts, so the question on screen needs no read of its own (useSharedDiscussions'
 * `paper`). Every paper shown is read anew, back from its overview too, and again when the tab
 * comes back; while `poll` is on (討論區 open) every minute the tab is visible.
 * `ready` once there is something to show: this page's earlier read of the paper, a new read,
 * or a failure. `settled` once the new read has answered or failed: before that, the earlier
 * read may be stale, so it shows its posts but cannot say a question has none. `failed` once
 * the new read has failed: the earlier read stays on screen, possibly stale, and still cannot
 * say a question has none (useSharedDiscussions then says the failure for such a question).
 * `error` if it failed with no read to show at all.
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
  const questionIds = useMemo(
    () =>
      new Set(
        enabled
          ? merged.questionIds
          : state.discussionPosts.map((post) => post.questionId),
      ),
    [enabled, merged.questionIds, state.discussionPosts],
  );
  const reading = readPrefix !== null;
  const settled = !reading || settledPrefix === prefix;
  const failed = reading && failedPrefix === prefix;
  return {
    questionIds,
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
  'posts' | 'ready' | 'settled' | 'failed' | 'error'
>;

// ---- Reactions: replies and likes of one question's posts ----

interface ReactionsRead {
  questionId: string;
  byPost: Readonly<Record<string, { replies: DiscussionReplyDto[]; likedBy: string[] }>>;
  key: string;
}

function readReactions(questionId: string, answer: unknown): ReactionsRead {
  const reactions =
    answer && typeof answer === 'object'
      ? (answer as { reactions?: unknown }).reactions
      : undefined;
  if (!reactions || typeof reactions !== 'object' || Array.isArray(reactions)) {
    throw unreadable();
  }
  const byPost: Record<string, { replies: DiscussionReplyDto[]; likedBy: string[] }> = {};
  for (const [postId, value] of Object.entries(reactions as Record<string, unknown>)) {
    const { replies, likedBy } =
      value && typeof value === 'object'
        ? (value as { replies?: unknown; likedBy?: unknown })
        : {};
    byPost[postId] = {
      replies: sortOldestFirst(
        (Array.isArray(replies) ? replies : []).flatMap((reply: unknown) => {
          const read = parseDiscussionReplyDto(reply);
          return read ? [read] : [];
        }),
      ),
      likedBy: Array.isArray(likedBy)
        ? likedBy.filter((uid): uid is string => typeof uid === 'string')
        : [],
    };
  }
  return { questionId, byPost, key: JSON.stringify(byPost) };
}

function reactionsOf(
  postId: string,
  read: ReactionsRead['byPost'] | null,
  current: Overlay,
  uid: string | null,
) {
  const fetched = read?.[postId];
  const own = Object.entries(current.replies).filter(
    ([, entry]) => entry.postId === postId,
  );
  const gone = new Set(own.filter(([, entry]) => !entry.reply).map(([id]) => id));
  const replies = (fetched?.replies ?? []).filter((reply) => !gone.has(reply.id));
  for (const [id, entry] of own) {
    if (entry.reply && !replies.some((reply) => reply.id === id))
      replies.push(entry.reply);
  }
  const likedBy = new Set(fetched?.likedBy ?? []);
  const like = uid === null ? undefined : current.likes[`${postId}/${uid}`];
  if (like && uid !== null) {
    if (like.liked) likedBy.add(uid);
    else likedBy.delete(uid);
  }
  return {
    replies: own.length ? sortOldestFirst(replies) : replies,
    likes: likedBy.size,
    likedByCurrentUser: uid !== null && likedBy.has(uid),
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
 * A question's posts; null (an overview page, no question on screen) reads nothing.
 * Without `paper`, the posts come from the read of the question's paper, which every view of
 * the paper's questions on the page shares: a read younger than a minute is taken as it is,
 * an older one shows its posts at once while a new one is made (its "none" may be out of
 * date, so that waits for the new one), and the tab coming back reads again.
 * `reactions: false` reads the posts alone, for views that show no replies or likes:
 * otherwise the question's replies and likes are read too, and, signed in, which posts this
 * account reported, again every minute while `poll` is on (討論區 open, the tab visible).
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
    poll = false,
  }: {
    reactions?: boolean;
    waitForServer?: boolean;
    paper?: PaperDiscussions;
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
  const fromPaper = paper !== undefined;
  const ownPaper =
    !fromPaper && questionId !== null ? discussionPaperOf(questionId) : null;
  // A question outside the catalog has no paper to read, so it waits for nothing.
  const ownPrefix = enabled && !unavailable && ownPaper ? ownPaper.prefix : null;
  const copy = usePaperCopy(ownPrefix);
  const [loadedQuestionId, setLoadedQuestionId] = useState<string | null>(null);
  const [failedQuestionId, setFailedQuestionId] = useState<string | null>(null);

  useEffect(() => {
    if (ownPrefix === null || questionId === null || !getFirebaseServices()) return;
    let active = true;
    const load = () =>
      loadPaper(ownPrefix, PAPER_FRESH_MS).then(
        () => {
          if (!active) return;
          setLoadedQuestionId(questionId);
          setFailedQuestionId(null);
        },
        () => {
          if (!active) return;
          setLoadedQuestionId(questionId);
          setFailedQuestionId(questionId);
        },
      );
    void load();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [ownPrefix, questionId]);

  // The paper's read keeps each question's list as it is until one of its posts changes.
  const questionPosts = useMemo(() => {
    if (questionId === null) return NO_POSTS;
    if (paper) return paper.posts.get(questionId) ?? NO_POSTS;
    return questionPostsFrom(
      copy?.byQuestion.get(questionId) ?? NO_POSTS,
      overlayPostsOf(overlay, (id) => id === questionId),
    );
  }, [copy, overlay, paper, questionId]);
  // Sorted, so posts that only change order are the same set; '/' never appears in a
  // document id, so the key splits back into the ids.
  const postIdsKey = questionPosts
    .map((post) => post.id)
    .sort()
    .join('/');

  const [reactionsRead, setReactionsRead] = useState<ReactionsRead | null>(null);
  const [reportedPostIds, setReportedPostIds] = useState<string[]>([]);
  // Reports are the account's own: another account starts from none.
  const [reportsFor, setReportsFor] = useState(uid);
  if (reportsFor !== uid) {
    setReportsFor(uid);
    setReportedPostIds([]);
  }
  /** The post set the reactions were last read for, and when. */
  const reactionsAsked = useRef<{ key: string; at: number } | null>(null);
  /** Posts whose report this account has been asked about: a report is never withdrawn. */
  const reportsChecked = useRef<{ uid: string | null; ids: Set<string> }>({
    uid: null,
    ids: new Set(),
  });
  const readingReactions =
    enabled && !unavailable && reactions && questionId !== null && postIdsKey !== '';

  useEffect(() => {
    if (!readingReactions || questionId === null || !getFirebaseServices()) return;
    let active = true;
    const readReports = async (signal?: AbortSignal) => {
      if (uid === null) return;
      if (reportsChecked.current.uid !== uid) {
        reportsChecked.current = { uid, ids: new Set() };
      }
      const checked = reportsChecked.current.ids;
      const unchecked = postIdsKey.split('/').filter((id) => !checked.has(id));
      for (let start = 0; start < unchecked.length; start += MY_REPORTS_BATCH) {
        const postIds = unchecked.slice(start, start + MY_REPORTS_BATCH);
        const answer = await cloudFetch<{ reportedPostIds?: unknown } | undefined>(
          '/discussions/my-reports',
          { method: 'POST', auth: true, body: { postIds }, signal },
        );
        postIds.forEach((id) => checked.add(id));
        const reported = Array.isArray(answer?.reportedPostIds)
          ? answer.reportedPostIds.filter((id): id is string => typeof id === 'string')
          : [];
        if (active && reported.length) {
          setReportedPostIds((current) => {
            const next = [...new Set([...current, ...reported])];
            return next.length === current.length ? current : next;
          });
        }
      }
    };
    const run = async (signal?: AbortSignal) => {
      const at = Date.now();
      const answer = await cloudFetch<unknown>(
        `/discussions/question/${questionId}/reactions`,
        { signal },
      );
      const read = readReactions(questionId, answer);
      // Only a read that arrived counts: after a failure, opening 討論區 reads at once.
      reactionsAsked.current = { key: postIdsKey, at };
      if (active) {
        setReactionsRead((current) =>
          current?.questionId === read.questionId && current.key === read.key
            ? current
            : read,
        );
      }
      // A failure here only leaves 檢舉 enabled; the reactions themselves arrived.
      await readReports(signal).catch(noteFailure);
    };
    const asked = reactionsAsked.current;
    // A new set of posts, or an account signed in since: its reports are not known yet.
    const newSet =
      asked?.key !== postIdsKey ||
      (uid !== null &&
        (reportsChecked.current.uid !== uid ||
          postIdsKey.split('/').some((id) => !reportsChecked.current.ids.has(id))));
    if (poll) {
      const poller = createVisiblePoller({
        intervalMs: REACTIONS_POLL_MS,
        minGapMs: VISIBLE_MIN_GAP_MS,
        // Flipping tabs within a minute reads nothing new; a changed set of posts reads at once.
        immediate: newSet || Date.now() - (asked?.at ?? -Infinity) >= REACTIONS_POLL_MS,
        lastRunAt: asked?.at,
        run,
        onError(error, failures) {
          noteFailure(error);
          return defaultPollBackoff(error, failures);
        },
      });
      poller.start();
      return () => {
        active = false;
        poller.stop();
      };
    }
    // 討論區 closed: what was read stays, and only a new set of posts is read, once.
    if (newSet) run().catch(noteFailure);
    return () => {
      active = false;
    };
  }, [poll, postIdsKey, questionId, readingReactions, uid]);

  const shownReactions =
    reactionsRead?.questionId === questionId ? reactionsRead.byPost : null;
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
              ...reactionsOf(post.id, shownReactions, overlay, uid),
              reported: reportedPostIds.includes(post.id),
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
    reportedPostIds,
    shownReactions,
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
        `/discussions/posts/${postId}/replies`,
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
      // Shown at once, as the old listener's own writes were; put back if the server refuses.
      rememberLike(postId, activeUser.uid, !liked);
      try {
        const answer = await write<{ liked: unknown }>(
          `/discussions/posts/${postId}/like`,
          { method: liked ? 'DELETE' : 'PUT' },
          goneFrom(postId),
        );
        rememberLike(
          postId,
          activeUser.uid,
          typeof answer.liked === 'boolean' ? answer.liked : !liked,
        );
      } catch (error) {
        rememberLike(postId, activeUser.uid, previous ? previous.liked : null);
        throw error;
      }
    },
    [dispatch, enabled, goneFrom, overlay, requireUser],
  );

  const reportPost = useCallback(
    async (postId: string) => {
      if (!enabled) {
        dispatch({ type: 'report-discussion-post', postId });
        return;
      }
      requireUser();
      if (!getFirebaseServices()) return;
      await write(
        `/discussions/posts/${postId}/report`,
        { method: 'PUT' },
        goneFrom(postId),
      );
      setReportedPostIds((current) => [...new Set([...current, postId])]);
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
        `/discussions/posts/${postId}`,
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
      await write(`/discussions/posts/${postId}`, { method: 'DELETE' });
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
      await write(`/discussions/posts/${postId}/replies/${replyId}`, {
        method: 'DELETE',
      });
      rememberReply(postId, replyId, null);
    },
    [dispatch, enabled, requireUser],
  );

  // An earlier read's posts end the wait at once; its "none" may be stale, so that waits.
  const loaded = paper
    ? paper.ready && (paper.settled || questionPosts.length > 0)
    : loadedQuestionId === questionId ||
      (!waitForServer && copy !== null && questionPosts.length > 0);
  // Nothing to read (no question, a crawler, a question outside the catalog): no wait.
  const reading =
    enabled && !unavailable && questionId !== null && (fromPaper || ownPrefix !== null);
  // A failed read goes unsaid only beside an earlier read's posts of this question.
  const error = paper
    ? paper.error ||
      (paper.failed && questionPosts.length === 0
        ? failureOf(
            questionId === null ? null : (discussionPaperOf(questionId)?.prefix ?? null),
          )
        : '')
    : reading &&
        failedQuestionId === questionId &&
        (copy === null || questionPosts.length === 0)
      ? failureOf(ownPrefix)
      : '';

  return {
    posts,
    enabled,
    loading: reading && !loaded,
    error,
    /** A daily budget is spent: posting, replying, liking and reporting wait until `pausedUntil`. */
    paused: pausedUntilAt !== null,
    pausedUntil: pausedUntilAt,
    user,
    signIn,
    addPost,
    addReply,
    toggleLike,
    reportPost,
    editPost,
    deletePost,
    deleteReply,
  };
}

/** Tests only: forget every read, this tab's own writes and the pause, as a new page would. */
export function forgetSharedDiscussions() {
  papers.clear();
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
