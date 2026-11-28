import { describe, expect, it } from 'vitest';
import {
  dailyLimitMessage,
  discussionPaper,
  discussionPaperOf,
  discussionPaperOfPrefix,
  discussionPausedMessage,
  discussionPostDto,
  parseDiscussionPostDto,
  parseDiscussionReplyDto,
  publicImages,
  sortNewestFirst,
} from '@/lib/discussion-posts';
import {
  createCloudDiscussionPostData,
  createCloudDiscussionPostEditData,
  deduplicateAuthorExplanations,
  normalizeDiscussionContent,
  parseCloudDiscussionPost,
  parseCloudDiscussionReply,
} from '@/lib/shared-discussions';

const timestamp = {
  toDate: () => new Date('2026-08-05T08:00:00.000Z'),
};

const httpsImage = {
  id: 'image-1',
  name: '詳解.png',
  type: 'image/png',
  dataUrl: 'https://storage.example.com/detail.png',
};

describe('shared discussion parsing', () => {
  it('retains note indentation and blank lines when publishing or editing, but rejects whitespace-only text', () => {
    const content = '\n  第一行\n\n\t第二行  對齊 **重點**\n';
    expect(normalizeDiscussionContent(content)).toBe(content);
    expect(
      createCloudDiscussionPostEditData(normalizeDiscussionContent(content), []).content,
    ).toBe(content);
    expect(normalizeDiscussionContent(' \n\t ')).toBe('');
  });

  it('includes the images field the old rules required for text posts', () => {
    expect(
      createCloudDiscussionPostData({
        questionId: 'law-114-01',
        type: 'explanation',
        content: '純文字詳解',
        images: [],
        authorId: 'user-1',
        createdAt: timestamp,
      }),
    ).toEqual({
      questionId: 'law-114-01',
      type: 'explanation',
      content: '純文字詳解',
      images: [],
      authorId: 'user-1',
      authorName: '匿名使用者',
      createdAt: timestamp,
      deleted: false,
    });
  });

  it('normalizes legacy post fields when editing discussion content', () => {
    expect(createCloudDiscussionPostEditData('修正後的詳解', [])).toEqual({
      content: '修正後的詳解',
      images: [],
      deleted: false,
    });
  });

  it('shows only the newest explanation from the same author', () => {
    const base = {
      questionId: 'law-114-01',
      type: 'explanation' as const,
      content: '新版',
      images: [],
      createdAt: '2026-08-25T00:00:00.000Z',
      likes: 0,
      replies: [],
      reported: false,
      authorId: 'user-1',
    };
    expect(
      deduplicateAuthorExplanations([
        { ...base, id: 'new' },
        { ...base, id: 'old', content: '舊版' },
        { ...base, id: 'other', authorId: 'user-2' },
        { ...base, id: 'question', type: 'question' as const },
      ]).map((post) => post.id),
    ).toEqual(['new', 'other', 'question']);
  });

  it('sorts newest first by ISO time, keeping the order of equal times', () => {
    expect(
      sortNewestFirst([
        { id: 'a', createdAt: '2026-11-01T00:00:00.000Z' },
        { id: 'b', createdAt: '2026-11-03T00:00:00.000Z' },
        { id: 'c', createdAt: '2026-11-01T00:00:00.000Z' },
      ]).map((item) => item.id),
    ).toEqual(['b', 'a', 'c']);
  });

  it('accepts a published text post and normalizes its public fields', () => {
    expect(
      parseCloudDiscussionPost('post-1', {
        questionId: 'law-114-01',
        type: 'explanation',
        content: '共享詳解',
        images: [httpsImage],
        authorId: 'user-1',
        authorName: '匿名使用者',
        createdAt: timestamp,
        deleted: false,
      }),
    ).toMatchObject({
      id: 'post-1',
      questionId: 'law-114-01',
      content: '共享詳解',
      createdAt: '2026-08-05T08:00:00.000Z',
      likes: 0,
      replies: [],
      images: [
        expect.objectContaining({
          name: '詳解.png',
          dataUrl: 'https://storage.example.com/detail.png',
        }),
      ],
    });
  });

  it('hides deleted or malformed posts', () => {
    expect(
      parseCloudDiscussionPost('post-1', {
        questionId: 'law-114-01',
        type: 'explanation',
        content: '',
        authorId: 'user-1',
        createdAt: timestamp,
        deleted: true,
      }),
    ).toBeNull();
    expect(parseCloudDiscussionPost('post-2', { content: '缺少欄位' })).toBeNull();
    expect(
      parseCloudDiscussionPost('post-3', {
        questionId: 'law-114-01',
        type: 'rumor',
        content: '不明類型',
        authorId: 'user-1',
      }),
    ).toBeNull();
  });

  it("keeps a post without a time in its place by the document's own creation time", () => {
    const createTime = { toDate: () => new Date('2026-08-01T00:00:00.000Z') };
    expect(
      parseCloudDiscussionPost(
        'post-1',
        {
          questionId: 'law-114-01',
          type: 'question',
          content: '早期提問',
          authorId: 'u',
        },
        createTime,
      )?.createdAt,
    ).toBe('2026-08-01T00:00:00.000Z');
  });

  it('shows only complete https images, never data: URLs', () => {
    expect(
      publicImages([
        httpsImage,
        { ...httpsImage, id: 'local', dataUrl: 'data:image/png;base64,aGVsbG8=' },
        { id: 'partial', dataUrl: 'https://storage.example.com/partial.png' },
        null,
      ]),
    ).toEqual([httpsImage]);
    expect(publicImages('not a list')).toEqual([]);
  });

  it('accepts valid replies and rejects replies without an author', () => {
    expect(
      parseCloudDiscussionReply('reply-1', {
        content: '補充說明',
        authorId: 'user-1',
        createdAt: timestamp,
      }),
    ).toMatchObject({
      id: 'reply-1',
      content: '補充說明',
      authorId: 'user-1',
      createdAt: '2026-08-05T08:00:00.000Z',
    });
    expect(
      parseCloudDiscussionReply('reply-2', {
        content: '沒有作者',
        createdAt: timestamp,
      }),
    ).toBeNull();
  });
});

describe('discussion posts across the API', () => {
  const dto = {
    id: 'post-1',
    questionId: 'law-114-01',
    type: 'supplement',
    content: '補充',
    images: [httpsImage],
    createdAt: '2026-08-05T08:00:00.000Z',
    authorId: 'user-1',
    authorName: '匿名使用者',
  };

  it('reads a post from the API as the lists show it, and back in one field order', () => {
    const post = parseDiscussionPostDto({ ...dto, extra: 'ignored' });
    expect(post).toEqual({ ...dto, likes: 0, replies: [], reported: false });
    expect(JSON.stringify(discussionPostDto(post!))).toBe(JSON.stringify(dto));
    // A name the server left blank still shows as anonymous.
    expect(parseDiscussionPostDto({ ...dto, authorName: ' ' })?.authorName).toBe(
      '匿名使用者',
    );
  });

  it('drops a post from the API that cannot be shown', () => {
    expect(parseDiscussionPostDto({ ...dto, id: '' })).toBeNull();
    expect(parseDiscussionPostDto({ ...dto, type: 'rumor' })).toBeNull();
    expect(parseDiscussionPostDto({ ...dto, createdAt: 'yesterday' })).toBeNull();
    expect(parseDiscussionPostDto({ ...dto, content: 5 })).toBeNull();
    expect(parseDiscussionPostDto(null)).toBeNull();
    expect(
      parseDiscussionPostDto({
        ...dto,
        images: [{ ...httpsImage, dataUrl: 'http://insecure.example.com/a.png' }],
      })?.images,
    ).toEqual([]);
  });

  it('reads replies from the API only with an author', () => {
    const reply = {
      id: 'reply-1',
      content: '回覆',
      createdAt: '2026-08-05T08:00:00.000Z',
      authorId: 'user-1',
    };
    expect(parseDiscussionReplyDto(reply)).toEqual(reply);
    expect(parseDiscussionReplyDto({ ...reply, authorId: undefined })).toBeNull();
  });

  it('names catalog papers in one spelling only', () => {
    expect(discussionPaper('law', '114')).toEqual({
      subject: 'law',
      year: 114,
      prefix: 'law-114-',
    });
    for (const [subject, year] of [
      ['law', '0114'],
      ['law', '114.0'],
      ['law', '099'],
      ['law', '116'],
      ['art', '114'],
      ['LAW', '114'],
    ]) {
      expect(discussionPaper(subject, year), `${subject}/${year}`).toBeNull();
    }
    expect(discussionPaperOf('env-100-written-01')).toEqual({
      subject: 'env',
      year: 100,
      prefix: 'env-100-',
    });
    expect(discussionPaperOf('law-114-1')).toBeNull();
    expect(discussionPaperOf('law-099-01')).toBeNull();
    expect(discussionPaperOfPrefix('structure-105-')?.prefix).toBe('structure-105-');
    expect(discussionPaperOfPrefix('law-114')).toBeNull();
  });

  it('says until when writes wait, rounded up to the minute in local time', () => {
    const morning = new Date(2026, 10, 28, 8, 0).getTime();
    const at = new Date(2026, 10, 28, 15, 59, 30).getTime();
    expect(discussionPausedMessage(at, morning)).toBe(
      '今天的雲端額度已用完，16:00 後可以再發文。',
    );
    expect(discussionPausedMessage(new Date(2026, 10, 28, 9, 5).getTime(), morning)).toBe(
      '今天的雲端額度已用完，09:05 後可以再發文。',
    );
    // After 16:00 here the reset is tomorrow's 16:00.
    expect(
      discussionPausedMessage(
        new Date(2026, 10, 29, 16, 0).getTime(),
        new Date(2026, 10, 28, 20, 0).getTime(),
      ),
    ).toBe('今天的雲端額度已用完，明天 16:00 後可以再發文。');
  });

  it('says when a daily count starts again: today before the reset, 明天 after it', () => {
    const reset = new Date(2026, 10, 28, 16, 0).getTime();
    expect(
      dailyLimitMessage(
        '今天的發文次數已達上限。',
        reset,
        new Date(2026, 10, 28, 10, 0).getTime(),
      ),
    ).toBe('今天的發文次數已達上限，16:00 後可以再試。');
    expect(
      dailyLimitMessage(
        '今天的按讚次數已達上限。',
        new Date(2026, 10, 29, 16, 0).getTime(),
        new Date(2026, 10, 28, 17, 0).getTime(),
      ),
    ).toBe('今天的按讚次數已達上限，明天 16:00 後可以再試。');
  });
});
