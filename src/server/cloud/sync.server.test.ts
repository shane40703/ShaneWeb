// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { fakeRequest, fakeResponse } from '@/test/cloud-route';
import { createCloudRouter } from './router.server';
import { bumpSyncMarker, readSyncMarker, syncMarkerRef, syncRoutes } from './sync.server';
import { fakeCloudDeps, fakeFirestore } from './testing';

const allNull = {
  attempts: null,
  notes: null,
  difficult: null,
  deletions: null,
  interface: null,
  progress: null,
};

async function getMarker(
  docs: Record<string, Record<string, unknown>> = {},
  headers = { authorization: 'Bearer token-user-1' },
) {
  const { db } = fakeFirestore(docs);
  const { deps, accounts } = fakeCloudDeps({ db });
  const router = createCloudRouter([syncRoutes], { deps: () => deps });
  const { res, sent } = fakeResponse();
  await router(fakeRequest({ path: '/sync/marker', headers }), res);
  return { sent, accounts };
}

describe('GET /sync/marker', () => {
  it('reports every kind as never changed before the first write, for one read', async () => {
    const { sent, accounts } = await getMarker();
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual({ marker: allNull });
    expect(sent.headers['x-cloud-cost']).toBe('reads=1;writes=0');
    expect(sent.headers['cache-control']).toBe('private, no-store');
    expect(accounts.usageOf('user-1')).toEqual({ reads: 1, writes: 0 });
  });

  it("reads the signed-in account's marker as epoch ms", async () => {
    const { sent } = await getMarker({
      'users/user-1/meta/syncMarker': {
        attempts: Timestamp.fromMillis(1_764_000_000_123),
        notes: Timestamp.fromMillis(1_764_000_000_456),
        progress: 'not a timestamp',
      },
      'users/user-2/meta/syncMarker': { difficult: Timestamp.fromMillis(1) },
    });
    expect(sent.body).toEqual({
      marker: { ...allNull, attempts: 1_764_000_000_123, notes: 1_764_000_000_456 },
    });
  });

  it('distinguishes two commits one microsecond apart inside the same millisecond', () => {
    const first = readSyncMarker({ notes: new Timestamp(1_764_000_000, 123_456_000) });
    const next = readSyncMarker({ notes: new Timestamp(1_764_000_000, 123_457_000) });
    expect(Math.floor(first.notes!)).toBe(Math.floor(next.notes!));
    expect(next.notes).toBeGreaterThan(first.notes!);
  });

  it('needs a signed-in account', async () => {
    const { sent } = await getMarker({}, { authorization: '' });
    expect(sent.statusCode).toBe(401);
    expect(sent.body).toMatchObject({ error: { code: 'unauthenticated' } });
  });
});

describe('sync marker bump', () => {
  it('sets each kind to the server time with merge, as one write of whatever writer it is given', () => {
    const { db } = fakeFirestore();
    const set = vi.fn(() => 'chained');
    expect(
      bumpSyncMarker({ db, set }, 'user-1', ['attempts', 'deletions', 'attempts']),
    ).toBe('chained');
    expect(set).toHaveBeenCalledTimes(1);
    const [ref, data, options] = set.mock.calls[0] as unknown as [
      { path: string },
      Record<string, unknown>,
      unknown,
    ];
    expect(ref.path).toBe('users/user-1/meta/syncMarker');
    expect(Object.keys(data)).toEqual(['attempts', 'deletions']);
    expect(Object.values(data).every((value) => value instanceof FieldValue)).toBe(true);
    expect((data.attempts as FieldValue).isEqual(FieldValue.serverTimestamp())).toBe(
      true,
    );
    expect(options).toEqual({ merge: true });
  });

  it('refuses an empty or unknown kind list', () => {
    const writer = { db: fakeFirestore().db, set: vi.fn() };
    expect(() => bumpSyncMarker(writer, 'u', [])).toThrow('one or more sync kinds');
    expect(() => bumpSyncMarker(writer, 'u', ['settings' as never])).toThrow(
      'one or more sync kinds',
    );
    expect(writer.set).not.toHaveBeenCalled();
  });

  it('builds the marker path under the account', () => {
    expect(syncMarkerRef(fakeFirestore().db, 'abc').path).toBe(
      'users/abc/meta/syncMarker',
    );
  });

  it('reads a marker document defensively', () => {
    expect(readSyncMarker(undefined)).toEqual(allNull);
    expect(
      readSyncMarker({
        interface: Timestamp.fromMillis(5),
        extra: Timestamp.fromMillis(6),
      }),
    ).toEqual({
      ...allNull,
      interface: 5,
    });
  });
});
