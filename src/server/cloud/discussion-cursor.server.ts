import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CloudError } from './errors.server';

// All production instances share the service account. Local emulators and tests need
// cursors only for the lifetime of their process.
const key = createHash('sha256')
  .update('discussion-page/v1\0')
  .update(process.env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim() || randomBytes(32))
  .digest();

function signature(scope: string, payload: string) {
  return createHmac('sha256', key)
    .update(scope)
    .update('\0')
    .update(payload)
    .digest()
    .subarray(0, 16);
}

export function encodeDiscussionCursor(scope: string, parts: string[]) {
  const payload = parts.map((part) => Buffer.from(part).toString('base64url')).join('~');
  return payload + '.' + signature(scope, payload).toString('base64url');
}

export function decodeDiscussionCursor(scope: string, token: string): string[] {
  const match = /^([A-Za-z0-9_~-]{1,8000})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (match) {
    const [, payload, tag] = match;
    const expected = signature(scope, payload).toString('base64url');
    if (timingSafeEqual(Buffer.from(tag), Buffer.from(expected))) {
      return payload
        .split('~')
        .map((part) => Buffer.from(part, 'base64url').toString('utf8'));
    }
  }
  throw new CloudError('invalid-argument', 'Invalid discussion page', {
    reason: 'invalid-cursor',
  });
}
