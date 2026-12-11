import { useRouter } from 'next/router';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import { IconLoader2 } from '@tabler/icons-react';
import { useToast } from '@/components/ui/ui';
import { quizPracticeMode, trackPractice } from '@/lib/analytics';
import {
  loadQuestionBodies,
  useQuestionBodies,
  useSubjectFacets,
} from '@/lib/question-bank-client';
import { readStoredValue, writeStoredValue } from '@/lib/storage';
import { isSubjectId, parseYear } from '@/lib/study';
import type { SubjectId } from '@/lib/types';
import { useClientReady } from '@/lib/use-client-ready';
import { useAppState } from '@/state/app-state';
import { PracticeQuiz, type PracticeQuestionStatus } from './practice-quiz';
import { PracticeResultView } from './practice-result';
import {
  addPracticeTime,
  confirmPracticeAnswer,
  createPracticeAttempts,
  createPracticePaper,
  createPracticeSession,
  createPracticeTimer,
  DEFAULT_PRACTICE_SETTINGS,
  displayPracticeQuestion,
  hasPracticeAnswers,
  hasPracticeProgress,
  isClearedPracticeSet,
  isDefaultPracticeSettings,
  latestPracticeStamp,
  movePracticeTo,
  parsePracticeSession,
  PRACTICE_PATH,
  PRACTICE_SESSION_STORAGE_KEY,
  redoPracticeSet,
  resetPracticeAnswers,
  resolvePracticePool,
  selectPracticeOption,
  summarizePractice,
  togglePracticeElimination,
  type PracticeResult,
  type PracticeSession,
  type PracticeSettings,
} from './practice-session';
import { readEntryTag, readReloadedDepth, writeEntryTag } from './practice-history';
import {
  isReopenedPracticeSet,
  keepPracticeResult,
  keepReopenedPracticeSet,
  readKeptPracticeResult,
} from './practice-result-memory';
import { createRecordablePracticeResult, dailyActivityRecord } from './daily-practice-recording';
import { createDefaultPracticeDrawStore } from './default-practice-draw';
import { PracticeSetup } from './practice-setup';
import styles from './practice-page.module.css';
import { notifyProgressChanged } from '@/lib/progress-events';
import { stampNewPracticeSet } from '@/lib/progress-sync';
import { readChangeStamp } from './change-stamps';

type Query = Record<string, number | string>;
type SessionChange =
  PracticeSession | null | ((current: PracticeSession | null) => PracticeSession | null);

// A rewind that lands nowhere (shorter history than counted) must not hijack a later Back.
const REWIND_TIMEOUT_MS = 1000;

function removeStoredSession() {
  try {
    window.localStorage.removeItem(PRACTICE_SESSION_STORAGE_KEY);
    notifyProgressChanged(PRACTICE_SESSION_STORAGE_KEY);
  } catch {
    // The in-memory reset still works when private browsing blocks storage.
  }
}

/** `?q=` is 1-based; anything outside the set is treated as missing. */
function parseQuestionNumber(value: string | string[] | undefined, total: number) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw || !/^\d+$/.test(raw)) return null;
  const number = Number(raw);
  return number >= 1 && number <= total ? number - 1 : null;
}

function scrollToTop() {
  // 'instant' overrides the global smooth scrolling for a whole-page jump.
  window.scrollTo({ top: 0, behavior: 'instant' });
}

/**
 * The set an address of the page shows: none for a set kept cleared (finished, abandoned or put
 * away for a new draw, here or on another device, see isClearedPracticeSet), as when the set was
 * gone. Except while this tab holds its own result of that set: Back from the result shows the
 * blank set, and Forward the result again. So too, until the set is cleared again, for the set a
 * load of the result's address showed blank, and for the set whose result went when it was
 * answered again, here, in another tab or on another device, even once that is undone
 * (isReopenedPracticeSet).
 */
function shownSet(session: PracticeSession | null, result: PracticeResult | null) {
  return session &&
    isClearedPracticeSet(session) &&
    result?.session.id !== session.id &&
    !isReopenedPracticeSet(session)
    ? null
    : session;
}

/**
 * Views change under the pointer, so the second click of a double-click would
 * act on whatever appears there. Keyboard activation reports detail 0.
 */
function ignoreRepeatClick(event: MouseEvent) {
  if (event.detail <= 1) return;
  // A second click on the selected answer deliberately clears it, not a navigation.
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('label')?.querySelector('[role="radio"][aria-checked="true"]')) return;
  event.preventDefault();
  event.stopPropagation();
}

export function PracticePage() {
  const router = useRouter();
  const ready = useClientReady();
  const { dispatch, reportPersistence } = useAppState();
  const { notify } = useToast();
  const savedRecordingIds = useRef(new Set<string>());
  const [restored, setRestored] = useState(false);
  const [session, setSession] = useState<PracticeSession | null>(null);
  const [result, setResult] = useState<PracticeResult | null>(null);
  // The result stays in memory through Back/Forward; only a reload drops it.
  const [resultShown, setResultShown] = useState(false);
  const [subject, setSubject] = useState<SubjectId | null>(null);
  const [settings, setSettings] = useState<PracticeSettings>(DEFAULT_PRACTICE_SETTINGS);
  const [timer] = useState(createPracticeTimer);
  const [defaultDraws] = useState(createDefaultPracticeDrawStore);
  const pendingPaperDraw = useRef<{ subject: SubjectId; ids: string[] } | null>(null);
  // Mirrors `session` synchronously, so handlers and listeners never act on a stale copy.
  const sessionRef = useRef<PracticeSession | null>(null);
  const lastWritten = useRef<string | null>(null);
  const syncedPath = useRef<string | null>(null);
  const depth = useRef(0);
  const ownNavigations = useRef(0);
  // Entry URLs reopen subject choice; explicit question/result URLs restore progress.
  const choosing = router.query.q === undefined && router.query.view === undefined;
  const activeSubject = choosing ? subject : session?.subject ?? subject;
  const choosingRef = useRef(choosing);
  useEffect(() => { choosingRef.current = choosing; }, [choosing]);
  // The draw only counts and filters, so it reads facets. Bodies load as the reader gets there:
  // this question and the next, and the whole set for the result.
  const bank = useSubjectFacets(restored && activeSubject ? [activeSubject] : []);
  const openIds = useMemo(() => {
    if (!session || choosing) return [];
    return resultShown
      ? session.questionIds
      : session.questionIds.slice(session.currentIndex, session.currentIndex + 2);
  }, [choosing, resultShown, session]);
  const bodies = useQuestionBodies(openIds);
  const questionById = bodies.byId;
  const pool = useMemo(
    () => resolvePracticePool(subject ? bank.questions : [], subject ?? 'law', settings),
    [bank.questions, subject, settings],
  );

  const commitSession = useCallback((change: SessionChange) => {
    const next = typeof change === 'function' ? change(sessionRef.current) : change;
    if (next === sessionRef.current) return;
    sessionRef.current = next;
    setSession(next);
  }, []);

  /** Routes within the page and tags the entry once it is current. */
  const routeTo = useCallback(
    (method: 'push' | 'replace', query: Query | undefined, entryDepth: number) => {
      ownNavigations.current += 1;
      return Promise.resolve(
        router[method](
          query ? { pathname: PRACTICE_PATH, query } : PRACTICE_PATH,
          undefined,
          {
            shallow: true,
            scroll: false,
          },
        ),
      )
        .catch(() => false)
        .finally(() => {
          ownNavigations.current -= 1;
          depth.current = entryDepth;
          const current = sessionRef.current;
          writeEntryTag(current ? { set: current.id, depth: entryDepth } : null);
        });
    },
    [router],
  );

  /**
   * Leaves the current set's history: this entry becomes `query`, then Back
   * jumps to the set's first entry, which the URL sync turns into the current
   * view. Back from there leaves the page instead of visiting old questions.
   */
  const leaveSetHistory = useCallback(
    (query: Query | undefined) => {
      const back = depth.current;
      // Claimed at once: a second change arriving mid-rewind must not rewind again.
      depth.current = 0;
      void routeTo('replace', query, 0).then(() => {
        if (back <= 0) return;
        let timeout = 0;
        function landed() {
          window.clearTimeout(timeout);
          // The set's first entry shows whatever is current by now, which a
          // later change from another tab may have replaced. Every way out of
          // a set has dropped its result.
          const current = shownSet(sessionRef.current, null);
          void routeTo(
            'replace',
            current ? { q: current.currentIndex + 1 } : undefined,
            0,
          );
        }
        window.addEventListener('popstate', landed, { once: true });
        timeout = window.setTimeout(
          () => window.removeEventListener('popstate', landed),
          REWIND_TIMEOUT_MS,
        );
        window.history.go(-back);
      });
    },
    [routeTo],
  );

  useEffect(() => {
    if (!ready || restored) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      const stored = parsePracticeSession(readStoredValue(PRACTICE_SESSION_STORAGE_KEY));
      if (stored) {
        commitSession(stored);
        // Back from the hub: the result submitted before leaving is still there.
        setResult(readKeptPracticeResult(stored));
      }
      setRestored(true);
    });
    return () => {
      active = false;
    };
  }, [commitSession, ready, restored]);

  // The result outlives this page until a reload, so Back can return to it.
  useEffect(() => {
    if (restored) keepPracticeResult(result);
  }, [restored, result]);

  // Writes only when the set itself changed: not on clock ticks, and never
  // echoing back a copy that was just adopted from another tab.
  useEffect(() => {
    if (!restored) return;
    const json = session ? JSON.stringify(session) : null;
    if (json === lastWritten.current) return;
    lastWritten.current = json;
    if (json) {
      reportPersistence(
        'practice-session',
        writeStoredValue(PRACTICE_SESSION_STORAGE_KEY, json),
      );
    } else {
      removeStoredSession();
    }
  }, [reportPersistence, restored, session]);

  // Only one set exists at a time: another tab's write replaces this tab's copy.
  useEffect(() => {
    if (!restored) return;
    /** Leaves the set, as when it is gone, for the setup: `next` is the set kept, none or cleared. */
    function leave(next: PracticeSession | null) {
      timer.take();
      lastWritten.current = next ? JSON.stringify(next) : null;
      commitSession(next);
      setSubject(null);
      setResult(null);
      setResultShown(false);
      leaveSetHistory(undefined);
    }
    function adopt(event: StorageEvent) {
      if (event.key !== null && event.key !== PRACTICE_SESSION_STORAGE_KEY) return;
      const raw = event.key === null ? null : event.newValue;
      const incoming = parsePracticeSession(raw);
      const current = sessionRef.current;
      // Gone, or another set in its place: no longer the set reopened without its result.
      if (incoming?.id !== current?.id) keepReopenedPracticeSet(null);
      if (!incoming) {
        if (current) leave(null);
        return;
      }
      const held = current?.id === incoming.id ? current : null;
      // A tab showing the result of the set, which it finished itself, keeps showing it.
      const showsResult = Boolean(held && result && resultShown);
      // Finished, abandoned or redrawn in another tab or on another device (kept cleared, see
      // isClearedPracticeSet), after anything this tab held of it: this tab leaves it as when the
      // set is gone.
      if (
        isClearedPracticeSet(incoming) &&
        !(held && readChangeStamp(incoming.resetAt) <= readChangeStamp(held.resetAt)) &&
        !showsResult
      ) {
        if (current) {
          leave(incoming);
        } else {
          lastWritten.current = JSON.stringify(incoming);
          commitSession(incoming);
        }
        return;
      }
      // Redone there (重做) after anything this tab held of it: started again, so shown from its
      // open question like a set drawn there, not as this tab's question emptied in place. Only a
      // redo gives the start the stamp of the clear (redoPracticeSet; a merge keeps both while the
      // redo is the last clear): a start merely later than this tab's copy, as when an old-release
      // tab dropped the stamps from it, is no redo.
      const restarted =
        held !== null &&
        !showsResult &&
        readChangeStamp(incoming.resetAt) === readChangeStamp(incoming.startAt) &&
        readChangeStamp(incoming.startAt) > latestPracticeStamp(held);
      if (held && !restarted) {
        // Same set: take its answers, keep this tab on its own question.
        const merged = { ...incoming, currentIndex: choosingRef.current ? incoming.currentIndex : held.currentIndex };
        const pending = timer.peek();
        if (pending) {
          // Two visible windows on one question count its time once.
          timer.discount(
            pending.questionId,
            (incoming.elapsedSeconds[pending.questionId] ?? 0) -
              (held.elapsedSeconds[pending.questionId] ?? 0),
          );
        }
        lastWritten.current = JSON.stringify(merged);
        commitSession(merged);
        if (result && hasPracticeAnswers(incoming)) {
          // Answered again elsewhere: the old result's 重做 must not wipe that. The set stays
          // shown as with the result, even once that is undone there (shownSet).
          keepReopenedPracticeSet(merged);
          setResult(null);
          setResultShown(false);
          if (router.query.view === 'result') {
            void routeTo('replace', { q: merged.currentIndex + 1 }, depth.current);
          }
        }
        return;
      }
      // Another set, or this one started again.
      timer.take();
      lastWritten.current = JSON.stringify(incoming);
      commitSession(incoming);
      setResult(null);
      setResultShown(false);
      // Other tabs may update the saved set, but cannot select a subject in setup.
      if (choosingRef.current) return;
      leaveSetHistory({ q: incoming.currentIndex + 1 });
    }
    window.addEventListener('storage', adopt);
    return () => window.removeEventListener('storage', adopt);
  }, [
    commitSession,
    leaveSetHistory,
    restored,
    result,
    resultShown,
    routeTo,
    router.query.view,
    timer,
  ]);

  // Saves the running clock when the page is hidden, closed or left, so a
  // reload keeps the time without saving every second.
  useEffect(() => {
    if (!restored) return;
    function saveClock() {
      const pending = timer.take();
      const current = sessionRef.current;
      if (!pending || !current) return;
      const next = addPracticeTime(current, pending);
      if (next === current) return;
      const json = JSON.stringify(next);
      lastWritten.current = json;
      reportPersistence(
        'practice-session',
        writeStoredValue(PRACTICE_SESSION_STORAGE_KEY, json),
      );
      commitSession(next);
    }
    function saveWhenHidden() {
      if (document.visibilityState === 'hidden') saveClock();
    }
    window.addEventListener('pagehide', saveClock);
    document.addEventListener('visibilitychange', saveWhenHidden);
    return () => {
      window.removeEventListener('pagehide', saveClock);
      document.removeEventListener('visibilitychange', saveWhenHidden);
      saveClock();
    };
  }, [commitSession, reportPersistence, restored, timer]);

  // The URL follows the buttons, and the state follows the URL whenever it
  // changes on its own: navigator links, Back/Forward, or a load. Reacting
  // only to a changed path keeps a just-submitted result from being hidden
  // before its own URL arrives.
  useEffect(() => {
    if (!restored || !router.isReady || syncedPath.current === router.asPath) return;
    const firstVisit = syncedPath.current === null;
    syncedPath.current = router.asPath;
    // Our own route changes already match the state; routeTo tags them.
    if (ownNavigations.current > 0) return;
    const { q, view, subject: chosen, category, from, to } = router.query;
    // A load of the result's address lands on the set kept cleared all the same (see below), and
    // the page goes on showing that set for the rest of this load, as with its result (shownSet).
    if (firstVisit && view === 'result' && !result) keepReopenedPracticeSet(sessionRef.current);
    const current = shownSet(sessionRef.current, result);
    if (!current || (q === undefined && view === undefined)) {
      // No set, nothing to rewind. Never count here: an own replace whose
      // promise settled before this effect ran also arrives untagged.
      depth.current = 0;
      // A link can open the setup with a subject chosen; 考題分析's also brings its
      // year range and category.
      const setupLink = [category, from, to].some((value) => value !== undefined);
      // The first render already has no subject. Do not enqueue a redundant reset
      // that could overwrite a user selecting a subject immediately after hydration.
      if (isSubjectId(chosen) || setupLink || (current && !firstVisit)) {
        void Promise.resolve().then(() => {
          setSubject(isSubjectId(chosen) ? chosen : null);
          setResultShown(false);
          if (!setupLink) return;
          setSettings((latest) => ({
            ...latest,
            category: typeof category === 'string' && category ? category : 'all',
            fromYear: parseYear(from) ?? undefined,
            toYear: parseYear(to) ?? undefined,
          }));
        });
      }
      if (q !== undefined || view !== undefined || chosen !== undefined || setupLink) {
        void routeTo('replace', undefined, 0);
      } else {
        writeEntryTag(null);
      }
      return;
    }
    const tag = readEntryTag();
    const stale = Boolean(tag && tag.set !== current.id);
    // Back/Forward land on tagged entries; a navigator link adds an untagged one.
    let entryDepth: number;
    if (tag && !stale) entryDepth = tag.depth;
    else if (firstVisit) entryDepth = tag ? 0 : readReloadedDepth(current.id);
    else entryDepth = depth.current + 1;
    depth.current = entryDepth;

    if (stale) {
      // An entry of a set that is gone: show this set, never reread its question.
      void routeTo('replace', { q: current.currentIndex + 1 }, entryDepth);
      return;
    }
    if (view === 'result') {
      // Results live only in memory, so a reload lands on the blank set, from
      // its first question unless it has already been answered again.
      if (!result) {
        void routeTo(
          'replace',
          { q: (hasPracticeAnswers(current) ? current.currentIndex : 0) + 1 },
          entryDepth,
        );
        return;
      }
      writeEntryTag({ set: current.id, depth: entryDepth });
      void Promise.resolve().then(() => setResultShown(true));
      return;
    }
    const index = parseQuestionNumber(q, current.questionIds.length);
    if (index === null) {
      void routeTo('replace', { q: current.currentIndex + 1 }, entryDepth);
    } else {
      writeEntryTag({ set: current.id, depth: entryDepth });
    }
    void Promise.resolve().then(() => {
      setResultShown(false);
      if (index === null || index === sessionRef.current?.currentIndex) return;
      const pending = timer.take();
      commitSession(
        (latest) => latest && movePracticeTo(addPracticeTime(latest, pending), index),
      );
    });
  }, [
    commitSession,
    restored,
    result,
    routeTo,
    router.asPath,
    router.isReady,
    router.query,
    timer,
  ]);

  const currentId = session?.questionIds[session.currentIndex];
  const sourceQuestion = currentId ? questionById.get(currentId) : undefined;
  const currentOrder = currentId ? session?.optionOrders[currentId] : undefined;
  const currentQuestion = useMemo(
    () =>
      sourceQuestion ? displayPracticeQuestion(sourceQuestion, currentOrder) : undefined,
    [sourceQuestion, currentOrder],
  );
  const currentAnswered = Boolean(currentId && session?.answers[currentId]);
  const view = !restored
    ? 'loading'
    : !session || choosing
      ? 'setup'
      : result && resultShown
        ? 'result'
        : 'question';
  const timing = view === 'question' && Boolean(currentQuestion) && !currentAnswered;

  useEffect(() => {
    if (!timing || !currentId) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') timer.tick(currentId);
    }, 1000);
    return () => window.clearInterval(interval);
  }, [currentId, timer, timing]);

  function navigate(
    method: 'push' | 'replace',
    query: Query | undefined,
    entryDepth: number,
  ) {
    void routeTo(method, query, entryDepth);
    scrollToTop();
  }

  function clearResult() {
    setResult(null);
    setResultShown(false);
  }

  /** Answers, selections or strike-outs would be lost: ask first. */
  function confirmDiscard(
    message = '確定要放棄目前的題組並回到設定嗎？作答進度會清除。',
  ) {
    const current = sessionRef.current;
    return (
      !current ||
      !(hasPracticeProgress(current) || timer.getSeconds() > 0) ||
      window.confirm(message)
    );
  }

  function changeSubject(next: SubjectId) {
    setSubject(next);
    // Years and categories differ per subject; the count and options carry over.
    setSettings((current) => ({
      ...current,
      fromYear: undefined,
      toYear: undefined,
      category: 'all',
    }));
  }

  function drawPracticeSet(selectedSubject: SubjectId) {
    const isDefault = isDefaultPracticeSettings(settings);
    const candidates = isDefault
      ? defaultDraws.choose(selectedSubject, pool.candidates, pool.count)
      : pool.candidates;
    return {
      isDefault,
      session: createPracticeSession({ ...pool, candidates }, selectedSubject, settings.shuffleOptions),
    };
  }

  function startPractice() {
    if (!subject || !pool.count || !confirmDiscard('開始新題組會取代未完成的練習進度，確定要繼續嗎？')) return;
    timer.take();
    clearResult();
    const draw = drawPracticeSet(subject);
    if (draw.isDefault) defaultDraws.record(subject, draw.session.questionIds);
    // Stamped after the set it replaces here, whatever the clocks say.
    commitSession(stampNewPracticeSet(draw.session));
    trackPractice('practice_start', quizPracticeMode(), subject);
    // The setup entry becomes the set's first: Back from question 1 leaves the page.
    navigate('replace', { q: 1 }, 0);
  }

  async function makePaper() {
    if (!subject) throw new Error('請先選擇科目。');
    // A separate draw: the paper never becomes the online set.
    pendingPaperDraw.current = null;
    const draw = drawPracticeSet(subject);
    const paper = createPracticePaper(draw.session, await loadQuestionBodies(draw.session.questionIds));
    if (draw.isDefault) pendingPaperDraw.current = { subject, ids: draw.session.questionIds };
    return paper;
  }

  function paperDownloaded() {
    const draw = pendingPaperDraw.current;
    pendingPaperDraw.current = null;
    if (draw) defaultDraws.record(draw.subject, draw.ids);
  }

  function goTo(index: number) {
    const current = sessionRef.current;
    if (!current) return;
    const next = Math.max(0, Math.min(index, current.questionIds.length - 1));
    if (next === current.currentIndex) return;
    const pending = timer.take();
    commitSession(
      (latest) => latest && movePracticeTo(addPracticeTime(latest, pending), next),
    );
    navigate('push', { q: next + 1 }, depth.current + 1);
  }

  /**
   * Answering again after going Back from a result starts over, so that result goes. The set
   * stays shown as with the result, even once the change is undone (shownSet).
   */
  function changeAnswers(change: (current: PracticeSession) => PracticeSession) {
    if (result) {
      keepReopenedPracticeSet(sessionRef.current);
      clearResult();
    }
    commitSession((current) => (current ? change(current) : current));
  }

  function confirmAnswer() {
    if (!currentQuestion) return;
    // Counted before grading: an answered question takes no more time.
    const pending = timer.take();
    const answers = sessionRef.current?.answers;
    changeAnswers((current) =>
      confirmPracticeAnswer(addPracticeTime(current, pending), currentQuestion),
    );
    // The time alone can replace the session, but only a new answer replaces `answers`.
    const confirmed = sessionRef.current;
    if (confirmed && confirmed.answers !== answers) {
      trackPractice(
        'question_answered',
        quizPracticeMode(confirmed.reviewSource),
        confirmed.subject,
      );
    }
  }

  function submit() {
    const current = sessionRef.current;
    if (!current) return;
    const timed = addPracticeTime(current, timer.take());
    commitSession(timed);
    const { unanswered } = summarizePractice(timed);
    if (
      unanswered &&
      !window.confirm(
        `還有 ${unanswered} 題尚未確認答案，這些題目不會計入正確率。確定要完成練習嗎？`,
      )
    ) {
      return;
    }
    trackPractice('practice_complete', quizPracticeMode(timed.reviewSource), timed.subject);
    // The opt-in applies only to daily draws, not difficult/wrong subject reviews.
    const completed = createRecordablePracticeResult(timed, questionById);
    if (timed.reviewSource) {
      for (const record of createPracticeAttempts(timed, questionById)) {
        dispatch({ type: 'save-attempt', ...record });
      }
    } else {
      for (const record of completed.recording?.records ?? []) {
        const activity = dailyActivityRecord(record.attempt);
        if (activity) dispatch({ type: 'save-attempt', attempt: activity, results: {} });
      }
    }
    setResult(completed);
    setResultShown(true);
    commitSession(resetPracticeAnswers(timed));
    navigate('push', { view: 'result' }, depth.current + 1);
  }

  function saveDailyPractice() {
    const recording = result?.recording;
    if (!recording || recording.status === 'saved' || !recording.records.length) return;
    const key = recording.records[0].attempt.id;
    if (savedRecordingIds.current.has(key)) return;
    savedRecordingIds.current.add(key);
    for (const record of recording.records) dispatch({ type: 'save-attempt', ...record });
    setResult(current => current && current.recording?.records[0]?.attempt.id === key
      ? { ...current, recording: { ...current.recording, status: 'saved' } } : current);
    notify('已加入每日練習履歷');
  }

  function skipDailyPractice() {
    setResult(current => current?.recording && current.recording.status !== 'saved'
      ? { ...current, recording: { ...current.recording, status: 'skipped' } } : current);
  }

  function abandon() {
    const current = sessionRef.current;
    if (!current || !confirmDiscard()) return;
    timer.take();
    setSubject(null);
    clearResult();
    // Kept cleared, not removed: the clear goes up as a change of every question, so another
    // device's answers from before it do not come back (resetPracticeAnswers).
    commitSession(resetPracticeAnswers(current));
    leaveSetHistory(undefined);
    scrollToTop();
  }

  function retrySet() {
    const current = sessionRef.current;
    if (
      !current ||
      (hasPracticeAnswers(current) &&
        !confirmDiscard('這組題目已有新的作答進度，確定要清除並重做嗎？'))
    ) {
      return;
    }
    timer.take();
    clearResult();
    commitSession(redoPracticeSet(current));
    trackPractice('practice_start', quizPracticeMode(current.reviewSource), current.subject);
    navigate('replace', { q: 1 }, depth.current);
  }

  function newDraw() {
    const current = sessionRef.current;
    const answered = Boolean(current && hasPracticeAnswers(current));
    if (answered && !confirmDiscard()) return;
    timer.take();
    setSubject(null);
    clearResult();
    // A set with answers is kept cleared, as 放棄 keeps it. One without (finished already) stays
    // as it is: clearing it again would also clear another device's answers made since.
    if (current && answered) commitSession(resetPracticeAnswers(current));
    leaveSetHistory(undefined);
    scrollToTop();
  }

  let content;
  if (view === 'loading') {
    content = (
      <div className={styles.loading}>
        <IconLoader2 size={26} aria-hidden="true" />
        <span>正在讀取練習進度…</span>
      </div>
    );
  } else if (view === 'setup') {
    content = (
      <PracticeSetup
        subject={subject}
        settings={settings}
        pool={pool}
        questions={bank.questions}
        loading={bank.status === 'loading'}
        loadFailed={bank.status === 'error'}
        onRetry={bank.retry}
        onSubjectChange={changeSubject}
        onSettingsChange={setSettings}
        onStart={startPractice}
        onMakePaper={makePaper}
        onPaperDownloaded={paperDownloaded}
        resume={session && !isClearedPracticeSet(session) && (hasPracticeProgress(session) || session.currentIndex > 0) ? {
          subject: session.subject,
          index: session.currentIndex + 1,
          total: session.questionIds.length,
          onResume: () => navigate('replace', { q: session.currentIndex + 1 }, 0),
        } : undefined}
      />
    );
  } else if (view === 'result' && result) {
    content = (
      <PracticeResultView
        result={result}
        questionById={questionById}
        bodyStatus={bodies.status}
        onRetryBodies={bodies.retry}
        onRetry={retrySet}
        onNewDraw={newDraw}
        onSave={saveDailyPractice}
        onSkip={skipDailyPractice}
      />
    );
  } else if (session && currentId) {
    const status: PracticeQuestionStatus = currentQuestion
      ? 'ready'
      : bodies.status === 'loading'
        ? 'loading'
        : bodies.status === 'error'
          ? 'error'
          : 'missing';
    content = (
      <PracticeQuiz
        session={session}
        question={currentQuestion}
        status={status}
        timer={timer}
        onRetry={bodies.retry}
        onSelect={(selected) =>
          changeAnswers((current) => selectPracticeOption(current, currentId, selected))
        }
        onToggleEliminated={(option, clearSelected) =>
          changeAnswers((current) =>
            togglePracticeElimination(current, currentId, option, clearSelected),
          )
        }
        onConfirm={confirmAnswer}
        onGoTo={goTo}
        onSubmit={submit}
        onAbandon={abandon}
      />
    );
  }

  return (
    <div className={view === 'question' || view === 'result' ? `${styles.root} ${styles.fullWidth}` : styles.root} onClickCapture={ignoreRepeatClick}>
      {content}
    </div>
  );
}
