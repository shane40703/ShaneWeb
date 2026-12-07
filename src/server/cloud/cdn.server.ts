import type { IncomingMessage, ServerResponse } from 'node:http';
// Next's record of the URL as received; its absence only leaves the req.url check.
import { getRequestMeta } from 'next/dist/server/request-meta';
import { CloudError, describeErrorForLog } from './errors.server';

type HeaderTarget = Pick<ServerResponse, 'setHeader' | 'removeHeader'>;

export interface PublicCacheOptions {
  /** Lowercase letters, digits and dashes; invalidateTags() purges every response carrying one. */
  tags: readonly string[];
  cdnMaxAge: number;
  staleWhileRevalidate: number;
}

const TAG = /^[a-z0-9-]{1,256}$/;
const MAX_TAGS = 128;

function seconds(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`${name} must be whole seconds`);
  return value;
}

function checkTags(tags: readonly string[]) {
  if (!tags.length || tags.length > MAX_TAGS)
    throw new Error(`A response needs 1 to ${MAX_TAGS} cache tags`);
  for (const tag of tags)
    if (!TAG.test(tag)) throw new Error(`Invalid cache tag: ${tag}`);
}

/**
 * Lets Vercel's CDN keep one copy for everyone while browsers always come back to it. A purge
 * (invalidateTags) marks the copies stale: the next request may still get the old copy while
 * the CDN fetches a new one, so a change reaches readers within about two of their polls.
 */
export function setPublicCache(
  response: HeaderTarget,
  { tags, cdnMaxAge, staleWhileRevalidate }: PublicCacheOptions,
) {
  checkTags(tags);
  response.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  response.setHeader(
    'Vercel-CDN-Cache-Control',
    `max-age=${seconds(cdnMaxAge, 'cdnMaxAge')}, stale-while-revalidate=${seconds(staleWhileRevalidate, 'staleWhileRevalidate')}`,
  );
  response.setHeader('Vercel-Cache-Tag', tags.join(','));
}

/** The default for every cloud route: personal answers and errors are never cached anywhere. */
export function setNoStore(response: HeaderTarget) {
  response.removeHeader('Vercel-CDN-Cache-Control');
  response.removeHeader('Vercel-Cache-Tag');
  response.setHeader('Cache-Control', 'private, no-store');
}

/** Unreserved characters only, so a cached address has exactly one spelling. */
const PLAIN_SEGMENT = /^[A-Za-z0-9._~-]+$/;
/** The catch-all page itself, as the platform may address it when it routes a request. */
const CATCH_ALL_PAGE = /^\/api\/cloud\/(?:\[|%5[Bb])\.\.\.path(?:\]|%5[Dd])$/;
/** How Vercel's routing hands the catch-all its matched path; `/` may arrive encoded. */
const PLATFORM_QUERY = /^nxtPpath=([^&=#]*)$/;

/** A request URL as sent, nothing decoded: initURL is absolute, req.url starts at the path. */
function splitAddress(url: string) {
  const target = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '');
  const query = target.indexOf('?');
  return query === -1
    ? { pathname: target, search: null }
    : { pathname: target.slice(0, query), search: target.slice(query + 1) };
}

/** Why `url` is not the one spelling of `path`, or null when it is. */
function bypassReason(url: string, path: string | null) {
  const { pathname, search } = splitAddress(url);
  if (path === null) {
    // A route outside the router: no routing query to expect, and no path to compare.
    if (pathname.includes('%')) return 'non-canonical-path';
    return search === null ? null : 'query-string';
  }
  const pageAddressed = CATCH_ALL_PAGE.test(pathname);
  if (pageAddressed ? search === null : pathname !== `/api/cloud/${path}`)
    return 'non-canonical-path';
  if (search === null) return null;
  const platformPath = PLATFORM_QUERY.exec(search)?.[1].replace(/%2F/gi, '/');
  return platformPath === path ? null : 'query-string';
}

/**
 * Cached GETs answer one spelling of their address only, before touching Firestore: each
 * distinct URL is its own CDN entry, so `?x=1`, `?x=2`… or `/%61nnouncements` would otherwise
 * reach Firestore on every request. Next rewrites req.url before the handler runs (it drops
 * nxtP…, nxtI… and nextInternalLocale keys and a bare `?`), so the URL as the server received
 * it, which Next keeps as initURL, is checked as well. `path` is the decoded path the
 * /api/cloud router matched; without it only encoded characters and query strings are refused.
 */
export function rejectCacheBypass(
  request: Pick<IncomingMessage, 'url'>,
  path: readonly string[] | null,
) {
  let reason: string | null =
    path && !path.every((part) => PLAIN_SEGMENT.test(part)) ? 'non-canonical-path' : null;
  for (const url of [
    getRequestMeta(request as IncomingMessage, 'initURL'),
    request.url,
  ]) {
    if (!reason && url !== undefined) reason = bypassReason(url, path?.join('/') ?? null);
  }
  if (reason) {
    throw new CloudError(
      'invalid-argument',
      'This address takes no query string or encoded characters',
      { reason },
    );
  }
}

/** All public answers one instance keeps, as JSON; the oldest go first past it. */
const PUBLIC_ANSWERS_BYTES = 16 * 1024 * 1024;
/** An answer bigger than this is not kept (answers stay under 3.5 MB anyway). */
const PUBLIC_ANSWER_BYTES = 4 * 1024 * 1024;

export interface KeptAnswer {
  /** The answer as sent, JSON. */
  body: string;
  tags: readonly string[];
  /** When the CDN's copy of it expires too (epoch ms). */
  expiresAt: number;
}

/**
 * Public answers this instance computed, by address, for as long as their route keeps them (its
 * CDN max-age, or less: CloudRouteCache.copySeconds). Each distinct CDN entry would otherwise be
 * a Firestore read of its own: every region keeps its own copies, and the CDN keys on request
 * headers (Accept, Accept-Encoding) and does not cache a request that carries Authorization.
 * With this, a public address costs one read set per instance per copy life, however its
 * requests reach the function.
 */
export class PublicAnswerCache {
  private readonly answers = new Map<string, KeptAnswer & { bytes: number }>();
  private readonly loading = new Map<
    string,
    { tags: readonly string[]; done: Promise<CloudError | void>; release(error?: CloudError): void }
  >();
  private bytes = 0;

  constructor(private readonly maxBytes = PUBLIC_ANSWERS_BYTES) {}

  get(address: string, now: number): KeptAnswer | null {
    const kept = this.answers.get(address);
    if (!kept) return null;
    if (kept.expiresAt > now) return kept;
    this.drop(address);
    return null;
  }

  set(address: string, answer: KeptAnswer) {
    this.drop(address);
    const bytes = Buffer.byteLength(answer.body);
    if (bytes > PUBLIC_ANSWER_BYTES || bytes > this.maxBytes) return;
    this.answers.set(address, { ...answer, tags: [...answer.tags], bytes });
    this.bytes += bytes;
    while (this.bytes > this.maxBytes) this.drop(this.answers.keys().next().value!);
  }

  pending(address: string) {
    return this.loading.get(address)?.done;
  }

  /** Only the request that still owns this fill may publish its result after a write. */
  begin(address: string, tags: readonly string[]) {
    if (this.loading.has(address)) return undefined;
    const { promise: done, resolve: release } = Promise.withResolvers<CloudError | void>();
    const fill = { tags, done, release };
    this.loading.set(address, fill);
    return {
      current: () => this.loading.get(address) === fill,
      finish: (error?: CloudError) => {
        if (this.loading.get(address) === fill) this.loading.delete(address);
        release(error);
      },
    };
  }

  /** Drops every answer carrying one of `tags`: what a write on this instance changed. */
  forget(tags: readonly string[]) {
    for (const [address, fill] of this.loading) {
      if (fill.tags.some((tag) => tags.includes(tag))) {
        this.loading.delete(address);
        fill.release();
      }
    }
    for (const [address, kept] of this.answers) {
      if (kept.tags.some((tag) => tags.includes(tag))) this.drop(address);
    }
  }

  get size() {
    return this.answers.size;
  }

  private drop(address: string) {
    const kept = this.answers.get(address);
    if (!kept) return;
    this.answers.delete(address);
    this.bytes -= kept.bytes;
  }
}

/** The instance's own copies, shared by every request it serves. */
export const publicAnswers = new PublicAnswerCache();

let warnedInvalidation = false;

/**
 * Purges cached responses carrying any of `tags`, this instance's copies first. Off Vercel
 * (dev, tests) the CDN call does nothing; a failure is logged once and never fails the write
 * that asked for it, since the copies expire after their max-age anyway.
 */
export async function invalidateTags(tags: readonly string[]) {
  if (!tags.length) return;
  publicAnswers.forget(tags);
  try {
    checkTags(tags);
    const { invalidateByTag } = await import('@vercel/functions');
    await invalidateByTag([...tags]);
  } catch (error) {
    if (!warnedInvalidation) {
      warnedInvalidation = true;
      console.warn(
        '[cloud] cache invalidation failed; cached copies expire on their own',
        describeErrorForLog(error),
      );
    }
  }
}
