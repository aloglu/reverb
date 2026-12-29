import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  diffTypedRecall,
  extractClozeAnswers,
  type RatingValue,
  type RecallMode,
  type StudyMode,
  type TypedRecallResult,
  hasClozeBlanks,
  spokenCardText,
} from '@reverb/shared';
import { ApiError, apiFetch, type StudyCardItem } from '../lib/api';
import {
  afterFailure,
  createClientReviewId,
  enqueueReview,
  flushPendingReviews,
  getPendingReviewCount,
  removePendingReview,
} from '../lib/offlineQueue';
import type { ShowToast } from '../lib/toast';
import { playClick, playPaperFlip } from '../lib/sound';
import { formatWait, msUntilShowable, pickWaiting, type WaitingCard } from '../lib/sessionQueue';
import { useScreenReady, useScreenShown } from '../components/ScreenStage';
import { SheetModal } from '../components/ModalPortal';
import { StudyCardEdit, type StudyCardEditHandle } from './StudyCardEdit';
import { DEAL, PLAIN, Swap, UNDEAL } from '../components/Swap';
import { RollNumber } from '../components/RollNumber';
import { Reveal } from '../components/Field';
import { canAutoFocus, usePresence } from '../lib/presence';
import { MenuButton } from '../components/MenuButton';
import { SpeakerButton } from '../components/SpeakerButton';
import { Icon } from './create/icons';
import { CardBackContent, CardFrontContent } from '../components/CardFace';
import { cardSpeechUrl, readyClip, speakCard, stopSpeech, unlockSpeechAudio, type SpeechState, type SpeechStatus } from '../lib/speech';
import { deviceVoiceOnly, settingsData } from '../lib/settingsData';

interface StudyScreenProps {
  userId: string;
  stackId: string | null;
  stackName: string | null;
  defaultRecall: RecallMode;
  showIntervals: boolean;
  textToSpeech: boolean;
  reducedMotion: boolean;
  /** The learn ahead limit, in minutes. */
  learnAheadMinutes: number;
  /** Open in Free Practice ("Practice Anyway" on the home screen). */
  startInPractice?: boolean;
  /** Cards due now in this session's scope (this stack, or all stacks). */
  dueHere: number;
  /** Cards due now in all stacks. */
  totalDue: number;
  onStudyAll: () => void;
  onDone: () => void;
  /** An answer changed the counts. `soon`: the session is near its end, which shows them. */
  onReviewed: (soon: boolean) => void;
  /** The server says that the session has ended. */
  onSignedOut: () => void;
  onToast: ShowToast;
}

/** One showing of a card. A card answered "Again" is shown again as a new entry. */
type QueueItem = StudyCardItem & {
  /** Unique for each showing; the card id for the first one. */
  entryKey?: string;
  /** For a repeat: the queue position of the answer that sent the card back. */
  fromIdx?: number;
};

interface UndoEntry {
  idx: number;
  cardId: string;
  clientReviewId: string;
  reviewLogId?: string;
  pendingPromise: Promise<void>;
  /** The server can never save this answer (its card is gone), so there is nothing to undo there. */
  refused?: boolean;
}

const RATINGS: { value: RatingValue; label: string; dir: number; pitch: number }[] = [
  { value: 1, label: 'Again', dir: -1.1, pitch: 220 },
  { value: 2, label: 'Hard', dir: -0.8, pitch: 310 },
  { value: 3, label: 'Good', dir: 1, pitch: 440 },
  { value: 4, label: 'Easy', dir: 1.25, pitch: 560 },
];

export function StudyScreen({
  userId,
  stackId,
  stackName,
  defaultRecall,
  showIntervals,
  textToSpeech,
  reducedMotion,
  learnAheadMinutes,
  startInPractice = false,
  dueHere,
  totalDue,
  onStudyAll,
  onDone,
  onReviewed,
  onSignedOut,
  onToast,
}: StudyScreenProps) {
  const [studyMode, setStudyMode] = useState<StudyMode>(startInPractice ? 'free' : 'fsrs');
  const [recallMode, setRecallMode] = useState<RecallMode>(defaultRecall);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const queueRef = useRef<QueueItem[]>([]);
  queueRef.current = queue;
  // Cards answered with a short learning step, until they come back (see lib/sessionQueue).
  const waitingRef = useRef<WaitingCard<QueueItem>[]>([]);
  const [waitingCount, setWaitingCount] = useState(0);
  const [waitTick, setWaitTick] = useState(0);
  const entrySeqRef = useRef(0);
  const sessionStartRef = useRef(Date.now());
  const learnAheadMs = learnAheadMinutes * 60_000;
  const [initialLoading, setInitialLoading] = useState(true);
  // A new deal (mode switch, Keep Going). It changes only when a different card comes first:
  // the same card stays where it is.
  const [dealEpoch, setDealEpoch] = useState(0);
  /** The card on screen, for loadQueue: the same card stays when a new deal starts with it. */
  const currentKeyRef = useRef<string | null>(null);
  const [speechStatus, setSpeechStatus] = useState<SpeechStatus>(
    () => settingsData().speechStatus ?? { configured: false, tag: '' },
  );
  const [speechCheck, setSpeechCheck] = useState(0);
  useScreenReady(!initialLoading);
  // Phones: lock the outer Study screen to the viewport height only once Study is on screen,
  // so a scrolled previous page (like Today) does not jump to the top while playing its exit.
  const screenShown = useScreenShown();
  useLayoutEffect(() => {
    if (!screenShown) return;
    document.documentElement.classList.add('study-locked');
    document.body.classList.add('study-locked');
    return () => {
      document.documentElement.classList.remove('study-locked');
      document.body.classList.remove('study-locked');
    };
  }, [screenShown]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [idx, setIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [exitingDir, setExitingDir] = useState<number | null>(null);
  const [pressedKey, setPressedKey] = useState<RatingValue | null>(null);
  const [hintShown, setHintShown] = useState(false);
  const [typedInput, setTypedInput] = useState('');
  const [diffResult, setDiffResult] = useState<TypedRecallResult | null>(null);
  const [results, setResults] = useState<(RatingValue | null)[]>([]);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [undoing, setUndoing] = useState(false);
  const [editing, setEditing] = useState(false);
  const editRef = useRef<StudyCardEditHandle>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [speechState, setSpeechState] = useState<SpeechState>('idle');
  const [speechRate, setSpeechRate] = useState(1);
  const [speakerFree, setSpeakerFree] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const keySpeakRef = useRef<{ slow: boolean; timer: number | null } | null>(null);


  const cardShownAtRef = useRef<number>(Date.now());
  const reqSeqRef = useRef(0);
  const advanceTimerRef = useRef<number | null>(null);
  // The last card of the session flies off: the rating keys leave with it, and
  // the session end then needs no exit of its own (see the Swap below).
  const lastOutRef = useRef(false);
  const flipTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (advanceTimerRef.current) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    if (flipTimerRef.current) {
      window.clearTimeout(flipTimerRef.current);
      flipTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  /** Load the queue. `keepWaiting`: "Keep going" keeps the cards that wait to come back. */
  const loadQueue = useCallback(async (keepWaiting = false) => {
    clearTimers();
    const seq = ++reqSeqRef.current;
    setLoadError(null);
    try {
      await flushPendingReviews(userId);
      const params = new URLSearchParams({ mode: studyMode });
      if (stackId) params.set('stackId', stackId);
      const data = await apiFetch<{ queue: StudyCardItem[] }>(`/api/study/queue?${params.toString()}`);
      if (seq !== reqSeqRef.current) return;
      setQueue(data.queue);
      setResults(new Array(data.queue.length).fill(null));
      const loaded = new Set(data.queue.map((c) => c.id));
      // The undo history starts again, so a kept card is no longer linked to an answer (fromIdx -1).
      waitingRef.current = keepWaiting
        ? waitingRef.current
            .filter((w) => !loaded.has(w.card.id))
            .map((w) => ({ ...w, fromIdx: -1, card: { ...w.card, fromIdx: -1 } }))
        : [];
      setWaitingCount(waitingRef.current.length);
      sessionStartRef.current = Date.now();
      setUndoStack([]);
      setIdx(0);
      setFlipped(false);
      setExitingDir(null);
      setHintShown(false);
      setTypedInput('');
      setDiffResult(null);
      const first = data.queue[0]?.id ?? null;
      if (first === null || first !== currentKeyRef.current) setDealEpoch((n) => n + 1);
      cardShownAtRef.current = Date.now();
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : 'Could not load study queue');
    } finally {
      if (seq === reqSeqRef.current) setInitialLoading(false);
    }
  }, [clearTimers, stackId, studyMode, userId]);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  useEffect(() => {
    if (!textToSpeech) return;
    let live = true;
    const cache = settingsData();
    async function refresh() {
      if (cache.speechSave) await cache.speechSave;
      if (!live || cache !== settingsData()) return;
      try {
        const status = await apiFetch<SpeechStatus>('/api/speech/status');
        if (!live || cache !== settingsData()) return;
        cache.speechStatus = status;
        setSpeechStatus(status);
      } catch {
        // Offline, a previously played card can still use its cached recording.
        if (live && cache.speechStatus) setSpeechStatus(cache.speechStatus);
      }
    }
    void refresh();
    return () => {
      live = false;
    };
  }, [textToSpeech, speechCheck]);

  // Unlock the shared Audio element on the first tap in Study so a later hold can start sound on iOS.
  useEffect(() => {
    if (!textToSpeech) return;
    const onFirstTap = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest('.speech-key')) return;
      unlockSpeechAudio(deviceVoiceOnly());
      window.removeEventListener('click', onFirstTap, true);
    };
    window.addEventListener('click', onFirstTap, true);
    return () => window.removeEventListener('click', onFirstTap, true);
  }, [textToSpeech]);

  // Stop speech when leaving the screen or hiding the tab.
  useEffect(() => {
    const onHide = () => {
      if (document.hidden) stopSpeech();
    };
    const onPageHide = () => stopSpeech();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      stopSpeech();
    };
  }, []);

  const current = queue[idx];
  const visibleSide: 'front' | 'back' = flipped ? 'back' : 'front';
  const spokenText = current ? spokenCardText(current, visibleSide) : '';

  const currentKey = current ? (current.entryKey ?? current.id) : null;
  useEffect(() => {
    stopSpeech();
    if (keySpeakRef.current?.timer !== null && keySpeakRef.current?.timer !== undefined) {
      window.clearTimeout(keySpeakRef.current.timer);
    }
    keySpeakRef.current = null;
  }, [currentKey, flipped, editing, optionsOpen]);

  const currentId = current?.id;
  useEffect(() => {
    if (!textToSpeech || !speechStatus.configured || !currentId || !spokenText) return;
    void readyClip(cardSpeechUrl(currentId, visibleSide, speechStatus.tag, spokenText));
  }, [currentId, speechStatus.configured, speechStatus.tag, spokenText, textToSpeech, visibleSide]);

  const handleSpeak = useCallback(
    (rate: number) => {
      if (!textToSpeech || !current || !spokenText) return;
      setSpeechRate(rate);
      speakCard({
        cardId: current.id,
        side: visibleSide,
        text: spokenText,
        rate,
        configured: speechStatus.configured,
        tag: speechStatus.tag,
        onState: setSpeechState,
        onNoVoice: () => onToast('No voice is available on this device.', 'info'),
        onAiFailed: () => setSpeechCheck((n) => n + 1),
      });
    },
    [current, onToast, speechStatus.configured, speechStatus.tag, spokenText, textToSpeech, visibleSide],
  );
  // A card is back (undo, a waiting card, a new session): the mark of the last card goes.
  if (current && exitingDir === null) lastOutRef.current = false;
  currentKeyRef.current = current ? (current.entryKey ?? current.id) : null;
  // Typed recall: the field takes the focus when the mode turns on mid-card.
  const typedRef = useRef<HTMLInputElement>(null);
  // The Free Practice badge pops in beside the stack name and shrinks back out.
  const practiceBadge = usePresence(studyMode === 'free', 260);
  useEffect(() => {
    if (canAutoFocus() && recallMode === 'type' && !flipped && !optionsOpen && !editing) {
      typedRef.current?.focus({ preventScroll: true });
    }
  }, [recallMode, flipped, optionsOpen, editing]);

  /** Put a waiting card at queue position `at`, if one is due (or may be shown early there). */
  const insertWaitingAt = useCallback(
    (at: number, queueLength: number) => {
      const k = pickWaiting(waitingRef.current, at, queueLength, Date.now(), learnAheadMs);
      if (k < 0) return false;
      const [item] = waitingRef.current.splice(k, 1);
      setWaitingCount(waitingRef.current.length);
      setQueue((prev) => [...prev.slice(0, at), item.card, ...prev.slice(at)]);
      setResults((prev) => [...prev.slice(0, at), null, ...prev.slice(at)]);
      return true;
    },
    [learnAheadMs],
  );

  // At the end of the queue, a waiting card comes back when it is within the learn ahead limit.
  useEffect(() => {
    if (current || queue.length === 0 || waitingCount === 0 || exitingDir !== null) return;
    const wait = msUntilShowable(waitingRef.current, Date.now(), learnAheadMs);
    if (wait === null) return;
    if (wait === 0) {
      if (insertWaitingAt(idx, queue.length)) {
        setFlipped(false);
        cardShownAtRef.current = Date.now();
      }
      return;
    }
    // Wake up when the card may be shown, and every 30 s to keep "comes back in …" current.
    const timer = window.setTimeout(() => setWaitTick((n) => n + 1), Math.min(wait + 50, 30_000));
    return () => window.clearTimeout(timer);
  }, [current, exitingDir, idx, insertWaitingAt, learnAheadMs, queue.length, waitTick, waitingCount]);

  /** Compare what was typed with the answer. Nothing typed: nothing to compare. */
  const checkTyped = useCallback((): TypedRecallResult | null => {
    if (!current || recallMode !== 'type' || typedInput.trim() === '') return null;
    const expected = current.cardType === 'cloze' ? extractClozeAnswers(current.front).join(' ') : current.back;
    return diffTypedRecall(typedInput, expected);
  }, [current, recallMode, typedInput]);

  const flipCard = useCallback(() => {
    if (!current || exitingDir !== null) return;
    stopSpeech();
    // A typed answer counts, also when the card turns by a tap or by Show Answer instead of Enter.
    if (!flipped) setDiffResult(checkTyped());
    playPaperFlip();
    setFlipped(!flipped);
  }, [checkTyped, current, exitingDir, flipped]);

  const commitRating = useCallback(
    async (rating: RatingValue) => {
      if (!current || exitingDir !== null || undoing) return;
      stopSpeech();
      const meta = RATINGS.find((r) => r.value === rating);
      playClick(meta?.pitch ?? 400, 0.042);

      const currentIdx = idx;
      const elapsedMs = Math.min(3_600_000, Math.max(0, Date.now() - cardShownAtRef.current));
      const clientReviewId = createClientReviewId();
      const payload = {
        userId,
        cardId: current.id,
        rating,
        mode: studyMode,
        recallMode,
        elapsedMs,
        clientReviewedAt: Date.now(),
        clientReviewId,
      };

      const advanceCard = () => {
        insertWaitingAt(currentIdx + 1, queueRef.current.length);
        setIdx((i) => i + 1);
        setFlipped(false);
        setExitingDir(null);
        setHintShown(false);
        setTypedInput('');
        setDiffResult(null);
        cardShownAtRef.current = Date.now();
      };

      const nearEnd = currentIdx + 3 >= queueRef.current.length;
      setResults((prev) => prev.map((r, i) => (i === currentIdx ? rating : r)));

      if (advanceTimerRef.current) {
        window.clearTimeout(advanceTimerRef.current);
        advanceTimerRef.current = null;
      }

      if (reducedMotion) {
        advanceCard();
      } else {
        lastOutRef.current =
          currentIdx + 1 >= queueRef.current.length &&
          pickWaiting(waitingRef.current, currentIdx + 1, queueRef.current.length, Date.now(), learnAheadMs) < 0;
        const flyRaw =
          typeof window !== 'undefined'
            ? window.getComputedStyle(document.documentElement).getPropertyValue('--study-fly-ms').trim()
            : '';
        const flyMs = flyRaw.endsWith('ms')
          ? parseFloat(flyRaw)
          : flyRaw.endsWith('s')
            ? parseFloat(flyRaw) * 1000
            : 380;
        setExitingDir(meta?.dir ?? 1);
        advanceTimerRef.current = window.setTimeout(() => {
          advanceTimerRef.current = null;
          advanceCard();
        }, Number.isFinite(flyMs) && flyMs > 0 ? flyMs : 380);
      }

      const entry: UndoEntry = {
        idx: currentIdx,
        cardId: current.id,
        clientReviewId,
        pendingPromise: Promise.resolve(),
      };

      entry.pendingPromise = (async () => {
        try {
          const res = await apiFetch<{
            ok: boolean;
            reviewLogId?: string;
            leech?: boolean;
            lapses?: number;
            requeue?: { due: number; intervals: Record<RatingValue, string> } | null;
          }>('/api/study/review', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          if (res.reviewLogId) entry.reviewLogId = res.reviewLogId;
          if (res.requeue) {
            // The card is in a learning step that ends today: it comes back in this session.
            const repeat: QueueItem = {
              ...current,
              intervals: res.requeue.intervals,
              entryKey: `${current.id}#${++entrySeqRef.current}`,
              fromIdx: currentIdx,
            };
            waitingRef.current.push({ card: repeat, due: res.requeue.due, fromIdx: currentIdx });
            setWaitingCount(waitingRef.current.length);
          }
          if (res.leech) {
            onToast(`Leech: you forgot this card ${res.lapses} times. Rewrite it or pause it.`);
          }
          onReviewed(nearEnd);
          // The server answers again: send the answers it missed.
          if (getPendingReviewCount(userId) > 0) void flushPendingReviews(userId);
        } catch (err) {
          const status = err instanceof ApiError ? err.status : 0;
          const next = afterFailure(status);
          if (next === 'refused') {
            entry.refused = true;
            onToast('This card was deleted, so your answer was not saved', 'error');
            return;
          }
          enqueueReview(payload);
          if (next === 'sign-in') onSignedOut();
          else if (status === 0) onToast('Offline: answer kept on this device and sent later', 'info');
          else onToast('Server problem: answer kept on this device and sent later', 'error');
        }
      })();

      setUndoStack((prev) => [...prev.slice(-19), entry]);
      await entry.pendingPromise;
    },
    [current, exitingDir, idx, insertWaitingAt, learnAheadMs, onReviewed, onSignedOut, onToast, recallMode, reducedMotion, studyMode, undoing, userId],
  );

  const handleUndo = useCallback(async () => {
    if (undoing || undoStack.length === 0) return;
    stopSpeech();
    const entry = undoStack[undoStack.length - 1];
    setUndoing(true);
    clearTimers();
    try {
      await entry.pendingPromise;
      const removedFromOffline = removePendingReview(entry.clientReviewId);
      let restoredIntervals: Record<RatingValue, string> | undefined;
      if (!removedFromOffline && !entry.refused) {
        const res = await apiFetch<{ ok: boolean; intervals?: Record<RatingValue, string> }>('/api/study/undo', {
          method: 'POST',
          body: JSON.stringify({
            reviewLogId: entry.reviewLogId,
            clientReviewId: entry.clientReviewId,
          }),
        });
        restoredIntervals = res.intervals;
      }

      // The undone answer no longer sends the card back: drop its repeat, waiting or already in the queue.
      // A repeat is always after entry.idx, and nothing after entry.idx is answered yet.
      waitingRef.current = waitingRef.current.filter((w) => w.fromIdx !== entry.idx);
      setWaitingCount(waitingRef.current.length);
      const dropped = new Set(
        queueRef.current.flatMap((c, i) => (i > entry.idx && c.fromIdx === entry.idx ? [i] : [])),
      );
      setQueue((prev) =>
        prev
          .filter((_, i) => !dropped.has(i))
          .map((c, i) =>
            restoredIntervals && i === entry.idx && c.id === entry.cardId ? { ...c, intervals: restoredIntervals } : c,
          ),
      );
      setUndoStack((prev) => prev.slice(0, -1));
      setResults((prev) => prev.filter((_, i) => !dropped.has(i)).map((r, i) => (i === entry.idx ? null : r)));
      setIdx(entry.idx);
      setFlipped(true);
      setExitingDir(null);
      setHintShown(false);
      setTypedInput('');
      setDiffResult(null);
      cardShownAtRef.current = Date.now();
      playClick(340, 0.035);
      onReviewed(true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not undo last review');
    } finally {
      setUndoing(false);
    }
  }, [clearTimers, onReviewed, onToast, undoStack, undoing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editing || optionsOpen) return;
      const active = document.activeElement as HTMLElement | null;
      const tag = (active?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable) return;
      // The keys belong to the menu while it is open.
      if (active?.closest('[role="menu"]')) return;
      if (
        (e.key === 'z' || e.key === 'Z') &&
        !e.altKey &&
        !e.shiftKey &&
        (e.metaKey || e.ctrlKey || (!e.metaKey && !e.ctrlKey))
      ) {
        if (undoStack.length > 0 && !undoing) {
          e.preventDefault();
          handleUndo();
        }
        return;
      }
      if (!current) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === 'r' || e.key === 'R') && !e.shiftKey && textToSpeech && spokenText) {
        e.preventDefault();
        if (!e.repeat && !keySpeakRef.current) {
          const entry = {
            slow: false,
            timer: window.setTimeout(() => {
              entry.timer = null;
              entry.slow = true;
              handleSpeak(0.25);
            }, 350) as number | null,
          };
          keySpeakRef.current = entry;
        }
        return;
      }
      if (e.code === 'Space') {
        if (active?.closest('.speech-key')) return;
        e.preventDefault();
        flipCard();
      } else if (flipped && ['1', '2', '3', '4'].includes(e.key)) {
        const val = Number(e.key) as RatingValue;
        if (!reducedMotion) {
          setPressedKey(val);
          window.setTimeout(() => setPressedKey(null), 130);
        }
        commitRating(val);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if ((e.key !== 'r' && e.key !== 'R') || !keySpeakRef.current) return;
      const entry = keySpeakRef.current;
      keySpeakRef.current = null;
      if (entry.timer !== null) window.clearTimeout(entry.timer);
      if (!entry.slow) handleSpeak(1);
    };
    const onWindowBlur = () => {
      if (!keySpeakRef.current) return;
      if (keySpeakRef.current.timer !== null) window.clearTimeout(keySpeakRef.current.timer);
      keySpeakRef.current = null;
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [commitRating, current, editing, flipCard, flipped, handleSpeak, handleUndo, optionsOpen, reducedMotion, spokenText, textToSpeech, undoStack.length, undoing]);

  function handleCheckTyped(e: React.FormEvent) {
    e.preventDefault();
    if (!current) return;
    const res = checkTyped();
    setDiffResult(res);
    if (res) playClick(res.exactMatch ? 540 : 220, 0.04);
    if (!flipped && !flipTimerRef.current) {
      if (reducedMotion) {
        playPaperFlip();
        setFlipped(true);
      } else {
        flipTimerRef.current = window.setTimeout(() => {
          flipTimerRef.current = null;
          playPaperFlip();
          setFlipped(true);
        }, 280);
      }
    }
  }

  function openQuickEdit() {
    if (!current) return;
    setEditing(true);
    playClick(420);
  }

  /** Closing Edit Card saves what is not saved yet. */
  function closeQuickEdit() {
    editRef.current?.leave();
    setEditing(false);
  }

  const exitDistance = typeof window !== 'undefined' ? Math.max(280, Math.round(window.innerWidth * 0.62)) : 520;
  const moverTransform =
    exitingDir !== null
      ? `translate3d(${Math.round(exitingDir * exitDistance)}px, -24px, 0) rotate(${exitingDir * 16}deg)`
      : 'translate3d(0, 0, 0)';

  const undoBtn = usePresence(undoStack.length > 0, 180);
  const hintBtn = usePresence(Boolean(current && !flipped && current.hint), 180);

  if (loadError) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 px-4 text-center">
        <div className="text-sm font-semibold" style={{ color: 'var(--ink-2)' }}>
          {loadError}
        </div>
        <button className="t-btn" onClick={() => loadQueue()}>
          Retry
        </button>
      </div>
    );
  }

  // Nothing shows while the cards load, unless it is slow: then a note fades in.
  // The note and the study view swap without a gap.
  return (
    <Swap id={initialLoading ? 'loading' : 'ready'} className="flex-1 flex flex-col" layerClassName="flex-1 flex flex-col">
    {initialLoading ? (
      <div className="flex-1 flex items-center justify-center text-sm" style={{ color: 'var(--ink-2)' }}>
        <span className="slow-note">Loading cards…</span>
      </div>
    ) : (
    <section className="w-full max-w-[680px] mx-auto px-4 sm:px-9 pt-2 sm:pt-8 pb-8 flex-1 flex flex-col justify-between sm:justify-start gap-4 sm:gap-5">
      {/* Study Header (meta lives cleanly OFF the card) */}
      <div className="flex items-center justify-between gap-2 relative z-[5]">
        {/* Phones: the tab bar is hidden during study, so the session has its own way out. */}
        <button className="t-btn icon-only study-back" onClick={onDone} title="Back to Today" aria-label="Back to Today">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div className="flex flex-col gap-1.5 min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-bold truncate">
            <span className="truncate">{current?.stackName ?? stackName ?? 'Study Desk'}</span>
            {practiceBadge.mounted && (
              <span
                className={`practice-badge text-[11px] font-semibold px-2 py-0.5 rounded-md shrink-0 ${practiceBadge.leaving ? 'practice-badge-out' : ''}`}
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                Free Practice
              </span>
            )}
          </div>
          {queue.length > 0 && (
            <div className="flex items-center gap-2 min-w-0">
              <div
                className="flex-1 max-w-28 min-w-[20px] sm:flex-none sm:w-36 h-1.5 rounded-full overflow-hidden"
                style={{ background: 'var(--well)', boxShadow: 'var(--well-shadow)' }}
              >
                {(() => {
                  const completed = results.filter((r) => r !== null).length;
                  const pct = Math.round((completed / (queue.length + waitingCount)) * 100);
                  return (
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${pct}%`,
                        // Accent: progress is "where you are", not a status (see the colour rules in theme.css).
                        background: 'var(--accent)',
                        transition: 'width 0.32s var(--spring)',
                      }}
                    />
                  );
                })()}
              </div>
              <span className="study-count text-[11px] font-semibold tabular-nums whitespace-pre shrink-0" style={{ color: 'var(--ink-3)' }}>
                {/* Each number has room for two digits, so nothing moves while it rolls. */}
                <RollNumber value={results.filter((r) => r !== null).length} align="end" /> / <RollNumber value={queue.length + waitingCount} />
              </span>
            </div>
          )}
        </div>

        {/* Header actions: Undo, Hint, speaker (when enabled), More. */}
        <div className={`study-keys${textToSpeech && current && speakerFree ? ' speaker-free' : ''}`}>
          <span className="study-beside">
            {undoBtn.mounted && (
              <button
                className={`t-btn icon-only study-action ${undoBtn.leaving ? 'study-action-out' : ''}`}
                style={{ height: 30, width: 30, minWidth: 30 }}
                onClick={handleUndo}
                disabled={undoing || undoBtn.leaving}
                aria-hidden={undoBtn.leaving || undefined}
                title="Undo last rating (Z)"
                aria-label="Undo last rating"
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 14 4 9l5-5" />
                  <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
                </svg>
              </button>
            )}
            {hintBtn.mounted && (
              <button
                className={`t-btn study-action study-hint-btn ${hintShown ? 'active' : ''} ${hintBtn.leaving ? 'study-action-out' : ''}`}
                onClick={() => {
                  playClick(420);
                  setHintShown((h) => !h);
                }}
                disabled={hintBtn.leaving}
                aria-hidden={hintBtn.leaving || undefined}
                title="Toggle hint"
              >
                <Icon name="hint" className="w-3.5 h-3.5" />
                Hint
              </button>
            )}
          </span>
          {textToSpeech && current && (
            <SpeakerButton
              disabled={!spokenText}
              speechState={speechState}
              rate={speechRate}
              stageRef={stageRef}
              dockRef={dockRef}
              onSpeak={handleSpeak}
              onStop={stopSpeech}
              onFreeChange={setSpeakerFree}
            />
          )}
          <MenuButton
            label="More"
            className="icon-only study-more"
            deal
            items={[
              ...(current ? [{ label: 'Edit Card', onSelect: openQuickEdit }] : []),
              {
                label: 'Study Options',
                onSelect: () => {
                  playClick(380);
                  setOptionsOpen(true);
                },
              },
            ]}
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.9" />
              <circle cx="12" cy="12" r="1.9" />
              <circle cx="19" cy="12" r="1.9" />
            </svg>
          </MenuButton>
        </div>
      </div>

      {/* Main Card Stage. The end panel and the cards swap without a gap (Keep Going, last card). */}
      {/* The last card flies off, then the end panel is dealt like a card. Keep Going takes the
          panel back into the stack, then the cards come in (the card deals itself). */}
      <Swap
        id={current ? 'cards' : 'done'}
        motion={(_, to) => ({
          exit: to === 'done' && lastOutRef.current ? { ...UNDEAL, ms: 0 } : UNDEAL,
          enter: to === 'done' ? DEAL : { ...DEAL, frame: { opacity: '0', transform: 'none' } },
        })}
        className="flex-1 flex flex-col"
        layerClassName="flex-1 flex flex-col justify-between sm:justify-start gap-4 sm:gap-5"
      >
      {!current ? (
        <div
          data-study-end
          className={`rounded-[22px] p-10 text-center flex flex-col items-center justify-center gap-4 min-h-[clamp(340px,54dvh,440px)] sm:min-h-[420px] my-auto sm:my-0`}
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="text-xl font-bold">{queue.length === 0 ? 'Nothing due right now' : 'Session complete'}</div>
          {(() => {
            const answered = results.filter((r) => r !== null).length;
            if (answered === 0) return null;
            const minutes = Math.max(1, Math.round((Date.now() - sessionStartRef.current) / 60_000));
            return (
              <p className="text-sm m-0" style={{ color: 'var(--ink-2)' }}>
                {answered} {answered === 1 ? 'answer' : 'answers'} in {minutes} min
              </p>
            );
          })()}
          {waitingCount > 0 && (
            <p className="text-sm m-0 max-w-xs" style={{ color: 'var(--ink-2)' }} data-testid="waiting-note">
              {waitingCount === 1 ? '1 card comes back' : `${waitingCount} cards come back`}{' '}
              {formatWait(msUntilShowable(waitingRef.current, Date.now(), learnAheadMs) ?? 0)}. Stay here to see{' '}
              {waitingCount === 1 ? 'it' : 'them'}, or study {waitingCount === 1 ? 'it' : 'them'} later.
            </p>
          )}
          <div className="flex items-center justify-center gap-2 flex-wrap">
            {(() => {
              // "Keep going": more cards in this session's scope (the queue loads 30 at a time),
              // else the cards due in other stacks.
              if (studyMode !== 'fsrs') return null;
              if (dueHere > 0) {
                return (
                  <button className="t-btn primary" onClick={() => loadQueue(true)}>
                    Keep Going · {dueHere} due
                  </button>
                );
              }
              if (stackId && totalDue > 0) {
                return (
                  <button className="t-btn primary" onClick={onStudyAll}>
                    Keep Going · {totalDue} due in all stacks
                  </button>
                );
              }
              return null;
            })()}
            {studyMode === 'fsrs' && (
              <button className="t-btn" onClick={() => setStudyMode('free')}>
                Free Practice
              </button>
            )}
            <button className={`t-btn ${studyMode === 'fsrs' && (dueHere > 0 || (stackId && totalDue > 0)) ? '' : 'primary'}`} onClick={onDone}>
              Back to Today
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col">
            <div ref={stageRef} className="card-stage relative w-full h-[clamp(340px,54dvh,440px)] sm:h-[420px] select-none">
            {/* A new deal with a different first card: the old card goes back into the stack, then the new one is dealt (.card-deal-wrap). */}
            <Swap id={String(dealEpoch)} className="card-swap" layerClassName="h-full" motion={() => ({ exit: UNDEAL, enter: PLAIN })}>
            <div key={`${dealEpoch}:${current.entryKey ?? current.id}`} className="card-deal-wrap">
              <div
                className={`card-mover ${exitingDir !== null ? 'exiting' : ''}`}
                style={{
                  transform: moverTransform,
                  opacity: exitingDir !== null ? 0 : 1,
                  transition:
                    exitingDir !== null
                      ? 'transform var(--study-fly-ms) var(--study-fly-curve), opacity var(--study-fly-fade-ms) ease var(--study-fly-fade-delay)'
                      : 'transform 0.32s var(--spring), opacity 0.2s ease',
                }}
                onClick={(e) => {
                  if (exitingDir !== null) return;
                  if ((e.target as HTMLElement).closest('button, input, a')) return;
                  flipCard();
                }}
              >

                <div className={`card-flipper ${flipped ? 'flipped' : ''}`}>
                {/* The face that is turned away is not there for screen readers and the Tab key either:
                    before the flip it would give the answer away. */}
                <div className="card-face card-front" aria-hidden={flipped} inert={flipped}>
                  <CardFrontContent card={current} />
                  {/* The typed field opens and closes with a height animation: the card makes room for it. */}
                  <Reveal open={recallMode === 'type' && !flipped} className="reveal-even w-full max-w-xs">
                    <form
                      className="w-full pt-2 pb-1 flex flex-col gap-2"
                      onSubmit={handleCheckTyped}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        ref={typedRef}
                        className="w-full rounded-xl px-3 py-2 text-sm text-center outline-none"
                        style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                        value={typedInput}
                        onChange={(e) => setTypedInput(e.target.value)}
                        placeholder="Type your recall & press Enter…"
                        autoFocus={canAutoFocus() && recallMode === 'type' && !optionsOpen && !editing}
                      />
                    </form>
                  </Reveal>
                </div>

                <div className="card-face card-back" aria-hidden={!flipped} inert={!flipped}>
                  <CardBackContent card={current} />

                  {/* Quiet, understated typed-recall feedback on the flipped card */}
                  {diffResult && (
                    <div
                      className="mt-2 pt-3 w-full max-w-xs border-t text-[12.5px] leading-snug"
                      style={{ borderColor: 'var(--line)' }}
                    >
                      {diffResult.exactMatch ? (
                        <span className="font-semibold" style={{ color: 'var(--c-good)' }}>
                          ✓ Matched
                        </span>
                      ) : (
                        <span style={{ color: 'var(--ink-2)' }}>
                          {diffResult.parts.map((p, i) => (
                            <span
                              key={i}
                              style={{
                                color:
                                  p.kind === 'match'
                                    ? 'var(--c-good)'
                                    : p.kind === 'extra'
                                      ? 'var(--c-again)'
                                      : 'var(--c-hard)',
                                textDecoration: p.kind === 'extra' ? 'line-through' : 'none',
                                fontWeight: p.kind === 'match' ? 500 : 600,
                              }}
                            >
                              {p.text}
                            </span>
                          ))}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
              </div>
            </div>
            </Swap>
          </div>

            {/* Revealed Hint (symmetrical expand/collapse) */}
            <div
              className="reveal-box"
              data-open={!flipped && hintShown && Boolean(current.hint) ? 'true' : 'false'}
              aria-hidden={!(!flipped && hintShown && Boolean(current.hint))}
            >
              <div className="reveal-box-inner">
                {current.hint && (
                  <div
                    className="rounded-xl px-3.5 py-2.5 text-sm leading-snug text-center mt-3.5"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink-2)' }}
                  >
                    {current.hint}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Rating Keys (equal 56px height, symmetrical dock transition) */}
          <div className="flex flex-col items-center gap-2">
            <div ref={dockRef} className="study-dock" data-flipped={flipped ? 'true' : 'false'} data-away={exitingDir !== null && lastOutRef.current ? 'true' : undefined}>
              <div className="study-dock-flip" aria-hidden={flipped}>
                <button className="flip-key" tabIndex={flipped ? -1 : 0} onClick={flipCard}>
                  Show Answer
                </button>
              </div>
              <div className="study-dock-ratings" aria-hidden={!flipped}>
                {RATINGS.map((r) => (
                  <div key={r.value} className="r-key-slot">
                    <button
                      className={`r-key ${pressedKey === r.value ? 'pressed' : ''}`}
                      data-rate={r.value}
                      tabIndex={flipped ? 0 : -1}
                      aria-keyshortcuts={String(r.value)}
                      onClick={() => commitRating(r.value)}
                    >
                      <span className="text-[13.5px] font-bold leading-tight" style={{ color: 'var(--r-color)' }}>
                        {r.label}
                      </span>
                      {showIntervals && studyMode === 'fsrs' && (
                        <span className="text-[11px] font-medium tabular-nums leading-tight" style={{ color: 'var(--ink-3)' }}>
                          {current.intervals[r.value]}
                        </span>
                      )}
                    </button>
                  </div>
                ))}
              </div>
            </div>
            <div className="hidden sm:block text-[11.5px]" style={{ color: 'var(--ink-3)' }}>
              Space to flip · 1–4 to rate · Z to undo{textToSpeech ? ' · R to read' : ''}
            </div>
          </div>
        </>
      )}
      </Swap>

      {/* Study Options Sheet */}
      <SheetModal open={optionsOpen} ariaLabel="Study Options" onClose={() => setOptionsOpen(false)} maxWidthClass="max-w-sm">
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <div className="text-base font-bold">Study Options</div>
            <button
              type="button"
              className="t-btn icon-only"
              style={{ height: 30, width: 30, minWidth: 30 }}
              onClick={() => setOptionsOpen(false)}
              title="Close"
              aria-label="Close"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Study Mode
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                className={`t-btn choice-instant ${studyMode === 'fsrs' ? 'primary' : ''}`}
                onClick={() => {
                  playClick(380);
                  setStudyMode('fsrs');
                }}
              >
                Scheduled
              </button>
              <button
                type="button"
                className={`t-btn choice-instant ${studyMode === 'free' ? 'primary' : ''}`}
                onClick={() => {
                  playClick(380);
                  setStudyMode('free');
                }}
              >
                Free Practice
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Answer Style
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                className={`t-btn choice-instant ${recallMode === 'flip' ? 'primary' : ''}`}
                onClick={() => {
                  playClick(380);
                  setRecallMode('flip');
                }}
              >
                Flip Card
              </button>
              <button
                type="button"
                className={`t-btn choice-instant ${recallMode === 'type' ? 'primary' : ''}`}
                onClick={() => {
                  playClick(380);
                  setRecallMode('type');
                }}
              >
                Typed Recall
              </button>
            </div>
          </div>
        </div>
      </SheetModal>

      {/* Edit Card: the card you write on, as in Add Cards. It saves on its own. */}
      <SheetModal open={editing} ariaLabel="Edit Card" onClose={closeQuickEdit} maxWidthClass="max-w-md">
        {current && (
          <StudyCardEdit
            key={current.id}
            ref={editRef}
            cardId={current.id}
            card={{ front: current.front, back: current.back, hint: current.hint, frontImageId: current.frontImageId, backImageId: current.backImageId }}
            onToast={onToast}
            onClose={closeQuickEdit}
            onSaved={(patch) => {
              const id = current.id;
              // A new front decides the type, as on the server: hidden words make a cloze card.
              const type = patch.front !== undefined ? { cardType: hasClozeBlanks(patch.front) ? ('cloze' as const) : ('basic' as const) } : {};
              setQueue((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch, ...type } : c)));
            }}
          />
        )}
      </SheetModal>
    </section>
    )}
    </Swap>
  );
}
