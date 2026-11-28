import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PrivacyPage } from './privacy-page';

afterEach(cleanup);

describe('PrivacyPage', () => {
  it('leaves the page title to the topbar and lists its sections in order', () => {
    render(<PrivacyPage />);

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
    ).toEqual([
      '存在你的瀏覽器',
      '登入後同步的資料',
      '你送出的內容',
      '網站公告',
      '使用統計',
      '不想被統計',
      '聯絡方式',
    ]);
  });

  it.each([
    [
      'Google 如何使用這些資料 ↗',
      'https://policies.google.com/technologies/partner-sites?hl=zh-TW',
    ],
    ['Google Analytics 停用外掛 ↗', 'https://tools.google.com/dlpage/gaoptout?hl=zh-TW'],
  ])('opens %s in a new tab', (name, href) => {
    render(<PrivacyPage />);

    const link = screen.getByRole('link', { name });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer');
  });

  it('sends questions to the Threads page inside the site', () => {
    render(<PrivacyPage />);

    const link = screen.getByRole('link', { name: 'Threads' });
    expect(link).toHaveAttribute('href', '/threads');
    expect(link).not.toHaveAttribute('target');
  });

  it('keeps the words around its inline links', () => {
    render(<PrivacyPage />);

    expect(document.body).toHaveTextContent(
      '可以安裝 Google 提供的 Google Analytics 停用外掛 ↗，或使用會阻擋統計工具的瀏覽器擴充功能。兩種方式都不影響網站功能。',
    );
    expect(document.body).toHaveTextContent(
      '對隱私權有疑問，或想刪除雲端上的資料，請到 Threads 告訴我們。本政策更新時會修改上方日期。',
    );
  });

  it('says what leaves the browser beyond the synced study data', () => {
    render(<PrivacyPage />);

    // Everything a signed-in account syncs, unfinished practice included (users/{uid}/progress).
    expect(document.body).toHaveTextContent(
      '作答紀錄、未完成的練習進度、文字筆記、難題標記以及字體大小和配色設定',
    );
    // The browser reaches Firebase's database only through the site's server.
    expect(document.body).toHaveTextContent(
      '字體大小和配色設定會經由網站的伺服器同步到 Firebase（Google 的雲端服務）',
    );
    // Shared posts are text only: a note's images never leave the browser.
    expect(document.body).toHaveTextContent(
      '筆記裡的圖片只存在瀏覽器，不會同步；把筆記分享到討論版時也只分享文字，圖片不會上傳。',
    );
    expect(document.body).not.toHaveTextContent('圖片會一起上傳');
    expect(document.body).toHaveTextContent(
      'Firebase 會保存你 Google 帳號的 Email、名稱和大頭貼',
    );
    expect(document.body).toHaveTextContent('能看出哪些投稿、回覆和按讚來自同一個帳號。');
    // What the server keeps per account besides the content (users/{uid}/meta/*).
    expect(document.body).toHaveTextContent(
      '伺服器會記下每個帳號投稿、回覆、按讚、檢舉、編輯和刪除的次數（保留最近一次使用那天的數字），以及最後一次投稿和回覆的時間',
    );
    expect(document.body).toHaveTextContent('伺服器也會記下每一類資料最後變更的時間');
  });

  it('says announcements are checked from time to time and receipts go through the site server', () => {
    render(<PrivacyPage />);

    expect(document.body).toHaveTextContent('網站開啟時會定期檢查公告。');
    expect(document.body).toHaveTextContent(
      '網站的伺服器把該代碼對應的公告顯示、已讀紀錄及總人次存在 Firebase，不連結你的 Google 帳號。',
    );
    // True before and after the deny-all rules are published: until then the old rules still
    // let anyone read the totals, so the page claims only what the site itself does.
    expect(document.body).toHaveTextContent(
      '公告是公開的；網站不顯示總人次或個別紀錄，只有網站維護者會查看。',
    );
    expect(document.body).not.toHaveTextContent('可公開讀取');
    expect(document.body).not.toHaveTextContent('都不公開');
  });
});
