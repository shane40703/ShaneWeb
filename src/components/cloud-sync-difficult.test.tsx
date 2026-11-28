import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncProvider, useCloudSync } from '@/components/cloud-sync-provider';
import { CloudApiError } from '@/lib/cloud-api';
import { MAX_DIFFICULT_CHANGES } from '@/lib/difficult-marks';
import type { CloudDifficult } from '@/lib/sync-api';
import { createDefaultState, STORAGE_KEY } from '@/lib/study';
import { AppStateProvider, useAppState } from '@/state/app-state';

const listed = (questionIds: string[]): CloudDifficult => ({ exists: true, questionIds, updatedAt: null, syncedAt: null, valid: true });

const mocks = vi.hoisted(() => ({
  serverIds: [] as string[],
  initial: null as Promise<unknown> | null,
  hold: null as Promise<void> | null,
  readDifficult: vi.fn(),
  applyDifficult: vi.fn(),
  marker: null as null | { onChange(kinds: string[]): void },
}));

vi.mock('@/lib/firebase-client', () => ({
  firebaseConfigurationAvailable: () => true,
  firestoreDebugRequested: () => false,
  getFirebaseServices: () => ({ auth: {} }),
}));
vi.mock('firebase/auth', () => ({
  GoogleAuthProvider: class {},
  onAuthStateChanged: (_auth: unknown, callback: (user: unknown) => void) => {
    callback({ uid: 'test-user' });
    return () => {};
  },
  getRedirectResult: vi.fn(async () => null), signInWithRedirect: vi.fn(), signOut: vi.fn(),
}));
// 作答進度 has its own tests; here it would only add its status to the card's.
vi.mock('@/components/progress-sync-bridge', () => ({ ProgressSyncBridge: () => null }));
vi.mock('@/lib/cloud-sync-marker', () => ({
  SYNC_MARKER_MIN_GAP_MS: 30_000,
  subscribeSyncMarker: (_uid: string, handlers: { onChange(kinds: string[]): void }) => {
    mocks.marker = handlers;
    return { baseline: Promise.resolve(), unsubscribe: () => {} };
  },
  pollSyncMarkerSoon: () => {},
}));
// These tests are about 難題標記: the account holds no attempts, notes or deletions.
vi.mock('@/lib/sync-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sync-api')>()),
  readDeletionLog: async () => ({ exists: false, attemptIds: [], syncedAt: null }),
  pullAttempts: async () => ({ docs: [], readTime: 1 }),
  pullNotes: async () => ({ docs: [], readTime: 1 }),
  countAttempts: async () => 0,
  readDifficult: mocks.readDifficult,
  applyDifficult: mocks.applyDifficult,
}));
vi.mock('@/lib/note-image-storage', () => ({
  readStoredNoteImages: async () => null,
  writeStoredNoteImages: async () => {},
  stateWithoutNoteImages: (state: object) => state,
}));

function Probe() {
  const { state, dispatch, hydrated } = useAppState();
  const { status, error } = useCloudSync();
  return <>
    <output data-testid="marks">{JSON.stringify(state.difficultQuestionIds)}</output>
    <output data-testid="pending">{JSON.stringify(state.difficultPendingChanges)}</output>
    <output data-testid="cloud">{status}</output>
    <output data-testid="error">{error}</output>
    <button disabled={!hydrated} onClick={() => dispatch({ type: 'toggle-difficult', questionId: 'law-114-01' })}>
      toggle mark
    </button>
    <button disabled={!hydrated} onClick={() => dispatch({ type: 'toggle-difficult', questionId: 'law-114-02' })}>
      toggle other mark
    </button>
  </>;
}

function mount() {
  return render(<AppStateProvider><CloudSyncProvider><Probe /></CloudSyncProvider></AppStateProvider>);
}

const offline = () => new CloudApiError({ code: 'unavailable', message: 'Offline', network: true });

beforeEach(() => {
  localStorage.clear();
  mocks.serverIds = [];
  mocks.initial = null;
  mocks.hold = null;
  mocks.marker = null;
  mocks.readDifficult.mockReset();
  mocks.applyDifficult.mockReset();
  mocks.readDifficult.mockImplementation(async () => mocks.initial ? mocks.initial : listed([...mocks.serverIds]));
  // The server applies the changes to the list it holds, as one transaction, and answers it.
  mocks.applyDifficult.mockImplementation(async (changes: Record<string, boolean>) => {
    if (mocks.hold) await mocks.hold;
    const merged = new Set(mocks.serverIds);
    for (const [id, marked] of Object.entries(changes)) {
      if (marked) merged.add(id);
      else merged.delete(id);
    }
    mocks.serverIds = [...merged].sort();
    return { questionIds: [...mocks.serverIds], updatedAt: '2026-11-28T12:00:00.000Z', syncedAt: null };
  });
});
afterEach(cleanup);

describe('difficult mark cloud synchronization', () => {
  it('keeps marks made while an older initial cloud list is still loading', async () => {
    const old = createDefaultState();
    old.difficultQuestionIds = ['law-113-01'];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(old));
    let resolveInitial!: (list: CloudDifficult) => void;
    mocks.initial = new Promise(resolve => { resolveInitial = resolve; });
    mocks.serverIds = ['env-113-02', 'construction-113-01'];
    mount();
    await waitFor(() => expect(mocks.readDifficult).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    expect(screen.getByTestId('marks')).toHaveTextContent('law-114-01');
    await act(async () => resolveInitial(listed(['env-113-02'])));
    await waitFor(() => expect(mocks.serverIds).toEqual([
      'construction-113-01', 'env-113-02', 'law-113-01', 'law-114-01',
    ]));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
    expect(screen.getByTestId('marks')).toHaveTextContent('law-114-01');
    expect(screen.getByTestId('marks')).toHaveTextContent('law-113-01');
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
      expect(saved.difficultQuestionIds).toContain('law-114-01');
      expect(saved.difficultQuestionIds).toContain('law-113-01');
      expect(saved.difficultPendingChanges).toEqual({});
    });
  });

  it('sends a later unmark after an earlier mark request completes', async () => {
    let release!: () => void;
    mocks.hold = new Promise<void>(resolve => { release = resolve; });
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    const toggle = await screen.findByRole('button', { name: 'toggle mark' });
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.applyDifficult).toHaveBeenCalledTimes(1));
    fireEvent.click(toggle);
    expect(screen.getByTestId('pending')).toHaveTextContent('"law-114-01":false');
    mocks.hold = null;
    await act(async () => release());
    await waitFor(() => expect(mocks.applyDifficult).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
    expect(mocks.serverIds).toEqual([]);
    expect(screen.getByTestId('marks')).toHaveTextContent('[]');
  });

  it('takes the list the server answers with, marks from other devices included, without reading it again', async () => {
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    // Marked on another device since this page loaded.
    mocks.serverIds = ['env-113-02'];
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    await waitFor(() => expect(screen.getByTestId('marks')).toHaveTextContent('["env-113-02","law-114-01"]'));
    expect(screen.getByTestId('pending')).toHaveTextContent('{}');
    expect(mocks.readDifficult).toHaveBeenCalledTimes(1);
  });

  it('keeps an offline mark locally and retries it when the connection returns', async () => {
    mocks.applyDifficult.mockRejectedValueOnce(offline());
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    await screen.findByText('error');
    expect(screen.getByTestId('error')).toHaveTextContent('最新難題標記仍保存在本機，恢復連線後會重試同步。');
    expect(screen.getByTestId('pending')).toHaveTextContent('"law-114-01":true');
    expect(screen.getByTestId('marks')).toHaveTextContent('law-114-01');
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(mocks.serverIds).toEqual(['law-114-01']));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
  });

  it('retries initial synchronization after an offline startup', async () => {
    mocks.readDifficult.mockRejectedValueOnce(offline());
    mount();
    await screen.findByText('error');
    expect(screen.getByTestId('error')).toHaveTextContent('作答紀錄同步失敗，請檢查網路連線。');
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    expect(screen.getByTestId('pending')).toHaveTextContent('"law-114-01":true');
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(mocks.serverIds).toEqual(['law-114-01']));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
  });

  it('retries when connectivity returns before the in-flight request fails', async () => {
    let fail!: () => void;
    mocks.applyDifficult.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(offline());
    }));
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    await waitFor(() => expect(mocks.applyDifficult).toHaveBeenCalledTimes(1));
    act(() => window.dispatchEvent(new Event('online')));
    await act(async () => fail());
    await waitFor(() => expect(mocks.serverIds).toEqual(['law-114-01']));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
    expect(mocks.applyDifficult).toHaveBeenCalledTimes(2);
  });

  it('does not overwrite a malformed cloud list or discard existing local marks', async () => {
    const old = createDefaultState();
    old.difficultQuestionIds = ['law-113-01'];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(old));
    mocks.readDifficult.mockResolvedValue({ exists: true, questionIds: null, updatedAt: null, syncedAt: null, valid: false });
    mount();
    await screen.findByText('error');
    expect(screen.getByTestId('error')).toHaveTextContent('雲端難題標記資料異常，本機標記仍保留。');
    expect(screen.getByTestId('marks')).toHaveTextContent('law-113-01');
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    expect(screen.getByTestId('pending')).toHaveTextContent('"law-114-01":true');
    expect(mocks.applyDifficult).not.toHaveBeenCalled();
  });

  it('does not send changes refused for good again when marks from another device arrive', async () => {
    mocks.applyDifficult.mockRejectedValue(new CloudApiError({
      code: 'invalid-argument', message: 'Too many marks', status: 400, reason: 'too-many-difficult',
    }));
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    await screen.findByText('error');
    expect(screen.getByTestId('error')).toHaveTextContent('最新難題標記仍保存在本機，恢復連線後會重試同步。');
    // The same changes stay pending over the list read again, and are not sent again.
    mocks.serverIds = ['env-113-02'];
    await act(async () => mocks.marker?.onChange(['difficult']));
    await waitFor(() => expect(screen.getByTestId('marks')).toHaveTextContent('env-113-02'));
    expect(screen.getByTestId('pending')).toHaveTextContent('"law-114-01":true');
    expect(mocks.applyDifficult).toHaveBeenCalledTimes(1);
    // Going online tries them once more.
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(mocks.applyDifficult).toHaveBeenCalledTimes(2));
  });

  it('sends changes the server refused over a malformed stored list again only once the marks change', async () => {
    mocks.applyDifficult.mockRejectedValue(new CloudApiError({
      code: 'failed-precondition', message: 'The stored list cannot be read', status: 409, reason: 'invalid-stored-difficult',
    }));
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    await screen.findByText('error');
    expect(screen.getByTestId('error')).toHaveTextContent('雲端難題標記資料異常，本機標記仍保留。');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => {});
    expect(mocks.applyDifficult).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('pending')).toHaveTextContent('"law-114-01":true');
    fireEvent.click(await screen.findByRole('button', { name: 'toggle other mark' }));
    await waitFor(() => expect(mocks.applyDifficult).toHaveBeenCalledTimes(2));
  });

  it('sends more pending changes than one request may carry in requests the server takes', async () => {
    const ids = Array.from({ length: 1_200 }, (_, index) => `law-114-${String(index).padStart(4, '0')}`);
    const old = createDefaultState();
    old.difficultQuestionIds = ids;
    old.difficultPendingChanges = Object.fromEntries(ids.map(id => [id, true]));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(old));
    // The route refuses a request with more changes than that.
    const sizes: number[] = [];
    const apply = mocks.applyDifficult.getMockImplementation()!;
    mocks.applyDifficult.mockImplementation(async (changes: Record<string, boolean>) => {
      sizes.push(Object.keys(changes).length);
      if (Object.keys(changes).length > MAX_DIFFICULT_CHANGES) {
        throw new CloudApiError({ code: 'invalid-argument', message: 'Too many changes', status: 400, reason: 'invalid-changes' });
      }
      return apply(changes);
    });
    mount();
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
    expect(sizes).toEqual([500, 500, 200]);
    expect(mocks.serverIds).toEqual(ids);
    expect(screen.getByTestId('cloud')).toHaveTextContent('synced');
  });

  it('keeps a mark the server confirmed when an older read of the list lands after it', async () => {
    mount();
    await waitFor(() => expect(screen.getByTestId('cloud')).toHaveTextContent('synced'));
    // The marker asks for the list; its answer, the list as it was then, is slow to arrive.
    let land!: () => void;
    mocks.readDifficult.mockImplementationOnce(() => new Promise(resolve => { land = () => resolve(listed([])); }));
    await act(async () => mocks.marker?.onChange(['difficult']));
    await waitFor(() => expect(mocks.readDifficult).toHaveBeenCalledTimes(2));
    // Meanwhile this page marks a question, and the server confirms it.
    fireEvent.click(await screen.findByRole('button', { name: 'toggle mark' }));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('{}'));
    expect(mocks.serverIds).toEqual(['law-114-01']);
    await act(async () => land());
    expect(screen.getByTestId('marks')).toHaveTextContent('law-114-01');
    expect(mocks.applyDifficult).toHaveBeenCalledTimes(1);
  });
});
