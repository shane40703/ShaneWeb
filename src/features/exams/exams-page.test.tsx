import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/ui';
import { CloudSyncProvider } from '@/components/cloud-sync-provider';
import { ExamsLayout } from '@/features/exams/exams-layout';
import { ExamsPage } from '@/features/exams/exams-page';
import { examsSlug } from '@/lib/question-path';
import { STORAGE_KEY } from '@/lib/study';
import type { Question, SubjectId } from '@/lib/types';
import { AppStateProvider } from '@/state/app-state';
import { fillRichEditor, selectRichEditor } from '@/test/rich-editor';

const router = vi.hoisted(() => ({
  isReady: true,
  pathname: '/exams/[[...slug]]',
  query: {} as Record<string, string | string[] | undefined>,
  replace: vi.fn(),
  // Next's push settles once the new place has rendered.
  push: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('next/router', () => ({
  useRouter: () => router,
}));

const analytics = vi.hoisted(() => ({ trackPractice: vi.fn() }));
vi.mock('@/lib/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/analytics')>()),
  trackPractice: analytics.trackPractice,
}));

function question(id: string, subject: SubjectId): Question {
  return {
    id,
    subject,
    year: 114,
    questionNumber: 1,
    topic: '測試主題',
    primaryCategory: '測試分類',
    tags: [],
    text: `${id} 題幹`,
    content: [{ kind: 'text', text: `${id} 題幹` }],
    options: [`${id} A`, `${id} B`, `${id} C`, `${id} D`],
    answerKey: { kind: 'accepted', options: [0] },
    source: { kind: 'sample' },
  };
}

const lawQuestion = question('law-114-01', 'law');
/** A level change: a new history entry; the page scrolls itself to the top once it shows. */
const levelMove = { shallow: true, scroll: false } as const;
const environmentQuestion = question('env-114-01', 'env');
const environmentRef = {
  id: environmentQuestion.id,
  format: 'multiple-choice',
  subject: 'env',
  year: 114,
  questionNumber: 1,
} as const;
const environmentWrittenRef = {
  id: 'env-114-written-01',
  format: 'written',
  subject: 'env',
  year: 114,
  questionNumber: 1,
} as const;
const law113Ref = {
  id: 'law-113-01',
  format: 'multiple-choice',
  subject: 'law',
  year: 113,
  questionNumber: 1,
} as const;
const writtenQuestion: Question = {
  ...question('structure-114-written-01', 'structure'),
  format: 'written',
  options: [],
  answerKey: { kind: 'written' },
};

function page(props: Partial<React.ComponentProps<typeof ExamsPage>> = {}) {
  return (
    <ToastProvider>
      <AppStateProvider>
        <CloudSyncProvider>
          <ExamsPage questions={[lawQuestion]} {...props} />
        </CloudSyncProvider>
      </AppStateProvider>
    </ToastProvider>
  );
}

function renderPage(
  props: Partial<React.ComponentProps<typeof ExamsPage>> = {},
) {
  return render(page(props));
}

/** The card that waits for a question no body has shown yet, under the selector. */
function pendingCard() {
  return document.querySelector('[data-loading]');
}

afterEach(cleanup);
// jsdom does not scroll; a level move asks it to once the new place shows.
vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

/** The discussion and note panels sit behind tabs; the 題目 tab is the default. */
function openTab(name: RegExp) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

const secondLawQuestion = { ...lawQuestion, id: 'law-114-02', questionNumber: 2 };

describe('ExamsPage question loading', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_API_KEY', '');
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN', '');
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_PROJECT_ID', '');
    vi.stubEnv('NEXT_PUBLIC_FIREBASE_APP_ID', '');
    window.localStorage.clear();
    router.isReady = true;
    // Only an address that names a question shows one.
    router.query = { slug: examsSlug(lawQuestion.id) };
    router.replace.mockReset();
    router.push.mockReset();
    analytics.trackPractice.mockClear();
  });

  it('keeps copying after the choices beside the answer action', async () => {
    renderPage();
    const choices = await screen.findByRole('radiogroup', { name: '題目選項' });
    const reveal = screen.getByRole('button', { name: '看解答' });
    const copy = screen.getByRole('button', { name: '複製題目' });
    expect(choices.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(reveal.parentElement).toContainElement(copy);
    fireEvent.click(reveal);
    expect(screen.getByRole('button', { name: '重新作答' }).parentElement).toContainElement(copy);
  });

  it('copies the current question and options from the notes tab', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      renderPage();
      openTab(/筆記/);
      const copy = await screen.findByRole('button', { name: '複製題目' });
      const choices = screen.getByRole('region', { name: '題目選項' });
      expect(choices.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(copy);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(
        'law-114-01 題幹\nA. law-114-01 A\nB. law-114-01 B\nC. law-114-01 C\nD. law-114-01 D',
      ));
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('preserves note-style whitespace when adding and editing explanations', async () => {
    const content = '  第一行\n\n\t第二行 格式重點  對齊\n';
    renderPage();
    openTab(/討論區/);
    const editor = screen.getByLabelText('內容');
    fillRichEditor(editor, content);
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    const displayed = await screen.findByText(/第二行 格式重點/);
    expect(displayed.closest('p')!.textContent).toBe(content);
    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    expect(screen.getByLabelText('編輯投稿內容')).toHaveTextContent('格式重點');
    const changed = '  修正第一行\n\n\t下一行  留空\n';
    fillRichEditor(screen.getByLabelText('編輯投稿內容'), changed);
    fireEvent.click(screen.getByRole('button', { name: '儲存修改' }));
    await waitFor(() => expect(screen.queryByLabelText('編輯投稿內容')).not.toBeInTheDocument());
    const edited = await screen.findByText(/修正第一行/);
    expect(edited.closest('p')!.textContent).toBe(changed);
  });

  it('shows the current question category beside its subject and year', () => {
    renderPage();

    expect(screen.getByText('測試分類')).toBeInTheDocument();
  });

  it('does not expose a fallback question while a deep link is loading', () => {
    router.query = { slug: examsSlug('env-114-01') };

    renderPage({ questions: [lawQuestion, environmentRef], questionBankStatus: 'loading' });

    // The page under the selector, with a card in place of the question.
    expect(screen.getByRole('group', { name: '科目' })).toBeInTheDocument();
    expect(pendingCard()).toHaveTextContent('正在載入題目內容…');
    expect(
      screen.queryByRole('heading', { name: '正在載入題目' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('law-114-01 題幹')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '標記為難題' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '匿名送出' }),
    ).not.toBeInTheDocument();
  });

  it('shows a retry action when the requested question fails to load', () => {
    const retry = vi.fn();
    router.query = { slug: examsSlug('env-114-01') };

    renderPage({
      questions: [lawQuestion, environmentRef],
      questionBankStatus: 'error',
      onRetryQuestionBank: retry,
    });

    const heading = screen.getByRole('heading', { name: '題目暫時無法顯示' });
    expect(pendingCard()).toContainElement(heading);
    expect(screen.getByRole('tablist', { name: '題目分頁' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新載入' }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.queryByText('law-114-01 題幹')).not.toBeInTheDocument();
  });

  it('keeps an available question usable when another subject fails', () => {
    renderPage({ questionBankStatus: 'error' });

    expect(
      screen.queryByRole('heading', { name: '題庫載入失敗' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('law-114-01 題幹')).toBeInTheDocument();
  });

  it('uses a matching prerendered law question while the rest of the bank loads', () => {
    router.query = { slug: examsSlug(lawQuestion.id) };

    renderPage({ questionBankStatus: 'loading' });

    const prompt = screen.getByText('law-114-01 題幹');
    expect(prompt).toBeInTheDocument();
    expect(screen.getByText('示範題・非完整官方試卷資料')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '標記為難題' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: '正在載入題目' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: '返回作答頁' }),
    ).not.toBeInTheDocument();
  });

  it('gives subjects, papers and tiles real addresses, and stays on the page for a plain click', () => {
    router.query = { slug: examsSlug(secondLawQuestion.id) };
    renderPage({ questions: [lawQuestion, secondLawQuestion, environmentRef] });

    // The subject and year tiles link the subject and paper pages, which a new tab opens.
    expect(screen.getByRole('link', { name: /建築環境控制/ })).toHaveAttribute('href', '/exams/env');
    expect(screen.getByRole('link', { name: '114 年' })).toHaveAttribute('href', '/exams/law/114');
    const tile = within(screen.getByRole('group', { name: '題號' })).getByRole('link', {
      name: '第 1 題',
    });
    expect(tile).toHaveAttribute('href', '/exams/law/114/1');

    expect(fireEvent.click(tile)).toBe(false);
    expect(router.replace).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['law', '114', '1'] } },
      undefined,
      { shallow: true, scroll: false },
    );
    expect(router.push).not.toHaveBeenCalled();

    // A plain click opens the paper, or the subject's newest one, at its first question.
    expect(fireEvent.click(screen.getByRole('link', { name: '114 年' }))).toBe(false);
    expect(router.push).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['law', '114', '1'] } },
      undefined,
      levelMove,
    );
    fireEvent.click(screen.getByRole('link', { name: /營建法規與實務/ }));
    expect(router.push).toHaveBeenCalledTimes(2);
    expect(router.push).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['law', '114', '1'] } },
      undefined,
      levelMove,
    );
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it('keeps the open tab when another year opens at its first question', () => {
    router.query = { slug: examsSlug(lawQuestion.id), tab: 'discussion' };
    renderPage({ questions: [lawQuestion, law113Ref] });

    fireEvent.click(
      within(screen.getByRole('group', { name: '年度' })).getByRole('link', { name: '113 年' }),
    );
    expect(router.push).toHaveBeenLastCalledWith(
      {
        pathname: '/exams/[[...slug]]',
        query: { slug: ['law', '113', '1'], tab: 'discussion' },
      },
      undefined,
      levelMove,
    );
  });

  it('opens a paper with written questions at 申論第 1 題', () => {
    renderPage({ questions: [lawQuestion, environmentRef, environmentWrittenRef] });

    fireEvent.click(screen.getByRole('link', { name: /建築環境控制/ }));
    expect(router.push).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['env', '114', 'written-1'] } },
      undefined,
      levelMove,
    );
  });

  it('only folds the selector for a tile naming the address on screen', () => {
    renderPage({ questions: [lawQuestion, secondLawQuestion] });
    const summary = screen.getByRole('button', { name: '展開科目與年度' });

    fireEvent.click(summary);
    expect(fireEvent.click(screen.getByRole('link', { name: '114 年' }))).toBe(false);
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('link', { name: /營建法規與實務/ }));
    expect(router.push).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('leaves a click with a modifier key to the browser, for a new tab', () => {
    renderPage({ questions: [lawQuestion, secondLawQuestion] });

    const tile = within(screen.getByRole('group', { name: '題號' })).getByRole('link', {
      name: '第 2 題',
    });
    expect(fireEvent.click(tile, { metaKey: true })).toBe(true);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('drops the query string an old link arrives with', () => {
    router.query = { slug: examsSlug('law-114-02'), question: 'law-114-02', tab: 'discussion' };
    renderPage({ questions: [lawQuestion, secondLawQuestion] });

    expect(router.replace).toHaveBeenCalledWith(
      {
        pathname: '/exams/[[...slug]]',
        query: { slug: ['law', '114', '2'], tab: 'discussion' },
      },
      undefined,
      { shallow: true, scroll: false },
    );
  });

  it('a paper lists its questions and no 題幹', () => {
    router.query = { slug: ['law', '114'] };
    renderPage({ questions: [lawQuestion, secondLawQuestion] });

    const first = screen.getByRole('link', { name: /^第 1 題/ });
    expect(first).toHaveAttribute('href', '/exams/law/114/1');
    expect(first).toHaveTextContent('測試分類');
    expect(screen.getByRole('link', { name: /^第 2 題/ })).toHaveAttribute(
      'href',
      '/exams/law/114/2',
    );
    expect(screen.queryByText('law-114-01 題幹')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '第 1 題' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    // The selector a question has, with this paper chosen.
    expect(
      within(screen.getByRole('group', { name: '科目' })).getByRole('link', {
        name: /營建法規與實務/,
      }),
    ).toHaveAttribute('aria-current', 'true');
    expect(
      within(screen.getByRole('group', { name: '年度' })).getByRole('link', { name: '114 年' }),
    ).toHaveAttribute('aria-current', 'true');
    expect(router.replace).not.toHaveBeenCalled();

    fireEvent.click(first);
    expect(router.push).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['law', '114', '1'] } },
      undefined,
      levelMove,
    );
  });

  it('shows no question at the board itself or at a subject', () => {
    for (const slug of [undefined, ['law']]) {
      router.query = slug ? { slug } : {};
      const view = renderPage({ questions: [lawQuestion, environmentQuestion] });
      expect(screen.queryByText('law-114-01 題幹')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '看解答' })).not.toBeInTheDocument();
      const subjectTiles = within(screen.getByRole('group', { name: '科目' }));
      const yearTiles = within(screen.getByRole('group', { name: '年度' }));
      if (!slug) {
        // No subject chosen yet, so no year can be.
        expect(
          subjectTiles.getAllByRole('link').filter((tile) => tile.hasAttribute('aria-current')),
        ).toEqual([]);
        expect(yearTiles.queryAllByRole('link')).toEqual([]);
        expect(yearTiles.getAllByRole('button')).toHaveLength(16);
        for (const year of yearTiles.getAllByRole('button')) expect(year).toBeDisabled();
      } else {
        expect(subjectTiles.getByRole('link', { name: /營建法規與實務/ })).toHaveAttribute(
          'aria-current',
          'true',
        );
        const year = yearTiles.getByRole('link', { name: '114 年' });
        expect(year).toHaveAttribute('href', '/exams/law/114');
        expect(year).not.toHaveAttribute('aria-current');
      }
      view.unmount();
    }
  });

  it('draws no way back at any address', () => {
    for (const slug of [[], ['law'], ['law', '114'], examsSlug(lawQuestion.id)]) {
      router.query = slug.length ? { slug } : {};
      const view = render(
        <ToastProvider>
          <AppStateProvider>
            <CloudSyncProvider>
              <ExamsLayout>
                <ExamsPage questions={[lawQuestion, secondLawQuestion]} />
              </ExamsLayout>
            </CloudSyncProvider>
          </AppStateProvider>
        </ToastProvider>,
      );

      expect(screen.queryByRole('link', { name: /^返回/ })).not.toBeInTheDocument();
      // The selector's summary comes first, before anything else that can be used.
      expect(view.container.querySelector('a[href], button')).toBe(
        screen.getByRole('button', { name: '展開科目與年度' }),
      );
      view.unmount();
    }
  });

  it('keeps an unsent post and a chosen answer through a trip to the paper and back', () => {
    const view = renderPage({ questions: [lawQuestion, secondLawQuestion] });
    fireEvent.click(screen.getByText('law-114-01 B').closest('label')!);
    openTab(/討論區/);
    fillRichEditor(screen.getByLabelText('內容'), '還沒送出的詳解');

    router.query = { slug: ['law', '114'] };
    view.rerender(
      <ToastProvider>
        <AppStateProvider>
          <CloudSyncProvider>
            <ExamsPage questions={[lawQuestion, secondLawQuestion]} />
          </CloudSyncProvider>
        </AppStateProvider>
      </ToastProvider>,
    );
    expect(screen.getByRole('link', { name: /^第 1 題/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('內容')).not.toBeInTheDocument();

    router.query = { slug: examsSlug(lawQuestion.id), tab: 'discussion' };
    view.rerender(
      <ToastProvider>
        <AppStateProvider>
          <CloudSyncProvider>
            <ExamsPage questions={[lawQuestion, secondLawQuestion]} />
          </CloudSyncProvider>
        </AppStateProvider>
      </ToastProvider>,
    );
    expect(screen.getByLabelText('內容')).toHaveTextContent('還沒送出的詳解');
    openTab(/^題目$/);
    expect(
      screen.getByText('law-114-01 B').closest('label')!.querySelector('[aria-checked="true"]'),
    ).not.toBeNull();
  });

  it('moves to a subject whose paper has not loaded yet', () => {
    router.query = {};
    const view = renderPage({ questions: [lawQuestion, environmentRef] });
    const summary = screen.getByRole('button', { name: '展開科目與年度' });

    fireEvent.click(screen.getByRole('link', { name: /建築環境控制/ }));
    expect(router.push).toHaveBeenCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['env', '114', '1'] } },
      undefined,
      levelMove,
    );

    // There, the page is all there with the selector in place, and a card waits for the question.
    router.query = { slug: ['env', '114', '1'] };
    view.rerender(
      page({ questions: [lawQuestion, environmentRef], questionBankStatus: 'loading' }),
    );
    expect(screen.getByRole('button', { name: '展開科目與年度' })).toBe(summary);
    expect(summary).toHaveTextContent('建築環境控制・114 年');
    expect(screen.getByRole('tablist', { name: '題目分頁' })).toBeInTheDocument();
    expect(pendingCard()).toHaveTextContent('正在載入題目內容…');
    expect(screen.queryByText('law-114-01 題幹')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: '正在載入題目' }),
    ).not.toBeInTheDocument();
  });

  it('waits for the router before showing the question in the address', () => {
    router.isReady = false;

    renderPage({ questionBankStatus: 'loading' });

    expect(
      screen.getByRole('heading', { name: '正在載入題目' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '科目' })).toBeInTheDocument();
    expect(screen.queryByText('law-114-01 題幹')).not.toBeInTheDocument();
  });

  it('keeps local text posting available when Firebase is not configured', async () => {
    renderPage();
    openTab(/討論區/);

    const navigator = screen.getByRole('complementary', {
      name: '詳解討論題號導覽',
    });
    const contentColumn = screen.getByRole('main');
    expect(navigator).not.toHaveTextContent('分享解題觀念');
    expect(contentColumn).toHaveTextContent('共享內容');
    expect(contentColumn).toHaveTextContent('分享解題觀念');

    fillRichEditor(screen.getByLabelText('內容'), '本機備援投稿');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));

    expect(await screen.findByText('本機備援投稿')).toBeInTheDocument();
    expect(
      screen.getByText('Firebase 尚未設定，投稿內容僅儲存在這台裝置。'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    fillRichEditor(screen.getByLabelText('編輯投稿內容'), '修改後的本機投稿');
    expect(screen.getByLabelText('編輯投稿內容')).toHaveTextContent('修改後的本機投稿');
  });

  it('keeps an edit under way, and its undo, when 編輯 is pressed again on that post', async () => {
    renderPage();
    openTab(/討論區/);
    fillRichEditor(screen.getByLabelText('內容'), '本機備援投稿');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    await screen.findByText('本機備援投稿');
    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    const box = screen.getByLabelText('編輯投稿內容');
    fillRichEditor(box, '改到一半的投稿');
    expect(screen.getByRole('button', { name: '編輯投稿復原' })).toBeEnabled();
    // 編輯 stays beside the post while it is being edited.
    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    expect(screen.getByLabelText('編輯投稿內容')).toBe(box);
    expect(box).toHaveTextContent('改到一半的投稿');
    expect(screen.getByRole('button', { name: '編輯投稿復原' })).toBeEnabled();
  });

  it('shows the question number and supports bold formatting in the composer', () => {
    renderPage();

    expect(screen.getByRole('heading', { name: '第 1 題' })).toBeInTheDocument();
    openTab(/討論區/);
    const textarea = screen.getByLabelText('內容');
    fillRichEditor(textarea, '粗體內容');
    selectRichEditor(textarea, 0, 4);
    fireEvent.click(
      screen.getByRole('button', { name: '切換投稿選取文字的粗體格式' }),
    );
    expect(textarea.querySelector('strong')).toHaveTextContent('粗體內容');
  });

  it('allows essay discussion without answer choices or difficult marking', () => {
    router.query = { slug: examsSlug(writtenQuestion.id) };
    renderPage({ questions: [lawQuestion, writtenQuestion] });

    expect(screen.getByRole('heading', { name: '申論第 1 題' })).toBeInTheDocument();
    expect(screen.getByText('申論題')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '題目選項' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '標記為難題' })).not.toBeInTheDocument();
    openTab(/討論區/);
    expect(screen.getByRole('button', { name: '送出共享投稿' })).toBeInTheDocument();
  });

  it('asks for confirmation before reporting a post', async () => {
    const user = userEvent.setup();
    renderPage();
    openTab(/討論區/);
    fillRichEditor(screen.getByLabelText('內容'), '需要檢舉的投稿');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    await screen.findByText('需要檢舉的投稿');

    await user.click(screen.getByRole('button', { name: '檢舉' }));
    const cancel = await screen.findByRole('alertdialog');
    expect(cancel).toHaveTextContent('檢舉這則內容？');
    await user.click(within(cancel).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '檢舉' })).toBeEnabled();
    expect(screen.queryByText('已送出檢舉')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '檢舉' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: '確認檢舉' }));
    expect(await screen.findByRole('button', { name: '已檢舉' })).toBeDisabled();
    expect(await screen.findByText('已送出檢舉')).toBeInTheDocument();
  });

  it('keeps the edit actions below the editor', async () => {
    renderPage();
    openTab(/討論區/);
    fillRichEditor(screen.getByLabelText('內容'), '要編輯的投稿');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    await screen.findByText('要編輯的投稿');

    fireEvent.click(screen.getByRole('button', { name: '編輯' }));
    const actions = screen.getByRole('button', { name: '儲存修改' }).parentElement!;
    expect(actions.className).toMatch(/editActions/);
    expect(within(actions).getByRole('button', { name: '取消' })).toBeInTheDocument();
  });

  it('hides the answer until 看解答 and then reveals it with a verdict', () => {
    renderPage();

    expect(screen.getByRole('tablist', { name: '題目分頁' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '題目' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('radiogroup', { name: '題目選項' })).toBeInTheDocument();
    expect(document.querySelector('[data-accepted]')).toBeNull();
    expect(screen.queryByText(/正確答案/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '看解答' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '看解答' }));

    const answers = screen.getByRole('region', { name: '題目選項' });
    expect(within(answers).getByRole('listitem', { name: /正確選項 A/ })).toBeInTheDocument();
    const verdict = screen.getByText('正確答案：A').closest('[role="status"]');
    expect(verdict).toHaveFocus();
    expect(verdict).not.toHaveTextContent('你的答案');
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '看解答' })).not.toBeInTheDocument();
  });

  it('judges a chosen option, resets, and never saves an answer', async () => {
    renderPage();

    fireEvent.click(screen.getByText('law-114-01 B').closest('label')!);
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));

    const verdict = screen.getByText('答錯了').closest('[role="status"]');
    expect(verdict).toHaveTextContent('正確答案：A・你的答案：B');
    expect(verdict).toHaveFocus();
    const answers = screen.getByRole('region', { name: '題目選項' });
    expect(within(answers).getByRole('listitem', { name: /你的答案 B/ })).toBeInTheDocument();
    expect(within(answers).getByRole('listitem', { name: /正確選項 A/ })).toBeInTheDocument();
    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
      expect(stored.answers ?? {}).toEqual({});
      expect(stored.attempts ?? []).toEqual([]);
    });

    fireEvent.click(screen.getByRole('button', { name: '重新作答' }));
    expect(screen.queryByText(/正確答案/)).not.toBeInTheDocument();
    expect(document.querySelector('[data-accepted]')).toBeNull();
    expect(
      screen.getAllByRole('radio').every((radio) => radio.getAttribute('aria-checked') === 'false'),
    ).toBe(true);

    fireEvent.click(screen.getByText('law-114-01 A').closest('label')!);
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(screen.getByText('答對了')).toBeInTheDocument();
  });

  it('tracks 看解答 as revealed without a selection and as answered with one', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(analytics.trackPractice.mock.calls).toEqual([['answer_revealed', 'exams', 'law']]);

    fireEvent.click(screen.getByRole('button', { name: '重新作答' }));
    fireEvent.click(screen.getByText('law-114-01 B').closest('label')!);
    expect(analytics.trackPractice).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(analytics.trackPractice).toHaveBeenLastCalledWith('question_answered', 'exams', 'law');
  });

  it('tracks an essay question as revealed, under its own subject', () => {
    router.query = { slug: examsSlug(writtenQuestion.id) };
    renderPage({ questions: [lawQuestion, writtenQuestion] });

    fireEvent.click(screen.getByRole('button', { name: '看解答' }));

    expect(analytics.trackPractice.mock.calls).toEqual([['answer_revealed', 'exams', 'structure']]);
  });

  it('reveals only the explanation for an essay question', () => {
    router.query = { slug: examsSlug(writtenQuestion.id) };
    renderPage({ questions: [lawQuestion, writtenQuestion] });

    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '詳解' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));

    expect(screen.getByRole('heading', { name: '詳解' })).toBeInTheDocument();
    expect(screen.getByText('目前尚無詳解。')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '題目選項' })).not.toBeInTheDocument();
    expect(screen.queryByText(/正確答案/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '收起解答' }));
    expect(screen.queryByRole('heading', { name: '詳解' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    fireEvent.click(screen.getByRole('button', { name: '到討論區看看' }));
    expect(screen.getByRole('button', { name: '送出共享投稿' })).toBeInTheDocument();
    expect(router.replace).toHaveBeenCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: examsSlug(writtenQuestion.id), tab: 'discussion' } },
      undefined,
      { shallow: true, scroll: false },
    );
  });

  it('shows the built-in and shared explanations only after revealing', async () => {
    renderPage({ questions: [{ ...lawQuestion, explanation: '內建詳解內容' }] });
    openTab(/討論區/);
    fillRichEditor(screen.getByLabelText('內容'), '共享的詳解');
    fireEvent.click(screen.getByRole('button', { name: '送出共享投稿' }));
    await screen.findByText('共享的詳解');
    expect(screen.getByRole('tab', { name: /討論區/ })).toHaveTextContent('討論區1');

    openTab(/^題目$/);
    expect(screen.queryByText('內建詳解內容')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '看解答' }));
    expect(screen.getByText('內建詳解內容')).toBeInTheDocument();
    expect(screen.getByText('共享的詳解')).toBeInTheDocument();
    expect(screen.getByText('題目詳解')).toBeInTheDocument();
    expect(screen.queryByText('目前尚無詳解。')).not.toBeInTheDocument();
  });

  it('mirrors the tab into the URL and keeps it when changing question', () => {
    renderPage({
      questions: [lawQuestion, { ...lawQuestion, id: 'law-114-02', questionNumber: 2 }],
    });

    openTab(/討論區/);
    expect(screen.getByRole('tab', { name: /討論區/ })).toHaveAttribute('aria-selected', 'true');
    expect(router.replace).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: examsSlug(lawQuestion.id), tab: 'discussion' } },
      undefined,
      { shallow: true, scroll: false },
    );

    fireEvent.click(
      within(screen.getByRole('group', { name: '題號' })).getByRole('link', { name: '第 2 題' }),
    );
    expect(router.replace).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: examsSlug('law-114-02'), tab: 'discussion' } },
      undefined,
      { shallow: true, scroll: false },
    );

    openTab(/筆記/);
    expect(router.replace).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: examsSlug(lawQuestion.id), tab: 'notes' } },
      undefined,
      { shallow: true, scroll: false },
    );
    openTab(/^題目$/);
    expect(router.replace).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: examsSlug(lawQuestion.id) } },
      undefined,
      { shallow: true, scroll: false },
    );
  });

  it('opens the tab named in the URL', () => {
    router.query = { slug: examsSlug(lawQuestion.id), tab: 'notes' };
    renderPage();

    expect(screen.getByRole('tab', { name: '筆記' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('我的筆記')).toBeInTheDocument();
    const options = screen.getByRole('region', { name: '題目選項' });
    for (const option of lawQuestion.options) expect(within(options).getByText(option)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '看解答' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('內容')).not.toBeInTheDocument();
  });

  it('saves a note from the 筆記 tab into the shared notes', async () => {
    renderPage();
    openTab(/筆記/);

    expect(screen.getByRole('heading', { name: '第 1 題' })).toBeInTheDocument();
    fillRichEditor(screen.getByLabelText('我的筆記'), '討論版裡寫的筆記');
    fireEvent.click(screen.getByRole('button', { name: '儲存筆記' }));

    expect(await screen.findByRole('region', { name: '已儲存筆記內容' })).toHaveTextContent(
      '討論版裡寫的筆記',
    );
    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      expect(stored.notes[lawQuestion.id]).toContain('討論版裡寫的筆記');
    });
    expect(screen.getByRole('tab', { name: '筆記' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: '編輯筆記' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刪除筆記' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '分享到討論版' })).toBeInTheDocument();
  });

  it('tells when no other question shares the law question topic', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [[lawQuestion.id, lawQuestion.text]],
    }));
    renderPage({ questions: [{ ...lawQuestion, fineTopic: '只有這題的考點' }] });

    const similar = screen.getByRole('region', { name: '類似題目' });
    expect(similar).toHaveTextContent('類似考題');
    expect(await within(similar).findByText('這個考點目前只有這一題。')).toBeInTheDocument();
    vi.unstubAllGlobals();
    expect(within(similar).queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows no similar-question panel for other subjects', () => {
    router.query = { slug: examsSlug(environmentQuestion.id) };
    renderPage({ questions: [lawQuestion, environmentQuestion] });

    expect(screen.getByText('env-114-01 題幹')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '類似題目' })).not.toBeInTheDocument();
    expect(screen.queryByText('類似考題')).not.toBeInTheDocument();
  });

  it('opens the 題號 drawer from the compact bar and navigates from its tiles', async () => {
    const user = userEvent.setup();
    renderPage();

    expect(screen.queryByRole('dialog', { name: '題號導覽' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '題號' }));
    const drawer = await screen.findByRole('dialog', { name: '題號導覽' });
    expect(within(drawer).getByRole('note', { name: '題號標記說明' })).toBeInTheDocument();
    const tile = within(drawer).getByRole('button', { name: '第 1 題' });
    expect(tile).toHaveAttribute('aria-pressed', 'true');

    await user.click(tile);
    expect(router.replace).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: examsSlug(lawQuestion.id) } },
      undefined,
      { shallow: true, scroll: false },
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '題號導覽' })).not.toBeInTheDocument(),
    );
  });

  it('folds the subject and year selector behind a summary button', () => {
    renderPage({ questions: [lawQuestion, environmentQuestion] });

    const summary = screen.getByRole('button', { name: '展開科目與年度' });
    expect(summary).toHaveTextContent('營建法規與實務・114 年');
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    const selector = document.getElementById(summary.getAttribute('aria-controls')!)!;
    expect(within(selector).getByRole('group', { name: '科目' })).toBeInTheDocument();

    fireEvent.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(summary);
    fireEvent.click(within(selector).getByRole('link', { name: /建築環境控制/ }));
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    // The chosen tile folds away; the keyboard waits on the summary that opens it again.
    expect(summary).toHaveFocus();
    expect(router.push).toHaveBeenLastCalledWith(
      { pathname: '/exams/[[...slug]]', query: { slug: ['env', '114', '1'] } },
      undefined,
      levelMove,
    );
  });

  it('starts the selector open where choosing is the whole task', () => {
    for (const [slug, text, expanded] of [
      [[], '選擇科目', 'true'],
      [['law'], '營建法規與實務・選擇年度', 'true'],
      [['law', '114'], '營建法規與實務・114 年', 'false'],
    ] as const) {
      router.query = slug.length ? { slug: [...slug] } : {};
      const view = renderPage({ questions: [lawQuestion, environmentQuestion] });
      const summary = screen.getByRole('button', { name: '展開科目與年度' });
      expect(summary).toHaveTextContent(text);
      expect(summary).toHaveAttribute('aria-expanded', expanded);
      // The reader's own toggle holds on this address.
      fireEvent.click(summary);
      expect(summary).toHaveAttribute('aria-expanded', expanded === 'true' ? 'false' : 'true');
      view.unmount();
    }
  });

  it('starts every address at its own default after a choice, Back included', () => {
    router.query = {};
    const view = renderPage({ questions: [lawQuestion, environmentRef] });
    const summary = screen.getByRole('button', { name: '展開科目與年度' });
    expect(summary).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByRole('link', { name: /建築環境控制/ }));
    router.query = { slug: ['env', '114', '1'] };
    view.rerender(page({ questions: [lawQuestion, environmentRef] }));
    expect(summary).toHaveAttribute('aria-expanded', 'false');

    // Back to the board: open again, where choosing is the whole task.
    router.query = {};
    view.rerender(page({ questions: [lawQuestion, environmentRef] }));
    expect(summary).toHaveAttribute('aria-expanded', 'true');

    // A fold made on the board stays there; a subject starts open on its own.
    fireEvent.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    router.query = { slug: ['law'] };
    view.rerender(page({ questions: [lawQuestion, environmentRef] }));
    expect(summary).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps the reader’s toggle while reading on through the questions', () => {
    const questions = [lawQuestion, secondLawQuestion];
    const view = renderPage({ questions });
    const summary = screen.getByRole('button', { name: '展開科目與年度' });
    fireEvent.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'true');

    // 下一題 replaces the address; the selector stays open, so nothing jumps under the finger.
    fireEvent.click(screen.getAllByRole('button', { name: '下一題' })[0]);
    router.query = { slug: examsSlug(secondLawQuestion.id) };
    view.rerender(page({ questions }));
    expect(summary).toHaveAttribute('aria-expanded', 'true');

    // A paper is another level: it starts folded, and so does the question after it.
    router.query = { slug: ['law', '114'] };
    view.rerender(page({ questions }));
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    router.query = { slug: examsSlug(lawQuestion.id) };
    view.rerender(page({ questions }));
    expect(summary).toHaveAttribute('aria-expanded', 'false');
  });
});
