// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  CloudError,
  cloudErrorStatus,
  describeErrorForLog,
  toCloudError,
} from './errors.server';

describe('cloud errors', () => {
  it('chooses HTTP statuses from Firestore codes and reasons', () => {
    expect(cloudErrorStatus('invalid-argument')).toBe(400);
    expect(cloudErrorStatus('unauthenticated')).toBe(401);
    expect(cloudErrorStatus('permission-denied')).toBe(403);
    expect(cloudErrorStatus('not-found')).toBe(404);
    expect(cloudErrorStatus('already-exists')).toBe(409);
    expect(cloudErrorStatus('aborted')).toBe(409);
    expect(cloudErrorStatus('failed-precondition')).toBe(409);
    expect(cloudErrorStatus('resource-exhausted', 'rate-limited')).toBe(429);
    expect(cloudErrorStatus('resource-exhausted', 'account-daily-limit')).toBe(429);
    expect(cloudErrorStatus('resource-exhausted', 'content-limit')).toBe(429);
    expect(cloudErrorStatus('resource-exhausted', 'daily-content-limit')).toBe(429);
    expect(cloudErrorStatus('resource-exhausted', 'ip-daily-limit')).toBe(429);
    expect(cloudErrorStatus('resource-exhausted', 'daily-budget')).toBe(503);
    expect(cloudErrorStatus('resource-exhausted', 'firestore-quota')).toBe(503);
    expect(cloudErrorStatus('unavailable')).toBe(503);
    expect(cloudErrorStatus('internal')).toBe(500);
  });

  it('serialises code, message, reason and retryAt only when present', () => {
    expect(new CloudError('not-found', 'Gone').toBody()).toEqual({
      error: { code: 'not-found', message: 'Gone' },
    });
    const error = new CloudError('resource-exhausted', 'Spent', {
      reason: 'daily-budget',
      retryAt: 1234.9,
    });
    expect(error.httpStatus).toBe(503);
    expect(error.toBody()).toEqual({
      error: {
        code: 'resource-exhausted',
        message: 'Spent',
        reason: 'daily-budget',
        retryAt: 1234,
      },
    });
    expect(
      new CloudError('invalid-argument', 'Too big', { httpStatus: 413 }).httpStatus,
    ).toBe(413);
  });

  it('maps Admin SDK gRPC codes', () => {
    const mapped = (code: unknown) => {
      const error = toCloudError(Object.assign(new Error('x'), { code }));
      return [error.code, error.httpStatus, error.reason];
    };
    expect(mapped(8)).toEqual(['resource-exhausted', 503, 'firestore-quota']);
    expect(mapped(14)).toEqual(['unavailable', 503, undefined]);
    expect(mapped(4)).toEqual(['unavailable', 503, undefined]);
    expect(mapped(10)).toEqual(['aborted', 409, undefined]);
    expect(mapped(9)).toEqual(['failed-precondition', 409, undefined]);
    expect(mapped(5)).toEqual(['not-found', 404, undefined]);
    expect(mapped(6)).toEqual(['already-exists', 409, undefined]);
    expect(mapped(3)).toEqual(['invalid-argument', 400, undefined]);
    expect(mapped(7)).toEqual(['internal', 500, undefined]);
    expect(mapped(13)).toEqual(['internal', 500, undefined]);
  });

  it('maps the REST transport, string codes and network failures', () => {
    const code = (value: unknown) => toCloudError({ code: value }).code;
    expect(code(409)).toBe('aborted');
    expect(code(429)).toBe('resource-exhausted');
    expect(code(503)).toBe('unavailable');
    expect(code(504)).toBe('unavailable');
    expect(code('RESOURCE_EXHAUSTED')).toBe('resource-exhausted');
    expect(code('firestore/failed-precondition')).toBe('failed-precondition');
    expect(code('ECONNRESET')).toBe('unavailable');
    expect(code('ETIMEDOUT')).toBe('unavailable');
    expect(code('auth/argument-error')).toBe('internal');
    expect(toCloudError(new TypeError('boom')).code).toBe('internal');
    expect(toCloudError('text').code).toBe('internal');
  });

  it('passes CloudErrors through untouched', () => {
    const error = new CloudError('permission-denied', 'Not yours');
    expect(toCloudError(error)).toBe(error);
  });

  it('logs type, code and stack frames, never the message', () => {
    const error = Object.assign(
      new Error('users/secret-uid/notes/law-114-01\nsecond line'),
      { code: 9 },
    );
    const described = describeErrorForLog(error);
    expect(described).toMatchObject({ name: 'Error', code: 9 });
    expect(JSON.stringify(described)).not.toContain('secret-uid');
    expect(JSON.stringify(described)).not.toContain('second line');
    expect((described as { frames?: string }).frames).toMatch(/^\s+at /);
    expect(describeErrorForLog('users/secret-uid')).toEqual({ type: 'string' });
  });
});
