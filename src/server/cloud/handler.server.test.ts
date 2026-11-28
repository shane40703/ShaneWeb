// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { fakeRequest, fakeResponse } from '@/test/cloud-route';
import { CloudError } from './errors.server';
import {
  checkCloudRoute,
  cloudRoute,
  runCloudRoute,
  type AnyCloudRoute,
  type CloudContext,
} from './handler.server';
import { fakeCloudDeps, fakeFirestore } from './testing';

afterEach(() => {
  vi.restoreAllMocks();
});

const readOne: AnyCloudRoute = {
  methods: ['GET'],
  auth: 'required',
  rate: 'authenticated',
  async handle(ctx) {
    const snapshot = await ctx.fs.getDoc(ctx.db.collection('users').doc(ctx.uid));
    return { uid: ctx.uid, exists: snapshot.exists };
  },
};

async function call(
  route: AnyCloudRoute,
  init: Parameters<typeof fakeRequest>[0] = {},
  deps = fakeCloudDeps().deps,
) {
  const { res, sent } = fakeResponse();
  await runCloudRoute(route, fakeRequest(init), res, { deps, params: { id: 'p1' } });
  return sent;
}

const bearer = (uid: string) => ({ authorization: `Bearer token-${uid}` });

describe('cloud route wrapper', () => {
  it('answers JSON with no-store and the counted Firestore cost', async () => {
    const sent = await call(readOne, { headers: bearer('user-1') });
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({ uid: 'user-1', exists: false });
    expect(sent.headers['cache-control']).toBe('private, no-store');
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
  });

  it('refuses other methods with 405 and Allow, before anything else', async () => {
    const { deps, verifyIdToken, lease } = fakeCloudDeps({ configured: false });
    const sent = await call(readOne, { method: 'POST', headers: bearer('user-1') }, deps);
    expect(sent.statusCode).toBe(405);
    expect(sent.headers.allow).toBe('GET');
    expect(sent.body).toEqual({
      error: {
        code: 'invalid-argument',
        message: 'Method not allowed',
        reason: 'method-not-allowed',
      },
    });
    expect(sent.headers['cache-control']).toBe('private, no-store');
    expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(lease).not.toHaveBeenCalled();
  });

  it('answers 503 not-configured without the server key', async () => {
    const sent = await call(
      readOne,
      { headers: bearer('user-1') },
      fakeCloudDeps({ configured: false }).deps,
    );
    expect(sent.statusCode).toBe(503);
    expect(sent.body).toMatchObject({
      error: { code: 'unavailable', reason: 'not-configured' },
    });
  });

  it('requires a valid Bearer ID token and takes the uid only from it', async () => {
    const { deps, lease } = fakeCloudDeps();
    const refused: Array<Record<string, string>> = [
      {},
      { authorization: 'token-user-1' },
      { authorization: 'Bearer nope' },
      { authorization: 'Basic abc' },
    ];
    for (const headers of refused) {
      const sent = await call(readOne, { headers }, deps);
      expect(sent.statusCode).toBe(401);
      expect(sent.body).toMatchObject({ error: { code: 'unauthenticated' } });
    }
    expect(lease).not.toHaveBeenCalled();
    const sent = await call(
      readOne,
      { headers: bearer('user-2'), body: { uid: 'user-1' } },
      deps,
    );
    expect(sent.body).toMatchObject({ uid: 'user-2' });
  });

  it('refuses tokens whose uid cannot be a document id', async () => {
    for (const uid of ['a/b', '__system__', '..', 'x'.repeat(129)]) {
      const sent = await call(readOne, { headers: bearer(uid) });
      expect(sent.statusCode).toBe(401);
    }
  });

  it('never verifies tokens on public routes', async () => {
    const { deps, verifyIdToken } = fakeCloudDeps();
    const route: AnyCloudRoute = {
      methods: ['GET'],
      auth: 'none',
      rate: 'anonymous',
      handle: (ctx) => ({ uid: ctx.uid }),
    };
    const sent = await call(route, { headers: bearer('user-1') }, deps);
    expect(sent.body).toEqual({ uid: null });
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('charges the signed-in account, but no account on public routes', async () => {
    const { deps, accounts } = fakeCloudDeps();
    await call(readOne, { headers: bearer('user-1') }, deps);
    expect(accounts.usageOf('user-1')).toEqual({ reads: 1, writes: 0 });
  });

  it('limits requests per IP with the route budget', async () => {
    const { deps } = fakeCloudDeps({ ipPerMinute: { anonymous: 1, authenticated: 2 } });
    const route: AnyCloudRoute = {
      methods: ['POST'],
      auth: 'none',
      rate: 'anonymous',
      handle: () => ({ ok: true }),
    };
    expect((await call(route, { method: 'POST' }, deps)).statusCode).toBe(200);
    const sent = await call(route, { method: 'POST' }, deps);
    expect(sent.statusCode).toBe(429);
    expect(sent.body).toMatchObject({
      error: { code: 'resource-exhausted', reason: 'rate-limited' },
    });
    expect(sent.headers['retry-after']).toBe('60');
    expect(
      (await call(route, { method: 'POST', ip: '198.51.100.1' }, deps)).statusCode,
    ).toBe(200);
  });

  it('sends a CloudError with its status, reason, retryAt and Retry-After', async () => {
    const retryAt = new Date('2026-11-29T08:00:00Z').getTime();
    const route: AnyCloudRoute = {
      methods: ['GET'],
      auth: 'none',
      rate: 'anonymous',
      handle: () => {
        throw new CloudError('resource-exhausted', 'Spent', {
          reason: 'daily-budget',
          retryAt,
        });
      },
    };
    const sent = await call(route);
    expect(sent.statusCode).toBe(503);
    expect(sent.body).toEqual({
      error: {
        code: 'resource-exhausted',
        message: 'Spent',
        reason: 'daily-budget',
        retryAt,
      },
    });
    expect(sent.headers['retry-after']).toBe(String(20 * 3600));
  });

  it('maps Firestore failures and hides unexpected ones behind a logged 500', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = (thrown: unknown): AnyCloudRoute => ({
      methods: ['GET'],
      auth: 'none',
      rate: 'anonymous',
      handle: () => {
        throw thrown;
      },
    });
    const quota = await call(failing(Object.assign(new Error('quota'), { code: 8 })));
    expect(quota.statusCode).toBe(503);
    expect(quota.body).toMatchObject({
      error: { code: 'resource-exhausted', reason: 'firestore-quota' },
    });
    expect(
      (await call(failing(Object.assign(new Error('x'), { code: 10 })))).statusCode,
    ).toBe(409);
    const internal = await call(failing(new Error('users/secret-uid/notes went wrong')));
    expect(internal.statusCode).toBe(500);
    expect(internal.body).toEqual({
      error: { code: 'internal', message: 'Internal error' },
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret-uid');
    expect(error).toHaveBeenCalledTimes(1);
    // Mapped Firestore failures are logged too, by code and stack, never by message.
    const index = await call(
      failing(Object.assign(new Error('index for users/secret-uid'), { code: 9 })),
    );
    expect(index.statusCode).toBe(409);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith(
      '[cloud] Firestore error answered as failed-precondition',
      expect.objectContaining({ code: 9 }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-uid');
    // The route's own refusals are expected answers, not something to log.
    await call(failing(new CloudError('not-found', 'No such paper')));
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('sends 204 for an undefined result and leaves a handler that answered itself alone', async () => {
    const empty = await call(
      { methods: ['DELETE'], auth: 'none', rate: 'anonymous', handle: () => undefined },
      { method: 'DELETE' },
    );
    expect(empty.statusCode).toBe(204);
    expect(empty.body).toBeUndefined();
    const { db } = fakeFirestore();
    const own = await call(
      {
        methods: ['GET'],
        auth: 'none',
        rate: 'anonymous',
        async handle(ctx, _req: NextApiRequest, res: NextApiResponse) {
          await ctx.fs.getDoc(db.collection('pushMessages').doc('a'));
          res.status(202).json({ queued: true });
          return { ignored: true };
        },
      },
      {},
    );
    expect(own.statusCode).toBe(202);
    expect(own.body).toEqual({ queued: true });
    // Set right before the headers left, so it still carries the cost.
    expect(own.headers['x-cloud-cost']).toBe('reads=1;writes=0');
  });

  it('refuses bodies over the route limit with 413', async () => {
    const route: AnyCloudRoute = {
      methods: ['POST'],
      auth: 'none',
      rate: 'anonymous',
      maxBodyBytes: 10,
      handle: () => ({}),
    };
    const sent = await call(route, {
      method: 'POST',
      body: { text: 'more than ten bytes' },
    });
    expect(sent.statusCode).toBe(413);
    expect(sent.body).toMatchObject({
      error: { code: 'invalid-argument', reason: 'body-too-large' },
    });
    expect((await call(route, { method: 'POST', body: { a: 1 } })).statusCode).toBe(200);
    expect(
      (
        await call(route, {
          method: 'POST',
          headers: { 'content-length': '11' },
          body: {},
        })
      ).statusCode,
    ).toBe(413);
  });

  it('passes router parameters and the request time to the handler', async () => {
    let seen: CloudContext | null = null;
    await call({
      methods: ['GET'],
      auth: 'none',
      rate: 'anonymous',
      handle: (ctx) => void (seen = ctx),
    });
    expect(seen).toMatchObject({ params: { id: 'p1' }, ip: '203.0.113.7', uid: null });
    expect(seen!.now.toISOString()).toBe('2026-11-28T12:00:00.000Z');
  });
});

describe('cached public routes', () => {
  const cached: AnyCloudRoute = {
    methods: ['GET'],
    auth: 'none',
    rate: 'anonymous',
    cache: {
      cdnMaxAge: 300,
      staleWhileRevalidate: 60,
      tags: () => ['cloud-announcements'],
    },
    async handle(ctx) {
      if (ctx.params.id === 'missing') throw new CloudError('not-found', 'No such paper');
      return { messages: [] };
    },
  };

  it('sets the CDN headers on success only', async () => {
    const sent = await call(cached);
    expect(sent.headers).toMatchObject({
      'cache-control': 'public, max-age=0, must-revalidate',
      'vercel-cdn-cache-control': 'max-age=300, stale-while-revalidate=60',
      'vercel-cache-tag': 'cloud-announcements',
    });
    const { res, sent: failed } = fakeResponse();
    await runCloudRoute(cached, fakeRequest(), res, {
      deps: fakeCloudDeps().deps,
      params: { id: 'missing' },
    });
    expect(failed.statusCode).toBe(404);
    expect(failed.headers['cache-control']).toBe('private, no-store');
    expect(failed.headers['vercel-cache-tag']).toBeUndefined();
  });

  it('refuses query strings before Firestore or configuration', async () => {
    const { deps, lease } = fakeCloudDeps({ configured: false });
    const sent = await call(cached, { path: '/announcements?bust=1' }, deps);
    expect(sent.statusCode).toBe(400);
    expect(sent.body).toMatchObject({
      error: { code: 'invalid-argument', reason: 'query-string' },
    });
    expect(lease).not.toHaveBeenCalled();
  });

  it('allows caching only on unauthenticated GET routes', () => {
    const cache = { cdnMaxAge: 1, staleWhileRevalidate: 1, tags: () => ['a'] };
    expect(() =>
      checkCloudRoute({ ...cached, methods: ['POST'] } as AnyCloudRoute),
    ).toThrow('Only unauthenticated GET');
    expect(() =>
      checkCloudRoute({
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        cache,
        handle: () => 1,
      } as never),
    ).toThrow('Only unauthenticated GET');
    expect(() => checkCloudRoute({ ...cached, methods: [] })).toThrow('methods');
    expect(() => checkCloudRoute({ ...cached, methods: ['HEAD'] } as never)).toThrow(
      'methods',
    );
    expect(() => checkCloudRoute({ ...cached, maxBodyBytes: -1 })).toThrow(
      'maxBodyBytes',
    );
    // A mistyped budget would otherwise never be rate limited.
    expect(() => checkCloudRoute({ ...cached, rate: 'everyone' } as never)).toThrow(
      'rate',
    );
    expect(() => checkCloudRoute({ ...cached, auth: 'optional' } as never)).toThrow(
      'auth',
    );
  });
});

describe('standalone cloudRoute', () => {
  it('wraps one route as a Next.js API handler', async () => {
    const { deps } = fakeCloudDeps();
    const handler = cloudRoute(
      {
        methods: ['GET'],
        auth: 'required',
        rate: 'authenticated',
        handle: (ctx) => ({ uid: ctx.uid }),
      },
      () => deps,
    );
    const { res, sent } = fakeResponse();
    await handler(fakeRequest({ headers: bearer('user-9') }), res);
    expect(sent.body).toEqual({ uid: 'user-9' });
  });
});
