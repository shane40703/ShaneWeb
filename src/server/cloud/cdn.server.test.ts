// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addRequestMeta } from 'next/dist/server/request-meta';

const vercel = vi.hoisted(() => ({ invalidateByTag: vi.fn() }));
vi.mock('@vercel/functions', () => vercel);

import {
  invalidateTags,
  PublicAnswerCache,
  publicAnswers,
  rejectCacheBypass,
  setNoStore,
  setPublicCache,
} from './cdn.server';

function headers() {
  const values = new Map<string, unknown>();
  return {
    values,
    setHeader: (name: string, value: unknown) => values.set(name, value),
    removeHeader: (name: string) => values.delete(name),
  };
}

beforeEach(() => {
  vercel.invalidateByTag.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('CDN cache headers', () => {
  it('lets the CDN keep a tagged copy while browsers always revalidate', () => {
    const response = headers();
    setPublicCache(response as never, {
      tags: ['cloud-announcements', 'cloud-paper-law-114'],
      cdnMaxAge: 300,
      staleWhileRevalidate: 60,
    });
    expect(Object.fromEntries(response.values)).toEqual({
      'Cache-Control': 'public, max-age=0, must-revalidate',
      'Vercel-CDN-Cache-Control': 'max-age=300, stale-while-revalidate=60',
      'Vercel-Cache-Tag': 'cloud-announcements,cloud-paper-law-114',
    });
  });

  it('refuses tags the CDN cannot match exactly', () => {
    for (const tags of [[], ['Upper'], ['a,b'], ['with space'], ['x'.repeat(257)]]) {
      expect(() =>
        setPublicCache(headers() as never, {
          tags,
          cdnMaxAge: 1,
          staleWhileRevalidate: 1,
        }),
      ).toThrow();
    }
    expect(() =>
      setPublicCache(headers() as never, {
        tags: ['ok'],
        cdnMaxAge: -1,
        staleWhileRevalidate: 1,
      }),
    ).toThrow('cdnMaxAge');
  });

  it('makes a response private and uncached, dropping any CDN headers set before', () => {
    const response = headers();
    setPublicCache(response as never, {
      tags: ['a'],
      cdnMaxAge: 1,
      staleWhileRevalidate: 1,
    });
    setNoStore(response as never);
    expect(Object.fromEntries(response.values)).toEqual({
      'Cache-Control': 'private, no-store',
    });
  });
});

describe('one spelling per cached address', () => {
  const PAPER = ['discussions', 'paper', 'law', '114'];
  const HOST = 'https://exam-tw.vercel.app';

  /** req.url after Next's normalisation, with the URL as received kept as initURL. */
  function received(url: string, initURL?: string) {
    const request = { url };
    if (initURL !== undefined) addRequestMeta(request as never, 'initURL', initURL);
    return request;
  }

  function reason(request: { url: string }, path: readonly string[] | null = PAPER) {
    try {
      rejectCacheBypass(request, path);
      return null;
    } catch (error) {
      expect(error).toMatchObject({ code: 'invalid-argument', httpStatus: 400 });
      return (error as { reason?: string }).reason;
    }
  }

  it('accepts the plain address, also as the platform routes it to the catch-all', () => {
    const plain = '/api/cloud/discussions/paper/law/114';
    expect(reason(received(plain))).toBeNull();
    expect(reason(received(plain, `${HOST}${plain}`))).toBeNull();
    for (const initURL of [
      `${HOST}${plain}?nxtPpath=discussions/paper/law/114`,
      `${HOST}/api/cloud/[...path]?nxtPpath=discussions%2Fpaper%2Flaw%2F114`,
      `${HOST}/api/cloud/%5B...path%5D?nxtPpath=discussions%2fpaper%2flaw%2f114`,
    ]) {
      expect(reason(received(plain, initURL)), initURL).toBeNull();
    }
  });

  it('refuses any other query, even one Next already removed from req.url', () => {
    const plain = '/api/cloud/discussions/paper/law/114';
    for (const query of [
      '?',
      '?x=1',
      '?nxtPbust=1',
      '?nxtIbust=1',
      '?nextInternalLocale=zz',
      '?path=discussions/paper/law/114',
      '?nxtPpath=discussions/paper/law/115',
      '?nxtPpath=discussions/paper/law/11%34',
      '?nxtPpath=discussions/paper/law/114&nxtPpath=discussions/paper/law/114',
      '?nxtPpath=discussions/paper/law/114&bust=1',
    ]) {
      expect(reason(received(plain, `${HOST}${plain}${query}`)), query).toBe(
        'query-string',
      );
    }
    expect(reason(received(`${plain}?x=1`))).toBe('query-string');
  });

  it('refuses encoded or otherwise different spellings of the path', () => {
    const plain = '/api/cloud/discussions/paper/law/114';
    for (const initURL of [
      '/api/cloud/discussions/paper/law/%31%31%34',
      '/api/cloud/%64iscussions/paper/law/114',
      '/api/cloud/discussions/./paper/law/114',
      '/api/cloud/discussions/paper/law/114/',
      '/api/cloud/[...path]',
    ]) {
      expect(reason(received(plain, `${HOST}${initURL}`)), initURL).toBe(
        'non-canonical-path',
      );
    }
    expect(reason(received('/api/cloud/discussions/paper/law/%31%31%34'))).toBe(
      'non-canonical-path',
    );
    // A segment that needs encoding has no single spelling.
    expect(reason(received(plain), ['discussions', 'paper', 'law', '11 4'])).toBe(
      'non-canonical-path',
    );
  });

  it('refuses encoded paths and every query when the matched path is unknown', () => {
    expect(reason(received('/api/cloud/announcements'), null)).toBeNull();
    expect(reason(received('/api/cloud/%61nnouncements'), null)).toBe(
      'non-canonical-path',
    );
    expect(
      reason(
        received(
          '/api/cloud/announcements',
          `${HOST}/api/cloud/announcements?nxtPpath=a`,
        ),
        null,
      ),
    ).toBe('query-string');
  });
});

describe("an instance's copies of public answers", () => {
  const answer = (body: string, tags = ['cloud-paper-law-114'], expiresAt = 60_000) => ({
    body,
    tags,
    expiresAt,
  });

  it('keeps an answer until its CDN copy expires', () => {
    const kept = new PublicAnswerCache();
    kept.set('discussions/paper/law/114', answer('{"posts":[]}'));
    expect(kept.get('discussions/paper/law/114', 59_999)?.body).toBe('{"posts":[]}');
    expect(kept.get('discussions/paper/law/114', 60_000)).toBeNull();
    expect(kept.size).toBe(0);
  });

  it('stays within its bytes, dropping the oldest first, and keeps no oversized answer', () => {
    const kept = new PublicAnswerCache(25);
    kept.set('a', answer('x'.repeat(10)));
    kept.set('b', answer('x'.repeat(10)));
    kept.set('c', answer('x'.repeat(10)));
    expect([kept.get('a', 0), kept.get('b', 0), kept.get('c', 0)].map(Boolean)).toEqual([
      false,
      true,
      true,
    ]);
    kept.set('d', answer('x'.repeat(26)));
    expect(kept.get('d', 0)).toBeNull();
    // Kept again under the same address: replaced, not counted twice.
    kept.set('b', answer('y'.repeat(10)));
    expect(kept.size).toBe(2);
  });

  it('forgets what a write changed, by tag', () => {
    const kept = new PublicAnswerCache();
    kept.set('paper', answer('{}', ['cloud-paper-law-114']));
    kept.set('question', answer('{}', ['cloud-question-law-114-01']));
    kept.forget(['cloud-question-law-114-01']);
    expect(kept.get('paper', 0)).not.toBeNull();
    expect(kept.get('question', 0)).toBeNull();
  });
});

describe('cache invalidation', () => {
  it("drops this instance's copies as well as the CDN's", async () => {
    publicAnswers.set('discussions/paper/law/114', {
      body: '{}',
      tags: ['cloud-paper-law-114'],
      expiresAt: Date.now() + 60_000,
    });
    await invalidateTags(['cloud-paper-law-114']);
    expect(publicAnswers.get('discussions/paper/law/114', Date.now())).toBeNull();
    expect(vercel.invalidateByTag).toHaveBeenCalledWith(['cloud-paper-law-114']);
  });

  it('purges the tags through @vercel/functions', async () => {
    await invalidateTags(['cloud-paper-law-114', 'cloud-question-law-114-03']);
    expect(vercel.invalidateByTag).toHaveBeenCalledWith([
      'cloud-paper-law-114',
      'cloud-question-law-114-03',
    ]);
    await invalidateTags([]);
    expect(vercel.invalidateByTag).toHaveBeenCalledTimes(1);
  });

  it('never fails the write that asked, and warns only once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vercel.invalidateByTag.mockRejectedValue(new Error('purge failed'));
    await expect(invalidateTags(['a'])).resolves.toBeUndefined();
    await expect(invalidateTags(['b'])).resolves.toBeUndefined();
    await expect(invalidateTags(['Not A Tag'])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
