import { cert, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { initializeFirestore, type Firestore } from 'firebase-admin/firestore';
import type { CloudEnv } from './config.server';
import { CloudError } from './errors.server';

export interface CloudAdmin {
  db: Firestore;
  /** Checks the signature locally (Google's public keys are cached per instance): no Firestore read. */
  verifyIdToken(token: string): Promise<{ uid: string }>;
  projectId: string;
}

export type CloudAdminConfig =
  | { mode: 'emulator'; projectId: string }
  | { mode: 'service-account'; projectId: string; serviceAccount: ServiceAccount };

const APP_NAME = 'shaneweb-cloud';
/** On globalThis, so `next dev` reloading this module reuses the app instead of initialising again. */
const CACHE = Symbol.for('shaneweb.cloud-admin');
type AdminHolder = typeof globalThis & { [CACHE]?: CloudAdmin };

let warnedInvalidKey = false;

/**
 * The service-account JSON from FIREBASE_SERVICE_ACCOUNT_KEY, raw or base64. A key pasted with
 * escaped newlines (the usual env-var mangling) gets them back.
 */
export function parseServiceAccountKey(value: string): ServiceAccount | null {
  const text = value.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8'),
    );
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { project_id, client_email, private_key } = parsed as Record<string, unknown>;
  if (
    typeof project_id !== 'string' ||
    !project_id ||
    typeof client_email !== 'string' ||
    !client_email ||
    typeof private_key !== 'string' ||
    !private_key
  ) {
    return null;
  }
  return {
    projectId: project_id,
    clientEmail: client_email,
    privateKey: private_key.replace(/\\n/g, '\n'),
  };
}

/** First match wins: the local emulator, then a service account; otherwise cloud is off. */
export function readCloudAdminConfig(env: CloudEnv): CloudAdminConfig | null {
  if (env.FIRESTORE_EMULATOR_HOST?.trim()) {
    const projectId =
      env.FIREBASE_PROJECT_ID?.trim() ||
      env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim() ||
      env.GCLOUD_PROJECT?.trim() ||
      'demo-shaneweb';
    return { mode: 'emulator', projectId };
  }
  const key = env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim();
  if (!key) return null;
  const serviceAccount = parseServiceAccountKey(key);
  if (!serviceAccount) {
    if (!warnedInvalidKey) {
      warnedInvalidKey = true;
      // Never log the value itself.
      console.error(
        '[cloud] FIREBASE_SERVICE_ACCOUNT_KEY is not a service-account JSON (raw or base64); cloud routes answer 503.',
      );
    }
    return null;
  }
  return {
    mode: 'service-account',
    projectId: serviceAccount.projectId!,
    serviceAccount,
  };
}

function createCloudAdmin(config: CloudAdminConfig): CloudAdmin {
  const app =
    getApps().find((candidate) => candidate.name === APP_NAME) ??
    initializeApp(
      config.mode === 'emulator'
        ? { projectId: config.projectId }
        : { credential: cert(config.serviceAccount), projectId: config.projectId },
      APP_NAME,
    );
  // REST skips the gRPC start-up cost of a cold serverless instance. The emulator stays on
  // gRPC: the REST transport asks Google for default credentials even there, and fails.
  const db = initializeFirestore(app, { preferRest: config.mode === 'service-account' });
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // Already applied to this app's Firestore by an earlier load of this module.
  }
  const auth = getAuth(app);
  return {
    db,
    projectId: config.projectId,
    async verifyIdToken(token) {
      try {
        const { uid } = await auth.verifyIdToken(token);
        return { uid };
      } catch {
        throw new CloudError(
          'unauthenticated',
          'The sign-in token is invalid or has expired',
        );
      }
    },
  };
}

/**
 * The server's Firebase Admin access, created on first use and kept for the life of the
 * instance; null when cloud is not configured (routes then answer 503 not-configured).
 */
export function getCloudAdmin(env: CloudEnv = process.env): CloudAdmin | null {
  const holder = globalThis as AdminHolder;
  if (holder[CACHE]) return holder[CACHE];
  const config = readCloudAdminConfig(env);
  if (!config) return null;
  holder[CACHE] = createCloudAdmin(config);
  return holder[CACHE];
}

/** Tests only: forget the instance-wide admin so the next call reads the environment again. */
export function forgetCloudAdmin() {
  delete (globalThis as AdminHolder)[CACHE];
  warnedInvalidKey = false;
}
