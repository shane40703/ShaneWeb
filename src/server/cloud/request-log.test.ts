// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { fakeRequest, fakeResponse, type FakeRequestInit } from '@/test/cloud-route';
import { PublicAnswerCache } from './cdn.server';
import { CloudError } from './errors.server';
import { runCloudRoute, type AnyCloudRoute, type CloudDeps } from './handler.server';
import { createCloudRouter } from './router.server';
import { fakeCloudDeps } from './testing';

/**
 * The line runCloudRoute logs for every request it handles, which the owner reads in Vercel's
 * logs to see what each route costs: its fields, and what it never holds.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

type Line = Record<string, unknown>;

/** The request lines `run` logged, parsed, and everything console.info got, as text. */
async function logsOf(run: () => Promise<unknown>) {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  await run();
  const calls = [...info.mock.calls];
  info.mockRestore();
  // One prefix and one JSON object per line, so a search finds every field.
  for (const call of calls) {
    expect(call).toEqual(['[cloud] request', expect.any(String)]);
  }
  return {
    lines: calls.map(([, json]) => JSON.parse(String(json)) as Line),
    text: JSON.stringify(calls),
  };
}

const UID = 'uid-secret-7';
const IP = '198.51.100.23';
const NO_OPS = { reads: 0, writes: 0, deletes: 0, attempts: 0, counts: 0 };

/** Reads a document named by the path, then writes it: one read and one write. */
const save: AnyCloudRoute = {
  methods: ['POST'],
  auth: 'required',
  rate: 'authenticated',
  async handle(ctx) {
    const ref = ctx.db
      .collection('users')
      .doc(ctx.uid)
      .collection('things')
      .doc(ctx.params.thingId);
    await ctx.fs.getDoc(ref);
    await ctx.fs.set(ref, { saved: true });
    return { ok: true };
  },
};

function routed(route: AnyCloudRoute, deps: CloudDeps) {
  const router = createCloudRouter([[{ path: '/things/:thingId', route }]], {
    deps: () => deps,
  });
  return async (init: FakeRequestInit) => {
    const { res, sent } = fakeResponse();
    await router(fakeRequest(init), res);
    return sent;
  };
}

const signedIn = { authorization: `Bearer token-${UID}` };

describe('the request log', () => {
  it('logs a success with its route pattern, status, time, units, Firestore operations and leases', async () => {
    const send = routed(save, fakeCloudDeps().deps);
    const post = { method: 'POST', path: '/things/thing-42', headers: signedIn, ip: IP };
    const sent: Array<Awaited<ReturnType<typeof send>>> = [];
    const { lines, text } = await logsOf(async () => {
      sent.push(await send(post), await send(post));
    });
    expect(sent.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(lines).toEqual([
      {
        route: 'POST /things/:thingId',
        status: 200,
        ms: expect.any(Number),
        source: 'handler',
        units: { reads: 1, writes: 1 },
        ops: { ...NO_OPS, reads: 1, writes: 1 },
        // This instance's first lease of the day, for the read; the write needs one of its
        // own. The second request is served from the pool.
        leases: ['new', 'renewal'],
      },
      expect.objectContaining({ leases: [] }),
    ]);
    // The units are what X-Cloud-Cost says.
    expect(sent[0].headers['x-cloud-cost']).toBe('reads=1;writes=1');
    expect(lines[0].ms).toBeGreaterThanOrEqual(0);
    // Never the account, the token, the address or the document the path named.
    for (const secret of [UID, IP, 'thing-42', 'Bearer'])
      expect(text).not.toContain(secret);
  });

  it('logs refusals before any work, errors and answers the handler sent itself', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = fakeCloudDeps({ ipPerMinute: { anonymous: 1, authenticated: 600 } });
    const failing = (thrown: unknown): AnyCloudRoute => ({
      methods: ['POST'],
      auth: 'none',
      rate: 'authenticated',
      handle: () => {
        throw thrown;
      },
    });
    const { lines, text } = await logsOf(async () => {
      await routed(save, deps)({ method: 'POST', path: '/things/thing-42', ip: IP });
      await routed(
        failing(new CloudError('not-found', 'No such thing')),
        deps,
      )({
        method: 'POST',
        path: '/things/thing-42',
      });
      await routed(
        failing(new Error(`users/${UID} broke`)),
        deps,
      )({
        method: 'POST',
        path: '/things/thing-42',
      });
      await routed(
        {
          methods: ['GET'],
          auth: 'none',
          rate: 'anonymous',
          handle: (_ctx, _req: NextApiRequest, res: NextApiResponse) => {
            res.status(202).json({ queued: true });
          },
        },
        deps,
      )({ path: '/things/thing-42' });
      // Over this address's minute: refused before anything else.
      await routed(failing(new Error('never runs')), {
        ...deps,
        ips: fakeCloudDeps({ ipPerMinute: { anonymous: 0, authenticated: 0 } }).deps.ips,
      })({ method: 'POST', path: '/things/thing-42' });
    });
    const empty = { units: { reads: 0, writes: 0 }, ops: NO_OPS, leases: [] };
    expect(lines).toEqual([
      expect.objectContaining({ status: 401, source: 'none', ...empty }),
      expect.objectContaining({ status: 404, source: 'handler', ...empty }),
      expect.objectContaining({ status: 500, source: 'handler', ...empty }),
      expect.objectContaining({ route: 'GET /things/:thingId', status: 202 }),
      expect.objectContaining({ status: 429, source: 'none', ...empty }),
    ]);
    expect(lines.every((line) => line.route !== undefined)).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    expect(text).not.toContain(UID);
  });

  it('names a method no route has without its text, and a route without a pattern as standalone', async () => {
    const { lines } = await logsOf(async () => {
      const { res } = fakeResponse();
      await runCloudRoute(save, fakeRequest({ method: 'BREW', headers: signedIn }), res, {
        deps: fakeCloudDeps().deps,
      });
    });
    expect(lines).toEqual([
      expect.objectContaining({ route: 'OTHER (standalone)', status: 405 }),
    ]);
  });

  it('adds the fields a route logs, never over its own', async () => {
    const route: AnyCloudRoute = {
      methods: ['POST'],
      auth: 'none',
      rate: 'anonymous',
      handle(ctx) {
        ctx.log({ mode: 'all', page: 'first' });
        ctx.log({ reason: 'no-checkpoint', status: 999, units: 'none', gapMs: 12 });
        return {};
      },
    };
    const { lines } = await logsOf(() =>
      routed(route, fakeCloudDeps().deps)({ method: 'POST', path: '/things/x' }),
    );
    expect(lines).toEqual([
      expect.objectContaining({
        status: 200,
        units: { reads: 0, writes: 0 },
        mode: 'all',
        page: 'first',
        reason: 'no-checkpoint',
        gapMs: 12,
      }),
    ]);
  });
});

describe("the request log of this instance's copies", () => {
  const PATTERN = '/discussions/paper/:subject/:year';

  const paper = (handle: () => unknown): AnyCloudRoute => ({
    methods: ['GET'],
    auth: 'none',
    rate: 'anonymous',
    cache: {
      cdnMaxAge: 60,
      staleWhileRevalidate: 300,
      copySeconds: 15,
      tags: () => ['cloud-paper-law-114'],
    },
    async handle(ctx) {
      await ctx.fs.getDoc(ctx.db.collection('discussionPosts').doc('p1'));
      return handle();
    },
  });

  function copyDeps() {
    const base = fakeCloudDeps();
    return { ...base.deps, publicAnswers: new PublicAnswerCache() };
  }

  async function get(route: AnyCloudRoute, deps: CloudDeps) {
    const { res, sent } = fakeResponse();
    await runCloudRoute(route, fakeRequest({ path: '/discussions/paper/law/114' }), res, {
      deps,
      path: ['discussions', 'paper', 'law', '114'],
      pattern: PATTERN,
    });
    return sent;
  }

  it('says an answer came from the copy, at no cost', async () => {
    const deps = copyDeps();
    const route = paper(() => ({ version: 1 }));
    const { lines } = await logsOf(async () => {
      await get(route, deps);
      expect((await get(route, deps)).headers['x-cloud-cost']).toBe('reads=0;writes=0');
    });
    expect(lines).toEqual([
      expect.objectContaining({
        route: `GET ${PATTERN}`,
        source: 'handler',
        units: { reads: 1, writes: 0 },
      }),
      expect.objectContaining({
        route: `GET ${PATTERN}`,
        status: 200,
        source: 'kept',
        units: { reads: 0, writes: 0 },
        ops: NO_OPS,
        leases: [],
      }),
    ]);
  });

  it("says which requests joined another request's fill, its answer or its failure", async () => {
    const deps = copyDeps();
    const release = Promise.withResolvers<void>();
    const slow = paper(async () => {
      await release.promise;
      return { version: 1 };
    });
    const { lines } = await logsOf(async () => {
      const answers = Array.from({ length: 3 }, () => get(slow, deps));
      release.resolve();
      expect((await Promise.all(answers)).map((answer) => answer.statusCode)).toEqual([
        200, 200, 200,
      ]);
    });
    expect(lines.map((line) => [line.source, line.units])).toEqual([
      ['handler', { reads: 1, writes: 0 }],
      ['joined', { reads: 0, writes: 0 }],
      ['joined', { reads: 0, writes: 0 }],
    ]);

    const missing = paper(() => {
      throw new CloudError('not-found', 'No such paper');
    });
    const failed = await logsOf(async () => {
      const fresh = copyDeps();
      await Promise.all([get(missing, fresh), get(missing, fresh)]);
    });
    expect(failed.lines.map((line) => [line.status, line.source, line.units])).toEqual([
      [404, 'handler', { reads: 1, writes: 0 }],
      [404, 'joined', { reads: 0, writes: 0 }],
    ]);
  });
});
