import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import type { Firestore } from 'firebase-admin/firestore';
import { getCloudAdmin, type CloudAdmin } from './admin.server';
import {
  publicAnswers,
  rejectCacheBypass,
  setNoStore,
  setPublicCache,
  type KeptAnswer,
  type PublicAnswerCache,
} from './cdn.server';
import { readCloudConfig } from './config.server';
import { CloudError, describeErrorForLog, toCloudError } from './errors.server';
import {
  AccountMeter,
  clientIp,
  IpRateLimiter,
  rateLimitKey,
  type RateBudget,
} from './limits.server';
import { Metered, type Operations } from './metered.server';
import { getUsageLedger, type Usage, type UsageLedger } from './usage-ledger.server';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type AuthMode = 'required' | 'none';

/** What a route adds to its request's log line: tokens and numbers, never an id or a text. */
export type LogValue = string | number | boolean | null;

export interface CloudContext<A extends AuthMode = AuthMode> {
  /** Only ever from the verified ID token, never from the request body or address. */
  uid: A extends 'required' ? string : null;
  ip: string;
  now: Date;
  fs: Metered;
  /** For building references and queries only; reads and writes go through `fs`. */
  db: Firestore;
  ledger: UsageLedger;
  /** Path parameters from the router, still unvalidated. */
  params: Readonly<Record<string, string>>;
  /** Adds fields to this request's log line (see logRequest); its own fields stay as they are. */
  log(fields: Readonly<Record<string, LogValue>>): void;
}

export interface CloudRouteCache {
  cdnMaxAge: number;
  staleWhileRevalidate: number;
  /**
   * How long this instance keeps its own copy (on Vercel), cdnMaxAge when absent. Shorter for an
   * answer a purge changes: a purge reaches only the writing instance's copies, and the CDN's
   * next fill may come from another instance that still holds the answer from before the write.
   */
  copySeconds?: number;
  tags(ctx: CloudContext<'none'>): string[];
}

export interface CloudRouteOptions<A extends AuthMode = AuthMode> {
  methods: readonly HttpMethod[];
  auth: A;
  /** Which per-IP budget the route spends. */
  rate: RateBudget;
  /** Also raise the route file's bodyParser sizeLimit when this is over 1 MB. */
  maxBodyBytes?: number;
  /**
   * A public GET cached by the CDN: query strings are refused before Firestore, and the cache
   * headers go only on a successful answer, so errors are never cached.
   */
  cache?: A extends 'none' ? CloudRouteCache : never;
  /** The return value is sent as JSON 200 (204 when undefined) unless the handler already responded. */
  handle(ctx: CloudContext<A>, req: NextApiRequest, res: NextApiResponse): unknown;
}

export type AnyCloudRoute = CloudRouteOptions<'required'> | CloudRouteOptions<'none'>;

export interface CloudDeps {
  admin(): CloudAdmin | null;
  ledger(admin: CloudAdmin): UsageLedger;
  /** The pool of requests without an account, held to its share; `ledger` when absent. */
  anonymousLedger?(admin: CloudAdmin): UsageLedger;
  accounts: AccountMeter;
  /** The daily allowance of requests without an account, per address; none when absent. */
  addresses?: AccountMeter;
  /** Public answers kept for as long as the CDN keeps them; none when absent. */
  publicAnswers?: PublicAnswerCache;
  ips: IpRateLimiter;
  now(): Date;
}

let sharedDeps: CloudDeps | null = null;

/** The instance-wide limiters and ledger, built from the environment on first use. */
export function defaultCloudDeps(): CloudDeps {
  if (!sharedDeps) {
    const config = readCloudConfig();
    sharedDeps = {
      admin: () => getCloudAdmin(),
      ledger: (admin) => getUsageLedger(admin, config),
      anonymousLedger: (admin) => getUsageLedger(admin, config, 'anonymous'),
      accounts: new AccountMeter(config.accountDailyLimit),
      addresses: new AccountMeter(config.ipDailyLimit, {
        reason: 'ip-daily-limit',
        message: 'This address used its cloud allowance for today',
      }),
      // Only behind Vercel's CDN, whose misses the copies bound. Elsewhere (next dev, the
      // smoke test) no CDN stands in front, and data written behind the server's back shows
      // at the next request.
      publicAnswers: process.env.VERCEL ? publicAnswers : undefined,
      ips: new IpRateLimiter(config.ipPerMinute),
      now: () => new Date(),
    };
  }
  return sharedDeps;
}

const METHODS: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** Fails at start-up rather than on a request: a cached route must be a public GET. */
export function checkCloudRoute(route: AnyCloudRoute) {
  // Widened on purpose: the checks are for routes that slipped past the types too.
  const { methods, auth, rate, cache, maxBodyBytes } = route as CloudRouteOptions;
  if (!methods.length || methods.some((method) => !METHODS.includes(method))) {
    throw new Error(`Cloud route methods must be some of ${METHODS.join(', ')}`);
  }
  if (auth !== 'required' && auth !== 'none') {
    throw new Error("Cloud route auth must be 'required' or 'none'");
  }
  if (rate !== 'anonymous' && rate !== 'authenticated') {
    throw new Error("Cloud route rate must be 'anonymous' or 'authenticated'");
  }
  if (cache && (auth !== 'none' || methods.some((method) => method !== 'GET'))) {
    throw new Error('Only unauthenticated GET routes may be cached by the CDN');
  }
  if (
    maxBodyBytes !== undefined &&
    (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0)
  ) {
    throw new Error('maxBodyBytes must be a non-negative integer');
  }
}

export function formatCloudCost({ reads, writes }: Usage) {
  return `reads=${reads};writes=${writes}`;
}

function responded(res: NextApiResponse) {
  return Boolean(res.headersSent || res.writableEnded);
}

/**
 * Runs `listener` right before the headers go out, however the response is sent (also by a
 * handler that answers itself), like the on-headers package.
 */
function beforeHeaders(res: NextApiResponse, listener: () => void) {
  const writeHead = res.writeHead;
  if (typeof writeHead !== 'function') return;
  let done = false;
  res.writeHead = function (this: NextApiResponse, ...args: unknown[]) {
    if (!done) {
      done = true;
      listener();
    }
    return (writeHead as (...values: unknown[]) => NextApiResponse).apply(this, args);
  } as NextApiResponse['writeHead'];
}

/**
 * A public answer this instance computed within its CDN lifetime: sent again as it was, for
 * the rest of that lifetime only, so copies never outlive the first one.
 */
function sendKept(
  res: NextApiResponse,
  kept: KeptAnswer,
  cache: CloudRouteCache,
  now: Date,
) {
  setPublicCache(res, {
    tags: kept.tags,
    cdnMaxAge: Math.max(1, Math.ceil((kept.expiresAt - now.getTime()) / 1000)),
    staleWhileRevalidate: cache.staleWhileRevalidate,
  });
  res.setHeader('X-Cloud-Cost', formatCloudCost({ reads: 0, writes: 0 }));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).send(kept.body);
}

/**
 * How the answer came about: the route's handler ran ('handler'; its Firestore operations
 * may be none), this instance's copy of a public answer ('kept'), another request's fill of
 * that copy, its answer or its failure ('joined'), or a refusal before any of them ('none').
 */
type AnswerSource = 'handler' | 'kept' | 'joined' | 'none';

const NO_OPERATIONS: Operations = {
  reads: 0,
  writes: 0,
  deletes: 0,
  attempts: 0,
  counts: 0,
};

/**
 * One line per request, so the owner can see in Vercel's logs what each route costs and why.
 * units are the ledger's (X-Cloud-Cost has the same), ops what Firestore bills by count, leases
 * the ledger leases the request started. Never a uid, address, token, cursor or document id:
 * the route is its registered pattern, and what routes add is theirs to keep to that.
 */
function logRequest({
  method,
  pattern,
  status,
  started,
  source,
  fs,
  fields,
}: {
  method: string | undefined;
  pattern: string | null;
  status: number;
  started: number;
  source: AnswerSource;
  fs: Metered | null;
  fields: Readonly<Record<string, LogValue>>;
}) {
  const verb = (method ?? '').toUpperCase();
  // Any other method is the client's text, which stays out of the log.
  const known = METHODS.includes(verb as HttpMethod) ? verb : 'OTHER';
  const line: Record<string, unknown> = {
    route: `${known} ${pattern ?? '(standalone)'}`,
    status,
    ms: Math.round(performance.now() - started),
    source,
    units: fs?.cost() ?? { reads: 0, writes: 0 },
    ops: fs?.operations() ?? NO_OPERATIONS,
    leases: fs?.leases() ?? [],
  };
  for (const [key, value] of Object.entries(fields)) {
    if (!(key in line)) line[key] = value;
  }
  console.info('[cloud] request', JSON.stringify(line));
}

/** Sends `error` as `{ error: { code, message, reason?, retryAt? } }`, never cached. */
export function sendCloudError(
  res: NextApiResponse,
  error: unknown,
  now: Date,
  cost: Usage,
) {
  const cloudError = toCloudError(error, now);
  if (cloudError.code === 'internal') {
    console.error('[cloud] internal error', describeErrorForLog(error));
  } else if (!(error instanceof CloudError)) {
    // A Firestore failure the client sees only as a code (a missing index, a malformed
    // query, a quota): the owner still needs to see it happen.
    console.warn(
      `[cloud] Firestore error answered as ${cloudError.code}`,
      describeErrorForLog(error),
    );
  }
  if (responded(res)) return;
  setNoStore(res);
  res.setHeader('X-Cloud-Cost', formatCloudCost(cost));
  if (cloudError.retryAt !== undefined) {
    res.setHeader(
      'Retry-After',
      String(Math.max(0, Math.ceil((cloudError.retryAt - now.getTime()) / 1000))),
    );
  }
  res.status(cloudError.httpStatus).json(cloudError.toBody());
}

const BEARER = /^Bearer\s+([A-Za-z0-9._-]{1,4096})$/;
/** Firebase uids are at most 128 characters; they become document ids, so no slashes. */
const UID = /^[^/]{1,128}$/;

async function authenticate(req: NextApiRequest, admin: CloudAdmin) {
  const header = req.headers.authorization;
  const token = typeof header === 'string' ? BEARER.exec(header.trim())?.[1] : undefined;
  if (!token) throw new CloudError('unauthenticated', 'Sign in first');
  const { uid } = await admin.verifyIdToken(token);
  if (
    typeof uid !== 'string' ||
    !UID.test(uid) ||
    uid === '.' ||
    uid === '..' ||
    /^__.*__$/.test(uid)
  ) {
    throw new CloudError('unauthenticated', 'This account cannot use the cloud');
  }
  return uid;
}

function checkBodySize(req: NextApiRequest, maxBodyBytes: number) {
  const declared = Number(req.headers['content-length']);
  const size =
    Number.isFinite(declared) && declared >= 0
      ? declared
      : req.body === undefined
        ? 0
        : Buffer.byteLength(
            typeof req.body === 'string' ? req.body : JSON.stringify(req.body),
          );
  if (size > maxBodyBytes) {
    throw new CloudError('invalid-argument', 'The request body is too large', {
      reason: 'body-too-large',
      httpStatus: 413,
    });
  }
}

/**
 * The whole request pipeline: method (405 + Allow) → no-store → one-spelling address check for
 * cached routes → configuration (503 not-configured) → IP rate → this instance's copy of a
 * cached answer → auth (401) → body size → handle. Every response, error or not, carries
 * X-Cloud-Cost with the Firestore cost counted for it, and is logged (logRequest). Requests
 * without an account spend the anonymous pool and their address's daily allowance.
 */
export async function runCloudRoute(
  route: AnyCloudRoute,
  req: NextApiRequest,
  res: NextApiResponse,
  {
    deps = defaultCloudDeps(),
    params = {},
    path = null,
    pattern = null,
  }: {
    deps?: CloudDeps;
    params?: Record<string, string>;
    /** The decoded segments after /api/cloud that the router matched. */
    path?: readonly string[] | null;
    /** The path the route was registered with, for the log line. */
    pattern?: string | null;
  } = {},
) {
  const started = performance.now();
  let fs: Metered | null = null;
  let fill: ReturnType<PublicAnswerCache['begin']>;
  let sharedFailure: CloudError | undefined;
  let source: AnswerSource = 'none';
  const fields: Record<string, LogValue> = {};
  const cost = () => fs?.cost() ?? { reads: 0, writes: 0 };
  beforeHeaders(res, () => res.setHeader('X-Cloud-Cost', formatCloudCost(cost())));
  try {
    const method = (req.method ?? '').toUpperCase() as HttpMethod;
    if (!route.methods.includes(method)) {
      res.setHeader('Allow', route.methods.join(', '));
      throw new CloudError('invalid-argument', 'Method not allowed', {
        reason: 'method-not-allowed',
        httpStatus: 405,
      });
    }
    setNoStore(res);
    if (route.cache) rejectCacheBypass(req, path);
    const admin = deps.admin();
    if (!admin) {
      throw new CloudError('unavailable', 'Cloud is not configured on this deployment', {
        reason: 'not-configured',
      });
    }
    const ip = clientIp(req);
    deps.ips.hit(ip, route.rate);
    const now = deps.now();
    // Kept under the one spelling of the address, which the check above enforced.
    const address = route.cache && path ? path.join('/') : null;
    const kept = address ? deps.publicAnswers?.get(address, now.getTime()) : null;
    if (kept && route.cache) {
      source = 'kept';
      return sendKept(res, kept, route.cache, now);
    }
    if (address && route.cache && deps.publicAnswers) {
      let pending = deps.publicAnswers.pending(address);
      while (pending) {
        source = 'joined';
        const failure = await pending;
        if (failure) throw failure;
        const after = deps.now();
        const answer = deps.publicAnswers.get(address, after.getTime());
        if (answer) return sendKept(res, answer, route.cache, after);
        // A write or caller-specific refusal interrupted the fill. Join any replacement
        // another waiter has already started before trying with our own allowance.
        pending = deps.publicAnswers.pending(address);
      }
      // No fill answered: this request reads for itself.
      source = 'none';
    }
    const uid = route.auth === 'required' ? await authenticate(req, admin) : null;
    if (route.maxBodyBytes !== undefined) checkBodySize(req, route.maxBodyBytes);
    const ledger =
      uid === null && deps.anonymousLedger
        ? deps.anonymousLedger(admin)
        : deps.ledger(admin);
    fs = new Metered({
      db: admin.db,
      ledger,
      account: uid
        ? { meter: deps.accounts, uid }
        : deps.addresses
          ? { meter: deps.addresses, uid: `ip ${rateLimitKey(ip)}` }
          : null,
    });
    const ctx = {
      uid,
      ip,
      now,
      fs,
      db: admin.db,
      ledger,
      params,
      log: (added: Readonly<Record<string, LogValue>>) => Object.assign(fields, added),
    };
    const tags = route.cache?.tags(ctx as CloudContext<'none'>);
    if (address && tags) fill = deps.publicAnswers?.begin(address, tags);
    source = 'handler';
    const result = await (
      route.handle as (
        ctx: CloudContext,
        req: NextApiRequest,
        res: NextApiResponse,
      ) => unknown
    )(ctx, req, res);
    if (responded(res)) return;
    if (route.cache && tags && (!address || !deps.publicAnswers || fill?.current())) {
      const { cdnMaxAge, staleWhileRevalidate, copySeconds = cdnMaxAge } = route.cache;
      setPublicCache(res, { tags, cdnMaxAge, staleWhileRevalidate });
      if (address && result !== undefined) {
        deps.publicAnswers?.set(address, {
          body: JSON.stringify(result),
          tags,
          expiresAt: now.getTime() + Math.min(cdnMaxAge, copySeconds) * 1000,
        });
      }
    }
    res.setHeader('X-Cloud-Cost', formatCloudCost(cost()));
    if (result === undefined) res.status(204).end();
    else res.status(200).json(result);
  } catch (error) {
    const now = deps.now();
    if (fill) {
      const failure = toCloudError(error, now);
      if (failure.httpStatus !== 429) sharedFailure = failure;
    }
    sendCloudError(res, error, now, cost());
  } finally {
    fill?.finish(sharedFailure);
    logRequest({
      method: req.method,
      pattern,
      status: res.statusCode,
      started,
      source,
      fs,
      fields,
    });
  }
}

/** One route as a standalone Next.js API handler; the /api/cloud catch-all uses the router instead. */
export function cloudRoute<A extends AuthMode>(
  route: CloudRouteOptions<A>,
  deps?: () => CloudDeps,
): NextApiHandler {
  checkCloudRoute(route as AnyCloudRoute);
  return (req, res) =>
    runCloudRoute(route as AnyCloudRoute, req, res, {
      deps: (deps ?? defaultCloudDeps)(),
    });
}
