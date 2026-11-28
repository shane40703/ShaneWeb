import { timingSafeEqual } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';

export default function handler(
  request: NextApiRequest,
  response: NextApiResponse<{ ok: true } | { error: string }>,
) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    response.status(405).json({ error: 'method not allowed' });
    return;
  }
  const configuredKey = process.env.AUTHOR_EDIT_KEY?.trim();
  if (!configuredKey) {
    response.status(503).json({ error: '伺服器尚未設定作者編輯金鑰' });
    return;
  }
  const suppliedKey =
    typeof request.body?.key === 'string' ? request.body.key : '';
  // Constant time, like the other author routes. UTF-16 units: a JSON body can hold lone
  // surrogates, which UTF-8 would turn into the same bytes as U+FFFD.
  const supplied = Buffer.from(suppliedKey, 'utf16le');
  const expected = Buffer.from(configuredKey, 'utf16le');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    response.status(401).json({ error: '作者編輯金鑰錯誤' });
    return;
  }
  response.status(200).json({ ok: true });
}
