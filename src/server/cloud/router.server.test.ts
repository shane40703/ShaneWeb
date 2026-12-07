// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { fakeRequest, fakeResponse } from '@/test/cloud-route';
import { announcementRoutes } from './announcements.server';
import { discussionRoutes } from './discussions.server';
import type { AnyCloudRoute } from './handler.server';
import { createCloudRouter, type CloudRouteTable } from './router.server';
import { syncRoutes } from './sync.server';
import { fakeCloudDeps } from './testing';

const echo = (
  name: string,
  methods: AnyCloudRoute['methods'] = ['GET'],
): AnyCloudRoute => ({
  methods,
  auth: 'none',
  rate: 'anonymous',
  handle: (ctx, req) => ({ name, method: req.method, params: ctx.params }),
});

const table: CloudRouteTable = [
  { path: '/discussions/posts/:postId', route: echo('post', ['PATCH', 'DELETE']) },
  { path: '/discussions/posts/:postId/like', route: echo('like-put', ['PUT']) },
  { path: '/discussions/posts/:postId/like', route: echo('like-delete', ['DELETE']) },
  { path: '/discussions/posts/new', route: echo('new', ['PATCH']) },
  { path: '/announcements', route: echo('list') },
];

async function send(method: string, path: string) {
  const router = createCloudRouter([table], { deps: () => fakeCloudDeps().deps });
  const { res, sent } = fakeResponse();
  await router(fakeRequest({ method, path }), res);
  return sent;
}

describe('cloud router', () => {
  it('dispatches by method and path, with path parameters', async () => {
    expect((await send('PATCH', '/discussions/posts/abc')).body).toEqual({
      name: 'post',
      method: 'PATCH',
      params: { postId: 'abc' },
    });
    expect((await send('PUT', '/discussions/posts/abc/like')).body).toMatchObject({
      name: 'like-put',
    });
    expect((await send('DELETE', '/discussions/posts/abc/like')).body).toMatchObject({
      name: 'like-delete',
    });
    expect((await send('GET', '/announcements')).body).toMatchObject({
      name: 'list',
      params: {},
    });
  });

  it('prefers literal segments over parameters', async () => {
    expect((await send('PATCH', '/discussions/posts/new')).body).toMatchObject({
      name: 'new',
      params: {},
    });
    // A method only the parameter route has still reaches it.
    expect((await send('DELETE', '/discussions/posts/new')).body).toMatchObject({
      name: 'post',
      params: { postId: 'new' },
    });
  });

  it('answers 405 with every method the path allows', async () => {
    const sent = await send('GET', '/discussions/posts/abc/like');
    expect(sent.statusCode).toBe(405);
    expect(sent.headers.allow).toBe('PUT, DELETE');
    expect(sent.headers['cache-control']).toBe('private, no-store');
    expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
    expect(sent.body).toMatchObject({
      error: { code: 'invalid-argument', reason: 'method-not-allowed' },
    });
  });

  it('answers 404 JSON for paths nobody serves', async () => {
    for (const path of ['/nothing', '/', '/announcements/extra', '/discussions/posts']) {
      const sent = await send('GET', path);
      expect(sent.statusCode).toBe(404);
      expect(sent.body).toMatchObject({
        error: { code: 'not-found', reason: 'no-route' },
      });
      expect(sent.headers['x-cloud-cost']).toBe('reads=0;writes=0');
    }
  });

  it('refuses other spellings of a cached address before Firestore, after Next normalised them away', async () => {
    const { deps, lease } = fakeCloudDeps();
    const reads = vi.fn(() => ({ subject: 'law', year: '114' }));
    const router = createCloudRouter(
      [
        [
          {
            path: '/discussions/paper/:subject/:year',
            route: {
              methods: ['GET'],
              auth: 'none',
              rate: 'anonymous',
              cache: {
                cdnMaxAge: 60,
                staleWhileRevalidate: 300,
                tags: () => ['cloud-x'],
              },
              handle: reads,
            },
          },
        ],
      ],
      { deps: () => deps },
    );
    const get = async (path: string) => {
      const request = fakeRequest({ path });
      const { res, sent } = fakeResponse();
      await router(request, res);
      return { url: request.url, sent };
    };

    const plain = await get('/discussions/paper/law/114');
    expect(plain.sent.statusCode).toBe(200);
    expect(plain.sent.headers['vercel-cache-tag']).toBe('cloud-x');
    expect(reads).toHaveBeenCalledTimes(1);

    for (const query of ['?nxtPbust=1', '?nxtIx=1', '?nextInternalLocale=x', '?']) {
      const { url, sent } = await get(`/discussions/paper/law/114${query}`);
      // Next has already dropped these from req.url; only the URL as received shows them.
      expect(url, query).toBe('/api/cloud/discussions/paper/law/114');
      expect(sent.statusCode, query).toBe(400);
      expect(sent.body).toMatchObject({ error: { reason: 'query-string' } });
      expect(sent.headers['cache-control']).toBe('private, no-store');
    }
    expect((await get('/discussions/paper/law/114?x=1')).sent.statusCode).toBe(400);
    for (const path of ['/%64iscussions/paper/law/114', '/discussions/./paper/law/114']) {
      const { sent } = await get(path);
      expect(sent.statusCode, path).toBe(400);
      expect(sent.body).toMatchObject({ error: { reason: 'non-canonical-path' } });
    }
    expect(reads).toHaveBeenCalledTimes(1);
    expect(lease).not.toHaveBeenCalled();
  });

  it('refuses broken tables when it is built', () => {
    expect(() =>
      createCloudRouter([
        [
          { path: '/a/:id', route: echo('one') },
          { path: '/a/:other', route: echo('two') },
        ],
      ]),
    ).toThrow('Two cloud routes answer GET');
    expect(() => createCloudRouter([[{ path: 'no-slash', route: echo('x') }]])).toThrow(
      'Invalid cloud route path',
    );
    expect(() => createCloudRouter([[{ path: '/a/:id/:id', route: echo('x') }]])).toThrow(
      'Repeated parameter',
    );
    expect(() => createCloudRouter([[{ path: '/a', route: echo('x', []) }]])).toThrow(
      'methods',
    );
  });

  it('registers the announcement, discussion and sync routes', () => {
    expect(
      announcementRoutes.map(({ path, route }) => `${route.methods.join(',')} ${path}`),
    ).toEqual([
      'GET /announcements',
      'GET /announcements/test',
      'POST /announcements/receipt',
    ]);
    expect(
      discussionRoutes.map(({ path, route }) => `${route.methods.join(',')} ${path}`),
    ).toEqual([
      'GET /discussions/paper/:subject/:year',
      'GET /discussions/paper/:subject/:year/markers/:cursor',
      'GET /discussions/question/:questionId/posts',
      'GET /discussions/question/:questionId/posts/page/:cursor',
      'GET /discussions/question/:questionId/reactions',
      'GET /discussions/question/:questionId/posts/:postId/reactions',
      'GET /discussions/question/:questionId/posts/:postId/reactions/:cursor',
      'POST /discussions/my-reports',
      'POST /discussions/posts',
      'POST /discussions/share',
      'PATCH,DELETE /discussions/posts/:postId',
      'POST /discussions/posts/:postId/replies',
      'DELETE /discussions/posts/:postId/replies/:replyId',
      'PUT,DELETE /discussions/posts/:postId/like',
      'PUT /discussions/posts/:postId/report',
    ]);
    expect(
      syncRoutes.map(({ path, route }) => `${route.methods.join(',')} ${path}`),
    ).toEqual(['GET /sync/marker']);
  });
});
