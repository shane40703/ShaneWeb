import {
  firestoreDebugRequested,
  getFirebaseServices,
  type FirebaseServices,
} from '@/lib/firebase-client';
import { FULL_READ_REASON_HEADER, type FullReadReason } from '@/lib/sync-read-reasons';

/**
 * The browser's only way to the site's Firestore data: /api/cloud. Errors keep Firestore's
 * code names, so firestoreErrorCode, listenRetryDelay and the push and progress backoff
 * classify them exactly as they classified the SDK's.
 */

const FIRESTORE_CODES = new Set([
  'cancelled',
  'unknown',
  'invalid-argument',
  'deadline-exceeded',
  'not-found',
  'already-exists',
  'permission-denied',
  'resource-exhausted',
  'failed-precondition',
  'aborted',
  'out-of-range',
  'unimplemented',
  'internal',
  'unavailable',
  'data-loss',
  'unauthenticated',
]);

/**
 * Over a budget until it resets: the cloud waits, the device keeps everything. anonymous-budget
 * is the share of requests without an account (public reads, 公告回條) alone: signed-in calls
 * still go through, so it never pauses them (see shared-discussions).
 */
const PAUSE_REASONS = new Set([
  'daily-budget',
  'anonymous-budget',
  'account-daily-limit',
  'firestore-quota',
]);

const DEFAULT_TIMEOUT_MS = 20_000;
/**
 * A write may run until the function's limit (30 s: a lease of up to 10 s, then up to three
 * tries of its transaction). Giving up sooner would send a newer change while the older one
 * can still commit after it and win; past 40 s the function has certainly stopped.
 */
const WRITE_TIMEOUT_MS = 40_000;

/**
 * Plain segments only. A dot segment (also spelled %2e), an empty segment, a query or a
 * fragment could take a request carrying the ID token somewhere outside /api/cloud.
 */
const CLOUD_PATH = /^(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/;

export interface CloudApiErrorInit {
  code: string;
  message?: string;
  status?: number;
  reason?: string;
  retryAt?: number;
  network?: boolean;
}

export class CloudApiError extends Error {
  /** Firestore's vocabulary: 'unavailable', 'unauthenticated', 'resource-exhausted', … */
  readonly code: string;
  /** 0 for network failures, timeouts and cancels. */
  readonly status: number;
  /** The server's reason: 'daily-budget', 'rate-limited', 'not-configured', 'ledger', … */
  readonly reason?: string;
  /** Epoch ms after which trying again can succeed. */
  readonly retryAt?: number;
  /** True when the request never got an answer (offline, timeout). */
  readonly network: boolean;

  constructor({
    code,
    message,
    status = 0,
    reason,
    retryAt,
    network = false,
  }: CloudApiErrorInit) {
    super(message ?? code);
    this.name = 'CloudApiError';
    this.code = code;
    this.status = status;
    this.reason = reason;
    this.retryAt = retryAt;
    this.network = network;
  }
}

/**
 * A refusal for a spent daily budget, judged by its reason alone, whatever the error's shape:
 * its retryAt is then the budget's reset, not a throttle's next minute.
 */
export function isBudgetReason(error: unknown) {
  const reason =
    error && typeof error === 'object'
      ? (error as { reason?: unknown }).reason
      : undefined;
  return typeof reason === 'string' && PAUSE_REASONS.has(reason);
}

/** True while a daily budget (the site's, the account's or Firestore's own) is spent. */
export function isCloudPaused(error: unknown): error is CloudApiError {
  return (
    error instanceof CloudApiError &&
    error.code === 'resource-exhausted' &&
    isBudgetReason(error)
  );
}

/** What an answer without a readable error body means. */
function codeForStatus(status: number) {
  if (status === 400 || status === 413) return 'invalid-argument';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission-denied';
  if (status === 404) return 'not-found';
  if (status === 408) return 'deadline-exceeded';
  if (status === 409) return 'aborted';
  if (status === 412) return 'failed-precondition';
  if (status === 429) return 'resource-exhausted';
  // Any other 4xx is a request this code should never send: retrying cannot help.
  if (status >= 400 && status < 500) return 'invalid-argument';
  return 'unavailable';
}

/** Retry-After in seconds or as an HTTP date, as epoch ms. */
function retryAfter(value: string | null, now: number) {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? date : undefined;
}

interface Answer {
  status: number;
  headers: Headers;
  text: string;
}

function errorFromAnswer({ status, headers, text }: Answer) {
  let info: Record<string, unknown> | null = null;
  try {
    const body: unknown = text ? JSON.parse(text) : null;
    const error =
      body && typeof body === 'object' ? (body as { error?: unknown }).error : null;
    if (error && typeof error === 'object') info = error as Record<string, unknown>;
  } catch {
    // Not JSON (a platform error page, Next's own "Body exceeded" text): judged by status.
  }
  const reason = typeof info?.reason === 'string' ? info.reason : undefined;
  const retryAt =
    typeof info?.retryAt === 'number' && Number.isFinite(info.retryAt)
      ? info.retryAt
      : retryAfter(headers.get('Retry-After'), Date.now());
  const code =
    // Permanent: a deployment without the server key must not start retry timers.
    reason === 'not-configured'
      ? 'failed-precondition'
      : typeof info?.code === 'string' && FIRESTORE_CODES.has(info.code)
        ? info.code
        : codeForStatus(status);
  const message =
    typeof info?.message === 'string' && info.message
      ? info.message
      : `Cloud request failed (${status})`;
  return new CloudApiError({ code, message, status, reason, retryAt });
}

export interface CloudFetchOptions {
  method?: string;
  /** Sent as JSON. */
  body?: unknown;
  /** Sends the signed-in user's Firebase ID token. */
  auth?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Lets the request outlive the page (pagehide); the body must stay under 64 KB. */
  keepalive?: boolean;
  /** Why a whole collection is read, for the server's log: a header, as a GET has no body. */
  readReason?: FullReadReason;
}

function offline(error: unknown) {
  return (
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'auth/network-request-failed')
  );
}

function assertSameAccount(services: FirebaseServices, uid: string | undefined) {
  if (!uid || services.auth.currentUser?.uid !== uid) {
    throw new CloudApiError({ code: 'unauthenticated', message: 'The signed-in account changed' });
  }
}

async function idToken(services: FirebaseServices, uid: string | undefined, forceRefresh: boolean) {
  const user = services.auth.currentUser;
  if (!user || user.uid !== uid)
    throw new CloudApiError({ code: 'unauthenticated', message: 'Not signed in' });
  let token: string;
  try {
    token = await user.getIdToken(forceRefresh);
  } catch (error) {
    // Offline, the refresh failing says nothing about the sign-in itself.
    throw offline(error)
      ? new CloudApiError({
          code: 'unavailable',
          message: 'Offline: the sign-in could not be refreshed',
          network: true,
        })
      : new CloudApiError({
          code: 'unauthenticated',
          message: 'The sign-in could not be refreshed',
        });
  }
  assertSameAccount(services, uid);
  return token;
}

function log(method: string, path: string, status: number, cost: string | null) {
  if (firestoreDebugRequested()) console.debug('[cloud]', method, path, status, cost);
}

/** One request, body included, under one timeout. */
async function request(
  path: string,
  method: string,
  options: CloudFetchOptions,
  token: string | null,
): Promise<Answer> {
  const {
    signal,
    body,
    auth = false,
    keepalive,
    timeoutMs = method === 'GET' ? DEFAULT_TIMEOUT_MS : WRITE_TIMEOUT_MS,
  } = options;
  if (signal?.aborted)
    throw new CloudApiError({ code: 'cancelled', message: 'Cancelled' });
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.readReason) headers[FULL_READ_REASON_HEADER] = options.readReason;
  try {
    const response = await fetch(`/api/cloud${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      // Public GETs may revalidate against the CDN; everything else is personal or a write.
      ...(method === 'GET' && !auth ? {} : { cache: 'no-store' as const }),
      keepalive,
      signal: controller.signal,
    });
    const text = await response.text();
    log(method, path, response.status, response.headers.get('X-Cloud-Cost'));
    return { status: response.status, headers: response.headers, text };
  } catch (error) {
    log(method, path, 0, null);
    if (timedOut) {
      throw new CloudApiError({
        code: 'deadline-exceeded',
        message: 'The cloud took too long to answer',
        network: true,
      });
    }
    if (signal?.aborted)
      throw new CloudApiError({ code: 'cancelled', message: 'Cancelled' });
    if (error instanceof CloudApiError) throw error;
    throw new CloudApiError({
      code: 'unavailable',
      message: 'Network request failed',
      network: true,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Calls /api/cloud`path` and returns its JSON. Behind the same gate as the SDK was: without
 * Firebase configuration (tests, Storybook, local-only mode) or for a crawler, nothing is
 * fetched and the call fails as not configured.
 */
export async function cloudFetch<T>(
  path: string,
  options: CloudFetchOptions = {},
): Promise<T> {
  if (!CLOUD_PATH.test(path)) throw new TypeError(`Not a cloud path: ${path}`);
  const services = getFirebaseServices();
  if (!services) {
    throw new CloudApiError({
      code: 'failed-precondition',
      reason: 'not-configured',
      message: 'The cloud is not available here',
    });
  }
  const method = (options.method ?? 'GET').toUpperCase();
  const auth = options.auth === true;
  const uid = auth ? services.auth.currentUser?.uid : undefined;
  let answer = await request(
    path,
    method,
    options,
    auth ? await idToken(services, uid, false) : null,
  );
  if (answer.status === 401 && auth) {
    // A token the server refused once may only have expired: refresh it and try once more.
    answer = await request(path, method, options, await idToken(services, uid, true));
  }
  if (auth) assertSameAccount(services, uid);
  if (answer.status < 200 || answer.status >= 300) throw errorFromAnswer(answer);
  if (!answer.text) return undefined as T;
  try {
    return JSON.parse(answer.text) as T;
  } catch {
    // A captive portal or proxy page: a passing failure.
    throw new CloudApiError({
      code: 'unavailable',
      message: 'The cloud answer could not be read',
      status: answer.status,
    });
  }
}
