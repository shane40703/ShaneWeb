// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => {
  const apps: Array<{ name: string; options: unknown }> = [];
  const db = { settings: vi.fn() };
  const verifyIdToken = vi.fn();
  return {
    apps,
    db,
    verifyIdToken,
    initializeApp: vi.fn((options: unknown, name: string) => {
      const app = { name, options };
      apps.push(app);
      return app;
    }),
    cert: vi.fn((account: unknown) => ({ certificate: account })),
    initializeFirestore: vi.fn(() => db),
    getAuth: vi.fn(() => ({ verifyIdToken })),
  };
});
vi.mock('firebase-admin/app', () => ({
  initializeApp: sdk.initializeApp,
  getApps: () => sdk.apps,
  cert: sdk.cert,
}));
vi.mock('firebase-admin/firestore', () => ({
  initializeFirestore: sdk.initializeFirestore,
}));
vi.mock('firebase-admin/auth', () => ({ getAuth: sdk.getAuth }));

import {
  forgetCloudAdmin,
  getCloudAdmin,
  parseServiceAccountKey,
  readCloudAdminConfig,
} from './admin.server';

const account = {
  type: 'service_account',
  project_id: 'shaneweb',
  client_email: 'api@shaneweb.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
};

beforeEach(() => {
  forgetCloudAdmin();
  sdk.apps.length = 0;
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('service-account key', () => {
  it('reads raw JSON and base64 of it', () => {
    const expected = {
      projectId: 'shaneweb',
      clientEmail: account.client_email,
      privateKey: account.private_key,
    };
    expect(parseServiceAccountKey(JSON.stringify(account))).toEqual(expected);
    expect(
      parseServiceAccountKey(
        `  ${Buffer.from(JSON.stringify(account)).toString('base64')}\n`,
      ),
    ).toEqual(expected);
  });

  it('restores newlines that an env var turned into backslash-n', () => {
    const mangled = JSON.stringify({ ...account, private_key: 'line1\\nline2' });
    expect(parseServiceAccountKey(mangled)?.privateKey).toBe('line1\nline2');
  });

  it('refuses anything that is not a whole service account', () => {
    expect(parseServiceAccountKey('{not json')).toBeNull();
    expect(parseServiceAccountKey('bm90IGpzb24=')).toBeNull();
    expect(
      parseServiceAccountKey(JSON.stringify({ ...account, private_key: '' })),
    ).toBeNull();
    expect(parseServiceAccountKey(JSON.stringify({ project_id: 'p' }))).toBeNull();
    expect(parseServiceAccountKey('null')).toBeNull();
  });
});

describe('configuration choice', () => {
  it('prefers the emulator and finds its project id in order', () => {
    expect(
      readCloudAdminConfig({
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8089',
        FIREBASE_SERVICE_ACCOUNT_KEY: JSON.stringify(account),
      }),
    ).toEqual({
      mode: 'emulator',
      projectId: 'demo-shaneweb',
    });
    expect(
      readCloudAdminConfig({
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8089',
        FIREBASE_PROJECT_ID: 'one',
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'two',
        GCLOUD_PROJECT: 'three',
      }),
    ).toEqual({ mode: 'emulator', projectId: 'one' });
    expect(
      readCloudAdminConfig({
        FIRESTORE_EMULATOR_HOST: 'localhost:1',
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'two',
        GCLOUD_PROJECT: 'three',
      }),
    ).toMatchObject({ projectId: 'two' });
    expect(
      readCloudAdminConfig({
        FIRESTORE_EMULATOR_HOST: 'localhost:1',
        GCLOUD_PROJECT: 'three',
      }),
    ).toMatchObject({
      projectId: 'three',
    });
  });

  it('uses the service account otherwise, and nothing without one', () => {
    expect(
      readCloudAdminConfig({ FIREBASE_SERVICE_ACCOUNT_KEY: JSON.stringify(account) }),
    ).toMatchObject({
      mode: 'service-account',
      projectId: 'shaneweb',
    });
    expect(readCloudAdminConfig({})).toBeNull();
    expect(readCloudAdminConfig({ FIREBASE_SERVICE_ACCOUNT_KEY: '  ' })).toBeNull();
  });

  it('turns cloud off for a broken key, says so once and never prints the key', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      readCloudAdminConfig({
        FIREBASE_SERVICE_ACCOUNT_KEY: '{"private_key":"SECRET-KEY"',
      }),
    ).toBeNull();
    expect(
      readCloudAdminConfig({
        FIREBASE_SERVICE_ACCOUNT_KEY: '{"private_key":"SECRET-KEY"',
      }),
    ).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET-KEY');
  });
});

describe('Firebase Admin access', () => {
  it('is null when not configured', () => {
    expect(getCloudAdmin({})).toBeNull();
    expect(sdk.initializeApp).not.toHaveBeenCalled();
  });

  it('starts one named app with REST transport and reuses it', () => {
    const admin = getCloudAdmin({
      FIREBASE_SERVICE_ACCOUNT_KEY: JSON.stringify(account),
    });
    expect(admin).toMatchObject({ projectId: 'shaneweb', db: sdk.db });
    expect(sdk.initializeApp).toHaveBeenCalledWith(
      {
        credential: {
          certificate: {
            projectId: 'shaneweb',
            clientEmail: account.client_email,
            privateKey: account.private_key,
          },
        },
        projectId: 'shaneweb',
      },
      'shaneweb-cloud',
    );
    expect(sdk.initializeFirestore).toHaveBeenCalledWith(sdk.apps[0], {
      preferRest: true,
    });
    expect(sdk.db.settings).toHaveBeenCalledWith({ ignoreUndefinedProperties: true });
    expect(getCloudAdmin({})).toBe(admin);
    expect(sdk.initializeApp).toHaveBeenCalledTimes(1);
  });

  it('reuses an app left by an earlier load of the module instead of initialising again', () => {
    getCloudAdmin({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8089' });
    expect(sdk.initializeApp).toHaveBeenCalledWith(
      { projectId: 'demo-shaneweb' },
      'shaneweb-cloud',
    );
    // The emulator stays on gRPC, which needs no Google credentials.
    expect(sdk.initializeFirestore).toHaveBeenCalledWith(sdk.apps[0], {
      preferRest: false,
    });
    forgetCloudAdmin();
    sdk.db.settings.mockImplementationOnce(() => {
      throw new Error('Firestore has already been initialized.');
    });
    expect(getCloudAdmin({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8089' })).not.toBeNull();
    expect(sdk.initializeApp).toHaveBeenCalledTimes(1);
  });

  it('verifies ID tokens without the revocation check and turns every failure into unauthenticated', async () => {
    const admin = getCloudAdmin({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8089' })!;
    sdk.verifyIdToken.mockResolvedValueOnce({ uid: 'user-1', email: 'x@example.com' });
    await expect(admin.verifyIdToken('token')).resolves.toEqual({ uid: 'user-1' });
    expect(sdk.verifyIdToken).toHaveBeenCalledWith('token');
    sdk.verifyIdToken.mockRejectedValueOnce(
      Object.assign(new Error('expired'), { code: 'auth/id-token-expired' }),
    );
    await expect(admin.verifyIdToken('old')).rejects.toMatchObject({
      code: 'unauthenticated',
      httpStatus: 401,
    });
  });
});
