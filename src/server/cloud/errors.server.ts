import { nextUsageReset } from './day.server';

/**
 * Errors of the /api/cloud routes. Codes keep Firestore's names, so browser code that already
 * classifies Firestore errors (firestoreErrorCode, listenRetryDelay, the push and progress
 * backoff) keeps working when the same failure arrives over HTTP.
 */
export type CloudErrorCode =
  | 'invalid-argument'
  | 'unauthenticated'
  | 'permission-denied'
  | 'not-found'
  | 'already-exists'
  | 'failed-precondition'
  | 'aborted'
  | 'resource-exhausted'
  | 'unavailable'
  | 'internal';

export interface CloudErrorOptions {
  reason?: string;
  /** Epoch ms after which trying again can succeed; also sent as Retry-After. */
  retryAt?: number;
  httpStatus?: number;
}

export interface CloudErrorBody {
  error: { code: CloudErrorCode; message: string; reason?: string; retryAt?: number };
}

/** A person or one address asking too often waits a little (429); a spent budget is the site's (503). */
const THROTTLE_REASONS = new Set([
  'rate-limited',
  'account-daily-limit',
  'ip-daily-limit',
  'content-limit',
  'daily-content-limit',
]);

export function cloudErrorStatus(code: CloudErrorCode, reason?: string) {
  switch (code) {
    case 'invalid-argument':
      return 400;
    case 'unauthenticated':
      return 401;
    case 'permission-denied':
      return 403;
    case 'not-found':
      return 404;
    case 'already-exists':
    case 'aborted':
    case 'failed-precondition':
      return 409;
    case 'resource-exhausted':
      return reason && THROTTLE_REASONS.has(reason) ? 429 : 503;
    case 'unavailable':
      return 503;
    default:
      return 500;
  }
}

export class CloudError extends Error {
  readonly code: CloudErrorCode;
  readonly httpStatus: number;
  readonly reason?: string;
  readonly retryAt?: number;

  constructor(code: CloudErrorCode, message: string, options: CloudErrorOptions = {}) {
    super(message);
    this.name = 'CloudError';
    this.code = code;
    this.reason = options.reason;
    this.retryAt =
      options.retryAt === undefined ? undefined : Math.floor(options.retryAt);
    this.httpStatus = options.httpStatus ?? cloudErrorStatus(code, options.reason);
  }

  toBody(): CloudErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.reason === undefined ? {} : { reason: this.reason }),
        ...(this.retryAt === undefined ? {} : { retryAt: this.retryAt }),
      },
    };
  }
}

/** gRPC status numbers, as the Admin SDK reports them. */
const GRPC = {
  'invalid-argument': 3,
  'deadline-exceeded': 4,
  'not-found': 5,
  'already-exists': 6,
  'resource-exhausted': 8,
  'failed-precondition': 9,
  aborted: 10,
  unavailable: 14,
} as const;

/** The REST transport (preferRest) can report the HTTP status instead of the gRPC one. */
const HTTP_TO_GRPC: Record<number, number> = {
  400: GRPC['invalid-argument'],
  404: GRPC['not-found'],
  409: GRPC.aborted,
  412: GRPC['failed-precondition'],
  429: GRPC['resource-exhausted'],
  503: GRPC.unavailable,
  504: GRPC['deadline-exceeded'],
};

/** Node and undici network failures on the way to Firestore: nothing the request did wrong. */
const NETWORK_ERRORS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function grpcStatus(error: unknown): number | 'network' | null {
  const code =
    error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'number')
    return HTTP_TO_GRPC[code] ?? (code >= 0 && code <= 16 ? code : null);
  if (typeof code !== 'string') return null;
  if (NETWORK_ERRORS.has(code)) return 'network';
  const name = code
    .replace(/^firestore\//, '')
    .toLowerCase()
    .replace(/_/g, '-');
  return name in GRPC ? GRPC[name as keyof typeof GRPC] : null;
}

/**
 * Maps anything thrown while serving a request to the error the client receives. Given the
 * time, Firestore's own quota names when it resets: at Pacific midnight, with the usage day.
 */
export function toCloudError(error: unknown, now?: Date): CloudError {
  if (error instanceof CloudError) return error;
  switch (grpcStatus(error)) {
    case GRPC['resource-exhausted']:
      return new CloudError('resource-exhausted', 'Firestore quota exceeded', {
        reason: 'firestore-quota',
        ...(now ? { retryAt: nextUsageReset(now).getTime() } : {}),
      });
    case GRPC.unavailable:
    case GRPC['deadline-exceeded']:
    case 'network':
      return new CloudError('unavailable', 'Firestore is unavailable');
    case GRPC.aborted:
      return new CloudError('aborted', 'Firestore transaction aborted');
    case GRPC['failed-precondition']:
      return new CloudError('failed-precondition', 'Firestore precondition failed');
    case GRPC['not-found']:
      return new CloudError('not-found', 'Document not found');
    case GRPC['already-exists']:
      return new CloudError('already-exists', 'Document already exists');
    case GRPC['invalid-argument']:
      return new CloudError('invalid-argument', 'Invalid Firestore request');
    default:
      return new CloudError('internal', 'Internal error');
  }
}

/**
 * What the server log may say about an unexpected error: its type, code and stack frames.
 * Never the message, which can hold document paths, uids or posted text.
 */
export function describeErrorForLog(error: unknown) {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = 'code' in error ? (error as { code: unknown }).code : undefined;
  return {
    name: error.name,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    // Only "at ..." lines: a message that spans lines stays out too.
    frames: error.stack
      ?.split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 5)
      .join('\n'),
  };
}
