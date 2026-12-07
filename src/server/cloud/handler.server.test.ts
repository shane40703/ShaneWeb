// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { fakeRequest, fakeResponse } from '@/test/cloud-route';
import { PublicAnswerCache } from './cdn.server';
import { nextUsageReset } from './day.server';
import { CloudError } from './errors.server';
import {
  checkCloudRoute,
  cloudRoute,
  runCloudRoute,
  type AnyCloudRoute,
  type CloudContext,
} from './handler.server';
import { AccountMeter } from './limits.server';
import { fakeCloudDeps, fakeFirestore } from './testing';
import { UsageLedger, type LeaseResult, type Usage } from './usage-ledger.server';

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

  it('answers a lease Firestore refused for its own quota as that quota, with the reset', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, lease } = fakeCloudDeps();
    // Spark's free reads spent for the day: the usage ledger cannot read either.
    lease.mockRejectedValueOnce(Object.assign(new Error('quota'), { code: 8 }));
    const sent = await call(readOne, { headers: bearer('user-1') }, deps);
    expect(sent.statusCode).toBe(503);
    expect(sent.body).toMatchObject({
      error: {
        code: 'resource-exhausted',
        reason: 'firestore-quota',
        retryAt: new Date('2026-11-29T08:00:00Z').getTime(),
      },
    });
    expect(sent.headers['retry-after']).toBe(String(20 * 3600));
    expect(error).toHaveBeenCalledWith(
      '[cloud] usage ledger lease failed',
      expect.objectContaining({ code: 8 }),
    );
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
    // Firestore's own quota resets at Pacific midnight, as the usage day does.
    const reset = nextUsageReset(new Date('2026-11-28T12:00:00Z')).getTime();
    expect(quota.body).toMatchObject({
      error: { code: 'resource-exhausted', reason: 'firestore-quota', retryAt: reset },
    });
    expect(Number(quota.headers['retry-after'])).toBeGreaterThan(0);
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

describe('requests without an account', () => {
  const readPublic: AnyCloudRoute = {
    methods: ['GET'],
    auth: 'none',
    rate: 'anonymous',
    async handle(ctx) {
      await ctx.fs.getDoc(ctx.db.collection('pushMessages').doc('m1'));
      return { ok: true };
    },
  };

  function anonymousDeps(addressLimit: Usage = { reads: 2, writes: 0 }) {
    const base = fakeCloudDeps();
    const anonymousLease = vi.fn(
      async (_day: string, want: Usage): Promise<LeaseResult> => ({
        granted: want,
        limits: { reads: 100, writes: 10 },
        paused: false,
      }),
    );
    const anonymous = new UsageLedger(
      { lease: anonymousLease },
      { defaults: { reads: 100, writes: 10 }, scope: 'anonymous' },
    );
    const addresses = new AccountMeter(addressLimit, {
      now: () => new Date('2026-11-28T12:00:00Z'),
      reason: 'ip-daily-limit',
    });
    const deps = { ...base.deps, anonymousLedger: () => anonymous, addresses };
    return { ...base, deps, anonymousLease, addresses };
  }

  it("spend the anonymous pool and their address's allowance, never an account's", async () => {
    const { deps, lease, anonymousLease, addresses, accounts } = anonymousDeps();
    const sent = await call(readPublic, { ip: '2001:db8:1:2::7' }, deps);
    expect(sent.statusCode).toBe(200);
    expect(anonymousLease).toHaveBeenCalledTimes(1);
    expect(lease).not.toHaveBeenCalled();
    expect(addresses.usageOf('ip 2001:db8:1:2::/64')).toEqual({ reads: 1, writes: 0 });

    // A signed-in request still leases from all of the budget and charges the account.
    expect((await call(readOne, { headers: bearer('user-1') }, deps)).statusCode).toBe(
      200,
    );
    expect(lease).toHaveBeenCalledTimes(1);
    expect(accounts.usageOf('user-1')).toEqual({ reads: 1, writes: 0 });
  });

  it("stop at their address's daily allowance", async () => {
    const { deps } = anonymousDeps({ reads: 1, writes: 0 });
    expect((await call(readPublic, {}, deps)).statusCode).toBe(200);
    const refused = await call(readPublic, {}, deps);
    expect(refused.statusCode).toBe(429);
    expect(refused.body).toMatchObject({
      error: { code: 'resource-exhausted', reason: 'ip-daily-limit' },
    });
    // Another address has its own.
    expect((await call(readPublic, { ip: '198.51.100.9' }, deps)).statusCode).toBe(200);
  });
});

describe("this instance's copies of public answers", () => {
  function keptDeps(start = '2026-11-28T12:00:00Z') {
    let now = new Date(start).getTime();
    const base = fakeCloudDeps({ now: () => new Date(now) });
    const publicAnswers = new PublicAnswerCache();
    return {
      ...base,
      deps: { ...base.deps, publicAnswers },
      publicAnswers,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  const paper = (
    handle: () => unknown,
    copySeconds: number | null = 15,
  ): AnyCloudRoute => ({
    methods: ['GET'],
    auth: 'none',
    rate: 'anonymous',
    cache: {
      cdnMaxAge: 60,
      staleWhileRevalidate: 300,
      ...(copySeconds === null ? {} : { copySeconds }),
      tags: () => ['cloud-paper-law-114'],
    },
    async handle(ctx) {
      await ctx.fs.getDoc(ctx.db.collection('discussionPosts').doc('p1'));
      return handle();
    },
  });

  async function get(route: AnyCloudRoute, deps: ReturnType<typeof keptDeps>['deps']) {
    const { res, sent } = fakeResponse();
    await runCloudRoute(route, fakeRequest({ path: '/discussions/paper/law/114' }), res, {
      deps,
      path: ['discussions', 'paper', 'law', '114'],
    });
    return sent;
  }

  it('answer again from the copy for 15 s at most, with no Firestore read', async () => {
    const { deps, advance, publicAnswers } = keptDeps();
    let version = 0;
    const handle = vi.fn(() => ({ version: (version += 1) }));
    const route = paper(handle);
    const first = await get(route, deps);
    expect(first.body).toEqual({ version: 1 });
    expect(first.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    expect(first.headers['vercel-cdn-cache-control']).toBe(
      'max-age=60, stale-while-revalidate=300',
    );

    advance(5_000);
    const again = await get(route, deps);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(again.statusCode).toBe(200);
    expect(again.body).toEqual({ version: 1 });
    expect(again.headers['x-cloud-cost']).toBe('reads=0;writes=0');
    expect(again.headers['content-type']).toBe('application/json; charset=utf-8');
    // The CDN may keep it only as long as the copy lives: a purge another instance made can
    // be undone by this copy for 15 s at most.
    expect(again.headers['vercel-cdn-cache-control']).toBe(
      'max-age=10, stale-while-revalidate=300',
    );
    expect(again.headers['vercel-cache-tag']).toBe('cloud-paper-law-114');

    advance(10_000);
    expect((await get(route, deps)).body).toEqual({ version: 2 });
    expect(handle).toHaveBeenCalledTimes(2);

    // A write on this instance drops the copies it changed.
    publicAnswers.forget(['cloud-paper-law-114']);
    expect((await get(route, deps)).body).toEqual({ version: 3 });
  });

  it('charges one database read when multiple requests miss the same public page together', async () => {
    const { deps } = keptDeps();
    const release = Promise.withResolvers<void>();
    const handle = vi.fn(async () => {
      await release.promise;
      return { version: 1 };
    });
    const route = paper(handle);
    const reads = Array.from({ length: 6 }, () => get(route, deps));
    release.resolve();
    const answers = await Promise.all(reads);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(answers.map((answer) => answer.body)).toEqual(Array(6).fill({ version: 1 }));
    expect(answers.map((answer) => answer.headers['x-cloud-cost'])).toEqual([
      'reads=1;writes=0', ...Array(5).fill('reads=0;writes=0'),
    ]);
  });

  it('prevents an in-flight page from repopulating either cache after a write', async () => {
    const { deps, publicAnswers } = keptDeps();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const old = get(paper(async () => {
      started.resolve();
      await release.promise;
      return { version: 1 };
    }), deps);
    await started.promise;
    const refreshed = vi.fn(() => ({ version: 2 }));
    const fresh = paper(refreshed);
    const waiting = Promise.all(Array.from({ length: 5 }, () => get(fresh, deps)));
    publicAnswers.forget(['cloud-paper-law-114']);
    expect((await waiting).map((response) => response.body)).toEqual(Array(5).fill({ version: 2 }));
    expect(refreshed).toHaveBeenCalledTimes(1);
    release.resolve();
    expect((await old).headers['cache-control']).toBe('private, no-store');
    expect((await get(fresh, deps)).body).toEqual({ version: 2 });
  });

  it('shares a missing page only with current waiters and retries on the next visit', async () => {
    const { deps, publicAnswers } = keptDeps();
    const missing = vi.fn(() => { throw new CloudError('not-found', 'No such post'); });
    const route = paper(missing);
    const answers = await Promise.all([get(route, deps), get(route, deps)]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([404, 404]);
    expect(answers.map((answer) => answer.headers['x-cloud-cost'])).toEqual([
      'reads=1;writes=0', 'reads=0;writes=0',
    ]);
    expect(publicAnswers.size).toBe(0);
    await get(route, deps);
    expect(missing).toHaveBeenCalledTimes(2);
  });

  it('allows another waiting request to load after the first one fails', async () => {
    const { deps } = keptDeps();
    const first = get(paper(() => {
      throw new CloudError('resource-exhausted', 'Daily limit', { httpStatus: 429 });
    }), deps);
    const next = get(paper(() => ({ ok: true })), deps);
    expect((await first).statusCode).toBe(429);
    expect((await next).body).toEqual({ ok: true });
  });

  it('keep an answer no purge changes for its whole CDN life', async () => {
    const { deps, advance } = keptDeps();
    let version = 0;
    const route = paper(() => ({ version: (version += 1) }), null);
    await get(route, deps);
    advance(50_000);
    const again = await get(route, deps);
    expect(again.body).toEqual({ version: 1 });
    expect(again.headers['vercel-cdn-cache-control']).toBe(
      'max-age=10, stale-while-revalidate=300',
    );
    advance(10_000);
    expect((await get(route, deps)).body).toEqual({ version: 2 });
  });

  it('keep no error, and nothing for an address the router did not match', async () => {
    const { deps, publicAnswers } = keptDeps();
    const failing = paper(() => {
      throw new CloudError('not-found', 'No such paper');
    });
    expect((await get(failing, deps)).statusCode).toBe(404);
    expect(publicAnswers.size).toBe(0);
    const { res } = fakeResponse();
    await runCloudRoute(
      paper(() => ({ ok: true })),
      fakeRequest(),
      res,
      { deps },
    );
    expect(publicAnswers.size).toBe(0);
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
