import { useState } from 'react';
import {
  IconChevronDown,
  IconCircleCheck,
  IconMessages,
  IconMinus,
  IconNotebook,
  IconX,
} from '@tabler/icons-react';
import { QuestionPrompt } from '@/components/content/content';
import { CopyQuestionButton } from '@/components/copy-question-button';
import {
  appendImageFiles,
  ImageAttachments,
} from '@/components/image-attachments';
import { DifficultButton } from '@/components/difficult-button';
import { QuestionAnswerPanel } from '@/components/question-answer-panel';
import { AttachmentGallery } from '@/components/image-attachments';
import { MoreDiscussionPosts } from '@/components/more-discussion-posts';
import { RichText } from '@/components/rich-text';
import { RichTextEditor } from '@/components/rich-text-editor-lazy';
import { Button, useToast } from '@/components/ui/ui';
import {
  formatCorrectAnswer,
  isQuestionCorrect,
} from '@/lib/study';
import { discussionPausedMessage } from '@/lib/discussion-posts';
import { noteTextDraft, type NoteTextDraft } from '@/lib/note-drafts';
import {
  useDiscussionPublisher,
  useSharedDiscussions,
} from '@/lib/shared-discussions';
import type { ImageAttachment, Question, QuizAttempt } from '@/lib/types';
import { useAppState } from '@/state/app-state';
import styles from './attempt-review.module.css';

export type ReviewQuestion = Pick<
  Question,
  'id' | 'year' | 'questionNumber' | 'text' | 'options' | 'answerKey'
> &
  Partial<Pick<Question, 'content' | 'explanation'>>;

export function countWrongAttemptsThrough(
  currentAttempt: QuizAttempt,
  question: ReviewQuestion,
  attempts: readonly QuizAttempt[],
) {
  const candidates = attempts.some((candidate) => candidate.id === currentAttempt.id)
    ? attempts
    : [...attempts, currentAttempt];
  // Every record up to this one counts, mock exams and 每日抽題練習 alike, as on 常錯題目.
  return candidates.filter((candidate) => {
    if (candidate.submittedAt > currentAttempt.submittedAt) return false;
    const selected = candidate.answers[question.id];
    return selected !== undefined && !isQuestionCorrect(question, selected);
  }).length;
}

export function AttemptReview({
  attempt,
  questions,
  embedded = false,
  anchorPrefix,
  showDifficultActions = false,
}: {
  attempt: QuizAttempt;
  questions: readonly ReviewQuestion[];
  embedded?: boolean;
  anchorPrefix?: string;
  showDifficultActions?: boolean;
}) {
  const { state, dispatch } = useAppState();

  return (
    <section
      className={styles.reviewSection}
      data-embedded={embedded || undefined}
      aria-label="完整作答紀錄"
    >
      <header className={styles.reviewHeader}>
        <div>
          <span>完整對答案</span>
          <h2>逐題作答結果</h2>
        </div>
        <strong>共 {questions.length} 題</strong>
      </header>
      <div className={styles.reviewList}>
        {questions.map((question) => {
          const selected = attempt.answers[question.id];
          const selectedAnswer =
            selected === undefined
              ? '未作答'
              : String.fromCharCode(65 + selected);
          const questionCorrect = isQuestionCorrect(question, selected);
          // A blank 一律給分 question scores in a mock exam; 每日抽題練習 counts only answers.
          const result =
            selected === undefined &&
            (attempt.mode === 'practice' || question.answerKey.kind !== 'all-credit')
              ? 'unanswered'
              : questionCorrect
                ? 'correct'
                : 'wrong';
          const wrongAttemptCount = result === 'wrong'
            ? countWrongAttemptsThrough(attempt, question, state.attempts)
            : 0;
          return (
            <article
              key={question.id}
              id={anchorPrefix ? `${anchorPrefix}-${question.id}` : undefined}
              data-question-id={question.id}
              data-result={result}
            >
              <span
                className={styles.reviewStatus}
                aria-label={
                  result === 'correct'
                    ? '答對'
                    : result === 'wrong'
                      ? '答錯'
                      : '未作答'
                }
              >
                {result === 'correct' ? (
                  <IconCircleCheck size={19} stroke={2.2} aria-hidden="true" />
                ) : result === 'wrong' ? (
                  <IconX size={19} stroke={2.2} aria-hidden="true" />
                ) : (
                  <IconMinus size={19} stroke={2.2} aria-hidden="true" />
                )}
              </span>
              <div className={styles.reviewContent}>
                <div className={styles.reviewQuestionHeader}>
                  <span>
                    {question.year} 年・第 {question.questionNumber} 題
                  </span>
                  {wrongAttemptCount >= 2 ? (
                    <strong className={styles.repeatWrong}>已答錯 {wrongAttemptCount} 次</strong>
                  ) : null}
                  <CopyQuestionButton question={question} />
                  {showDifficultActions ? (
                    <DifficultButton
                      active={state.difficultQuestionIds.includes(question.id)}
                      onClick={() =>
                        dispatch({
                          type: 'toggle-difficult',
                          questionId: question.id,
                        })
                      }
                    />
                  ) : null}
                </div>
                {question.content ? (
                  <div className={styles.reviewPrompt}>
                    <QuestionPrompt
                      question={{ content: question.content }}
                      compact
                    />
                  </div>
                ) : (
                  <strong>{question.text || '圖片題目'}</strong>
                )}
                <p>
                  你的答案：{selectedAnswer}
                  <b>標準答案：{formatCorrectAnswer(question)}</b>
                </p>
              </div>
              <ReviewDiscussion question={question} />
              <ReviewOptions question={question} selected={selected} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function ReviewOptions({ question, selected }: { question: ReviewQuestion; selected: number | undefined }) {
  // An 80-question result must not initialize 80 editors. Keep an opened draft mounted
  // when collapsed again, so toggling the disclosure cannot discard unsaved notes.
  const [opened, setOpened] = useState(false);
  return (
    <details className={styles.reviewOptions} onToggle={event => {
      if (event.currentTarget.open) setOpened(true);
    }}>
      <summary>
        <span>檢視完整選項與筆記</span>
        <IconChevronDown size={17} stroke={2} aria-hidden="true" />
      </summary>
      {opened ? <>
        <QuestionAnswerPanel question={question} heading={null}
          ariaLabel={`第 ${question.questionNumber} 題完整選項`} selectedIndex={selected} showStatusLabels />
        <ReviewNoteEditor question={question} />
      </> : null}
    </details>
  );
}

function ReviewDiscussion({ question }: { question: ReviewQuestion }) {
  // Keep the loaded pages on collapse, but subscribe to a question only while its row is open.
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);

  return (
    <section className={styles.reviewDiscussion}>
      <button type="button" onClick={() => {
        setOpen((current) => !current);
        setOpened(true);
      }}>
        {open ? '收合詳解與討論' : '顯示詳解與討論'}
        <IconMessages size={15} stroke={2} aria-hidden="true" />
      </button>
      {opened ? <ReviewDiscussionContent question={question} open={open} /> : null}
    </section>
  );
}

function ReviewDiscussionContent({
  question,
  open,
}: {
  question: ReviewQuestion;
  open: boolean;
}) {
  // Only post text and images show here, so replies, likes and reports are not read.
  // The row reads its own question on first open.
  const shared = useSharedDiscussions(open ? question.id : null, {
    reactions: false,
    questionOnly: true,
    waitForServer: true,
  });
  const hasExplanation = Boolean(question.explanation?.trim());

  if (!open) return null;

  return (
    <>
      {hasExplanation || shared.posts.length ? (
        <div className={styles.reviewDiscussionContent}>
          {hasExplanation ? (
            <article>
              <strong>題目詳解</strong>
              <p><RichText>{question.explanation!}</RichText></p>
            </article>
          ) : null}
          {shared.posts.map((post) => (
            <article key={post.id}>
              {post.content ? <p><RichText>{post.content}</RichText></p> : null}
              <AttachmentGallery images={post.images} />
            </article>
          ))}
        </div>
      ) : null}
      <MoreDiscussionPosts discussion={shared} />
      {shared.loading ? (
        <p role="status">正在載入詳解與討論…</p>
      ) : shared.error ? (
        <p role="alert">{shared.error}</p>
      ) : !hasExplanation && !shared.posts.length && !shared.hasMorePosts ? (
        <p>尚未有詳解或討論。</p>
      ) : null}
    </>
  );
}

export function ReviewNoteEditor({ question }: { question: ReviewQuestion }) {
  const { state, dispatch } = useAppState();
  const { notify } = useToast();
  const discussion = useDiscussionPublisher(question.id);
  const [sharing, setSharing] = useState(false);
  // Only what the user changed: the rest shows the saved note, so a newer one from another
  // device shows too, and saving it untouched makes no new version. Text changed back to the
  // saved note is no change either (see noteTextDraft).
  const [draftText, setDraftText] = useState<NoteTextDraft>();
  const [draftImages, setDraftImages] = useState<ImageAttachment[]>();
  const savedContent = state.notes[question.id] ?? '';
  const content = draftText?.content ?? savedContent;
  const images = draftImages ?? state.noteImages[question.id] ?? [];

  function dropDraft() {
    setDraftText(undefined);
    setDraftImages(undefined);
  }

  function saveNote() {
    dispatch({
      type: 'save-note',
      questionId: question.id,
      content,
      images,
    });
    dropDraft();
    notify(content.trim() || images.length ? '筆記已儲存' : '筆記已刪除');
  }

  async function shareNote() {
    if (sharing) return;
    const trimmed = content.trim();
    if (!trimmed && !images.length) {
      notify('尚無可分享的筆記', undefined, 'info');
      return;
    }
    dispatch({
      type: 'save-note',
      questionId: question.id,
      content,
      images,
    });
    dropDraft();
    setSharing(true);
    try {
      const result = await discussion.publish('explanation', content, images);
      notify(
        '筆記已分享到討論版',
        discussion.enabled && images.length
          ? result.imagesShared
            ? '文字與圖片已同步共享。'
            : '文字已共享；圖片僅保存在本機筆記。'
          : undefined,
        discussion.enabled && images.length && !result.imagesShared ? 'info' : 'success',
      );
    } catch (reason) {
      notify(
        '分享失敗',
        reason instanceof Error ? reason.message : '請稍後再試。',
        'error',
      );
    } finally {
      setSharing(false);
    }
  }

  return (
    <section className={styles.reviewNote} aria-label={`第 ${question.questionNumber} 題我的筆記`}>
      <header>
        <span>
          <IconNotebook size={16} stroke={2} aria-hidden="true" />
          我的筆記
        </span>
        <small>登入後同步文字筆記・圖片保存在本機</small>
      </header>
      <RichTextEditor
        value={content}
        onChange={(next) =>
          setDraftText((current) => noteTextDraft(current, next, savedContent))
        }
        ariaContext={`第 ${question.questionNumber} 題`}
        ariaLabel={`第 ${question.questionNumber} 題筆記內容`}
        onPasteImages={(files) => {
          void appendImageFiles(images, files).then((result) => {
            setDraftImages(result.images);
            const pasted = result.images.length > images.length;
            notify(
              pasted ? '已貼上筆記圖片' : '無法貼上圖片',
              result.error || undefined,
              pasted ? (result.error ? 'info' : 'success') : 'error',
            );
          });
        }}
        placeholder="在檢討答案時記下法條、公式或易錯觀念，也可以直接貼上截圖…"
      />
      <ImageAttachments
        images={images}
        onChange={setDraftImages}
        label="上傳筆記圖片"
      />
      {discussion.paused && discussion.pausedUntil != null ? (
        <small role="status">{discussionPausedMessage(discussion.pausedUntil)}</small>
      ) : null}
      <footer>
        <Button disabled={sharing || discussion.paused} onClick={() => void shareNote()}>
          <IconMessages size={16} stroke={2} aria-hidden="true" />
          {sharing ? '正在分享…' : '分享到討論版'}
        </Button>
        <Button variant="primary" onClick={saveNote}>儲存筆記</Button>
      </footer>
    </section>
  );
}
