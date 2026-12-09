import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewNoteEditor } from '@/components/attempt-review';
import { ToastProvider } from '@/components/ui/ui';
import { NotesPage } from '@/features/notes/notes-page';
import { createDefaultState, STORAGE_KEY } from '@/lib/study';
import type { AppState, ImageAttachment, Question } from '@/lib/types';
import type { AppAction } from '@/state/app-reducer';
import { AppStateProvider, useAppState } from '@/state/app-state';
import { fillRichEditor } from '@/test/rich-editor';

const router = vi.hoisted(() => ({
  isReady: true,
  query: {},
  replace: vi.fn(),
}));

vi.mock('next/router', () => ({
  useRouter: () => router,
}));

// Not a 法規 question, so no 類似考題 fetch.
const question: Question = {
  id: 'env-114-01',
  subject: 'env',
  year: 114,
  questionNumber: 1,
  topic: '測試主題',
  primaryCategory: '測試分類',
  tags: [],
  text: '題幹',
  content: [{ kind: 'text', text: '題幹' }],
  options: ['選項 A', '選項 B', '選項 C', '選項 D'],
  answerKey: { kind: 'accepted', options: [0] },
  source: { kind: 'sample' },
};
const picture: ImageAttachment = {
  id: 'note-image',
  name: 'note.png',
  type: 'image/png',
  dataUrl: 'data:image/png;base64,dGVzdA==',
};
const SAVED_AT = '2026-12-09T10:00:00.000Z';
const PHONE_AT = '2026-12-09T10:30:00.000Z';
const PHONE_NOTE = '手機上改過的筆記';

const app: {
  state: AppState | null;
  dispatch: ((action: AppAction) => void) | null;
} = { state: null, dispatch: null };

function Probe() {
  const { state, dispatch } = useAppState();
  useEffect(() => {
    app.state = state;
    app.dispatch = dispatch;
  }, [state, dispatch]);
  return null;
}

/** Like the review pages, which show it once the saved state has loaded. */
function ReviewNote() {
  const { hydrated } = useAppState();
  return hydrated ? <ReviewNoteEditor question={question} /> : null;
}

async function renderWith(children: ReactNode) {
  render(
    <ToastProvider>
      <AppStateProvider>
        {children}
        <Probe />
      </AppStateProvider>
    </ToastProvider>,
  );
  await act(async () => {});
}

/** A note this device saved earlier. */
function savedNote(content: string, images: ImageAttachment[] = []) {
  const state = createDefaultState();
  state.notes[question.id] = content;
  state.noteUpdatedAt[question.id] = SAVED_AT;
  if (images.length) state.noteImages[question.id] = images;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

/** The sync takes in the later version another device saved. */
async function phoneSaves(updatedAt = PHONE_AT) {
  await act(async () =>
    app.dispatch?.({
      type: 'merge-notes',
      notes: [{ questionId: question.id, content: PHONE_NOTE, updatedAt }],
    }),
  );
}

const savedText = () => app.state?.notes[question.id];
const savedVersion = () => app.state?.noteUpdatedAt[question.id];
const sharedContents = () => app.state?.discussionPosts.map((post) => post.content);
const aMinuteAfter = (iso: string) => new Date(Date.parse(iso) + 60_000).toISOString();

describe('note editors after another device saved a newer note', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_API_KEY', '');
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN', '');
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', '');
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_APP_ID', '');
    window.localStorage.clear();
    app.state = null;
    app.dispatch = null;
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    window.localStorage.clear();
  });

  it('shows it in a review note, which then saves and shares it unchanged', async () => {
    savedNote('舊的筆記');
    await renderWith(<ReviewNote />);
    const editor = await screen.findByLabelText('第 1 題筆記內容');
    expect(editor).toHaveTextContent('舊的筆記');
    await phoneSaves();
    expect(editor).toHaveTextContent(PHONE_NOTE);

    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));
    await act(async () => {});
    expect(savedText()).toBe(PHONE_NOTE);
    expect(savedVersion()).toBe(PHONE_AT);

    fireEvent.click(screen.getByRole('button', { name: /分享到討論版/ }));
    await waitFor(() => expect(sharedContents()).toEqual([PHONE_NOTE]));
    expect(savedText()).toBe(PHONE_NOTE);
    expect(savedVersion()).toBe(PHONE_AT);
  });

  it('keeps a review note’s text on the saved one when only an image changed', async () => {
    savedNote('舊的筆記', [picture]);
    await renderWith(<ReviewNote />);
    const editor = await screen.findByLabelText('第 1 題筆記內容');
    fireEvent.click(screen.getByRole('button', { name: '移除圖片 note.png' }));
    await phoneSaves();
    expect(editor).toHaveTextContent(PHONE_NOTE);

    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));
    await act(async () => {});
    expect(savedText()).toBe(PHONE_NOTE);
    expect(app.state?.noteImages[question.id]).toBeUndefined();
    expect(savedVersion()).toBe(PHONE_AT);
  });

  it('shows it on 我的筆記 after a save there, so sharing sends it unchanged', async () => {
    await renderWith(<NotesPage questions={[question]} />);
    fillRichEditor(await screen.findByLabelText('我的筆記'), '電腦上寫的筆記');
    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));
    expect(
      await screen.findByRole('region', { name: '已儲存筆記內容' }),
    ).toHaveTextContent('電腦上寫的筆記');
    await act(async () => {});
    const later = aMinuteAfter(savedVersion()!);
    await phoneSaves(later);
    expect(screen.getByRole('region', { name: '已儲存筆記內容' })).toHaveTextContent(
      PHONE_NOTE,
    );

    fireEvent.click(screen.getByRole('button', { name: '分享到討論版' }));
    await waitFor(() => expect(sharedContents()).toEqual([PHONE_NOTE]));
    expect(savedText()).toBe(PHONE_NOTE);
    expect(savedVersion()).toBe(later);
  });

  it('keeps 我的筆記 on the saved text when only an image changed', async () => {
    savedNote('舊的筆記', [picture]);
    await renderWith(<NotesPage questions={[question]} />);
    fireEvent.click(await screen.findByRole('button', { name: '編輯筆記' }));
    fireEvent.click(screen.getByRole('button', { name: '移除圖片 note.png' }));
    await phoneSaves();
    expect(screen.getByLabelText('我的筆記')).toHaveTextContent(PHONE_NOTE);

    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));
    await act(async () => {});
    expect(savedText()).toBe(PHONE_NOTE);
    expect(app.state?.noteImages[question.id]).toBeUndefined();
    expect(savedVersion()).toBe(PHONE_AT);
  });

  it('shows it on 我的筆記 after a deletion there, so saving does not delete it too', async () => {
    savedNote('舊的筆記');
    await renderWith(<NotesPage questions={[question]} />);
    fireEvent.click(await screen.findByRole('button', { name: '刪除筆記' }));
    fireEvent.click(await screen.findByRole('button', { name: '確認刪除' }));
    await waitFor(() => expect(savedText()).toBeUndefined());
    const later = aMinuteAfter(savedVersion()!);
    await phoneSaves(later);
    expect(screen.getByLabelText('我的筆記')).toHaveTextContent(PHONE_NOTE);

    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));
    await act(async () => {});
    expect(savedText()).toBe(PHONE_NOTE);
    expect(savedVersion()).toBe(later);
  });

  it('still saves a typed edit as a new version', async () => {
    savedNote('舊的筆記');
    await renderWith(<ReviewNote />);
    fillRichEditor(await screen.findByLabelText('第 1 題筆記內容'), '新的想法');
    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));
    await act(async () => {});
    expect(savedText()).toContain('新的想法');
    expect(savedVersion()).not.toBe(SAVED_AT);
  });
});
