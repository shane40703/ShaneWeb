// @vitest-environment node
import { timingSafeEqual } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '@/pages/api/admin/verify-key';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

function request(overrides: Partial<NextApiRequest> = {}) {
  return {
    method: 'POST',
    headers: {},
    body: { key: 'correct-key' },
    query: {},
    ...overrides,
  } as NextApiRequest;
}

function response() {
  const value = { status: vi.fn(), json: vi.fn(), setHeader: vi.fn() };
  value.status.mockReturnValue(value);
  value.json.mockReturnValue(value);
  return value as unknown as NextApiResponse;
}

async function answer(overrides: Partial<NextApiRequest> = {}) {
  const res = response();
  await handler(request(overrides), res);
  return res;
}

const compare = vi.mocked(timingSafeEqual);

beforeEach(() => {
  vi.stubEnv('AUTHOR_EDIT_KEY', 'correct-key');
  compare.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('author key check (/api/admin/verify-key)', () => {
  it('answers POST only', async () => {
    const res = await answer({ method: 'GET' });
    expect(res.setHeader).toHaveBeenCalledWith('Allow', 'POST');
    expect(res.status).toHaveBeenCalledWith(405);
    expect(res.json).toHaveBeenCalledWith({ error: 'method not allowed' });
  });

  it('stays off until a key is configured', async () => {
    vi.stubEnv('AUTHOR_EDIT_KEY', '  ');
    const res = await answer();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: '伺服器尚未設定作者編輯金鑰' });
    expect(compare).not.toHaveBeenCalled();
  });

  it('accepts the configured key, compared in constant time', async () => {
    const res = await answer();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
    expect(compare).toHaveBeenCalledOnce();
  });

  it('refuses a wrong key of the same length after comparing it in constant time', async () => {
    const res = await answer({ body: { key: 'correct-kez' } });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: '作者編輯金鑰錯誤' });
    expect(compare).toHaveBeenCalledOnce();
  });

  it('refuses a key of another length, or none, without comparing', async () => {
    for (const body of [
      { key: 'correct-ke' },
      { key: 'correct-key!' },
      // Not trimmed here, as before: the page trims what it sends.
      { key: ' correct-key' },
      { key: '' },
      { key: 42 },
      {},
      undefined,
    ]) {
      const res = await answer({ body });
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: '作者編輯金鑰錯誤' });
    }
    expect(compare).not.toHaveBeenCalled();
  });

  it('tells apart keys that UTF-8 would make the same bytes', async () => {
    // A lone surrogate and U+FFFD are different keys, as they were for !==.
    vi.stubEnv('AUTHOR_EDIT_KEY', 'key-�');
    expect((await answer({ body: { key: 'key-\uD800' } })).status).toHaveBeenCalledWith(
      401,
    );
    expect((await answer({ body: { key: 'key-�' } })).status).toHaveBeenCalledWith(200);
  });
});
