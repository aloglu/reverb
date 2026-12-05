import { useCallback, useEffect, useRef, useState } from 'react';
import {
  diffTypedRecall,
  extractClozeAnswers,
  type RatingValue,
  type RecallMode,
  type StudyMode,
  type TypedRecallResult,
} from '@reverb/shared';
import { apiFetch, extractPastedImage, uploadMediaFile, type StudyCardItem } from '../lib/api';
import { createClientReviewId, enqueueReview, flushPendingReviews, removePendingReview } from '../lib/offlineQueue';
import { playClick, playPaperFlip } from '../lib/sound';
import { formatWait, msUntilShowable, pickWaiting, type WaitingCard } from '../lib/sessionQueue';
import { useScreenReady } from '../components/ScreenStage';
import { SheetModal } from '../components/ModalPortal';
import { ImageSlot } from '../components/ImageSlot';
import { DEAL, PLAIN, Swap, UNDEAL } from '../components/Swap';
import { RollNumber } from '../components/RollNumber';
import { Reveal } from '../components/Field';
import { usePresence } from '../lib/presence';
import { CardBackContent, CardFrontContent } from '../components/CardFace';

interface StudyScreenProps {
  stackId: string | null;
  stackName: string | null;
  defaultRecall: RecallMode;
  showIntervals: boolean;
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
  onReviewed: () => void;
  onToast: (msg: string) => void;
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
}

const RATINGS: { value: RatingValue; label: string; dir: number; pitch: number }[] = [
  { value: 1, label: 'Again', dir: -1.1, pitch: 220 },
  { value: 2, label: 'Hard', dir: -0.8, pitch: 310 },
  { value: 3, label: 'Good', dir: 1, pitch: 440 },
  { value: 4, label: 'Easy', dir: 1.25, pitch: 560 },
];

export function StudyScreen({
  stackId,
  stackName,
  defaultRecall,
  showIntervals,
  reducedMotion,
  learnAheadMinutes,
  startInPractice = false,
  dueHere,
  totalDue,
  onStudyAll,
  onDone,
  onReviewed,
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
  // The page comes in with its first card, not with a loading note.
  useScreenReady(!initialLoading);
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
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0, dragging: false });
  const [editing, setEditing] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editFront, setEditFront] = useState('');
  const [editBack, setEditBack] = useState('');
  const [editHint, setEditHint] = useState('');
  const [editFrontImageId, setEditFrontImageId] = useState<string | null>(null);
  const [editBackImageId, setEditBackImageId] = useState<string | null>(null);

  const cardShownAtRef = useRef<number>(Date.now());
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const didDragRef = useRef(false);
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
      await flushPendingReviews();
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
  }, [clearTimers, stackId, studyMode]);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  const current = queue[idx];
  // A card is back (undo, a waiting card, a new session): the mark of the last card goes.
  if (current && exitingDir === null) lastOutRef.current = false;
  currentKeyRef.current = current ? (current.entryKey ?? current.id) : null;
  // Typed recall: the field takes the focus when the mode turns on mid-card.
  const typedRef = useRef<HTMLInputElement>(null);
  // The Free Practice badge pops in beside the stack name and shrinks back out.
  const practiceBadge = usePresence(studyMode === 'free', 260);
  useEffect(() => {
    if (recallMode === 'type' && !flipped) typedRef.current?.focus({ preventScroll: true });
  }, [recallMode, flipped]);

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

  const flipCard = useCallback(() => {
    if (!current || exitingDir !== null) return;
    playPaperFlip();
    setFlipped((f) => !f);
  }, [current, exitingDir]);

  const commitRating = useCallback(
    async (rating: RatingValue) => {
      if (!current || exitingDir !== null || undoing) return;
      const meta = RATINGS.find((r) => r.value === rating);
      playClick(meta?.pitch ?? 400, 0.042);

      const currentIdx = idx;
      const elapsedMs = Math.max(0, Date.now() - cardShownAtRef.current);
      const clientReviewId = createClientReviewId();
      const payload = {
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
        setDragOffset({ x: 0, y: 0, dragging: false });
        cardShownAtRef.current = Date.now();
      };

      setDragOffset((prev) => (prev.dragging ? { ...prev, dragging: false } : prev));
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
        setExitingDir(meta?.dir ?? 1);
        advanceTimerRef.current = window.setTimeout(() => {
          advanceTimerRef.current = null;
          advanceCard();
        }, 380);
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
          onReviewed();
        } catch {
          enqueueReview(payload);
          onToast('Offline — review queued and will sync automatically');
        }
      })();

      setUndoStack((prev) => [...prev.slice(-19), entry]);
      await entry.pendingPromise;
    },
    [current, exitingDir, idx, insertWaitingAt, learnAheadMs, onReviewed, onToast, recallMode, reducedMotion, studyMode, undoing],
  );

  const handleUndo = useCallback(async () => {
    if (undoing || undoStack.length === 0) return;
    const entry = undoStack[undoStack.length - 1];
    setUndoing(true);
    clearTimers();
    try {
      await entry.pendingPromise;
      const removedFromOffline = removePendingReview(entry.clientReviewId);
      let restoredIntervals: Record<RatingValue, string> | undefined;
      if (!removedFromOffline) {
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
      setDragOffset({ x: 0, y: 0, dragging: false });
      cardShownAtRef.current = Date.now();
      playClick(340, 0.035);
      onReviewed();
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
      if (e.code === 'Space') {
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
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commitRating, current, editing, flipCard, flipped, handleUndo, optionsOpen, reducedMotion, undoStack.length, undoing]);

  function handleCheckTyped(e: React.FormEvent) {
    e.preventDefault();
    if (!current) return;
    const expected =
      current.cardType === 'cloze'
        ? extractClozeAnswers(current.front).join(' ')
        : current.back;
    const res = diffTypedRecall(typedInput, expected);
    setDiffResult(res);
    playClick(res.exactMatch ? 540 : 220, 0.04);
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
    setEditFront(current.front);
    setEditBack(current.back);
    setEditHint(current.hint);
    setEditFrontImageId(current.frontImageId);
    setEditBackImageId(current.backImageId);
    setEditing(true);
    playClick(420);
  }

  async function saveQuickEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!current || savingEdit) return;
    setSavingEdit(true);
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(current.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          front: editFront,
          back: editBack,
          hint: editHint,
          frontImageId: editFrontImageId,
          backImageId: editBackImageId,
        }),
      });
      setQueue((prev) =>
        prev.map((c, i) =>
          i === idx
            ? {
                ...c,
                front: editFront,
                back: editBack,
                hint: editHint,
                frontImageId: editFrontImageId,
                backImageId: editBackImageId,
              }
            : c,
        ),
      );
      setEditing(false);
      playClick(520);
      onToast('Card updated');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update card');
    } finally {
      setSavingEdit(false);
    }
  }

  // Swipe stamp calculation
  const showStamp = flipped && dragOffset.dragging && Math.abs(dragOffset.x) > 36;
  const stampOpacity = showStamp ? Math.min(1, (Math.abs(dragOffset.x) - 36) / 55) : 0;
  const stampText = dragOffset.x > 125 ? 'EASY' : dragOffset.x > 0 ? 'GOOD' : 'AGAIN';
  const stampColor = dragOffset.x > 125 ? 'var(--c-easy)' : dragOffset.x > 0 ? 'var(--c-good)' : 'var(--c-again)';

  const exitDistance = typeof window !== 'undefined' ? Math.max(480, Math.round(window.innerWidth * 0.55)) : 560;
  const moverTransform =
    exitingDir !== null
      ? `translate3d(${Math.round(exitingDir * exitDistance)}px, -24px, 0) rotate(${exitingDir * 16}deg)`
      : `translate3d(${dragOffset.x}px, ${dragOffset.y * 0.3}px, 0) rotate(${dragOffset.x * 0.04}deg)`;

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
      <div className="flex items-center justify-between gap-2">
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
            <div className="flex items-center gap-2">
              <div
                className="w-28 sm:w-36 h-1.5 rounded-full overflow-hidden"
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
              <span className="study-count text-[11px] font-semibold tabular-nums whitespace-pre" style={{ color: 'var(--ink-3)' }}>
                {/* Each number has room for two digits, so nothing moves while it rolls. */}
                <RollNumber value={results.filter((r) => r !== null).length} align="end" /> / <RollNumber value={queue.length + waitingCount} />
              </span>
            </div>
          )}
        </div>

        {/* gap-2: the 44px tap areas of these small buttons must not overlap. */}
        <div className="flex items-center gap-2 shrink-0">
          {undoStack.length > 0 && (
            <button
              className="t-btn icon-only"
              style={{ height: 30, width: 30, minWidth: 30 }}
              onClick={handleUndo}
              disabled={undoing}
              title="Undo last rating (Z)"
              aria-label="Undo last rating"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 14 4 9l5-5" />
                <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
              </svg>
            </button>
          )}
          {current && !flipped && current.hint && (
            <button
              className={`t-btn ${hintShown ? 'active' : ''}`}
              style={{ height: 30, fontSize: 12, padding: '0 9px' }}
              onClick={() => {
                playClick(420);
                setHintShown((h) => !h);
              }}
              title="Toggle hint"
            >
              Hint
            </button>
          )}
          {current && (
            <button
              className="t-btn"
              style={{ height: 30, fontSize: 12, padding: '0 9px' }}
              onClick={openQuickEdit}
              title="Edit card"
            >
              Edit
            </button>
          )}
          <button
            className={`t-btn icon-only ${optionsOpen ? 'active' : ''}`}
            style={{ height: 30, width: 30, minWidth: 30 }}
            onClick={() => {
              playClick(380);
              setOptionsOpen(true);
            }}
            title="Study options"
            aria-label="Study options"
          >
            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="4" y1="21" x2="4" y2="14" />
              <line x1="4" y1="10" x2="4" y2="3" />
              <line x1="12" y1="21" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12" y2="3" />
              <line x1="20" y1="21" x2="20" y2="16" />
              <line x1="20" y1="12" x2="20" y2="3" />
              <line x1="2" y1="14" x2="6" y2="14" />
              <line x1="10" y1="8" x2="14" y2="8" />
              <line x1="18" y1="16" x2="22" y2="16" />
            </svg>
          </button>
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
            <div className="card-stage relative w-full h-[clamp(340px,54dvh,440px)] sm:h-[420px] select-none touch-pan-y">
            {/* A new deal with a different first card: the old card goes back into the stack, then the new one is dealt (.card-deal-wrap). */}
            <Swap id={String(dealEpoch)} className="card-swap" layerClassName="h-full" motion={() => ({ exit: UNDEAL, enter: PLAIN })}>
            <div key={`${dealEpoch}:${current.entryKey ?? current.id}`} className="card-deal-wrap">
              <div
                className={`card-mover ${exitingDir !== null ? 'exiting' : ''}`}
                style={{
                  transform: moverTransform,
                  opacity: exitingDir !== null ? 0 : 1,
                  transition: dragOffset.dragging
                    ? 'none'
                    : exitingDir !== null
                      ? 'transform 0.4s var(--spring), opacity 0.24s ease 0.14s'
                      : 'transform 0.32s var(--spring), opacity 0.2s ease',
                }}
                onPointerDown={(e) => {
                  if (exitingDir !== null) return;
                  if ((e.target as HTMLElement).closest('button, input')) return;
                  dragStartRef.current = { x: e.clientX, y: e.clientY };
                  didDragRef.current = false;
                  setDragOffset({ x: 0, y: 0, dragging: true });
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (!dragStartRef.current) return;
                  const dx = e.clientX - dragStartRef.current.x;
                  const dy = e.clientY - dragStartRef.current.y;
                  if (Math.abs(dx) > 6 || Math.abs(dy) > 6) didDragRef.current = true;
                  if (didDragRef.current) setDragOffset({ x: dx, y: dy, dragging: true });
                }}
                onPointerCancel={() => {
                  dragStartRef.current = null;
                  didDragRef.current = false;
                  setDragOffset({ x: 0, y: 0, dragging: false });
                }}
                onPointerUp={() => {
                  if (!dragStartRef.current) return;
                  dragStartRef.current = null;
                  if (!didDragRef.current) {
                    setDragOffset({ x: 0, y: 0, dragging: false });
                    flipCard();
                    return;
                  }
                  if (flipped && Math.abs(dragOffset.x) > 95) {
                    if (dragOffset.x > 130) commitRating(4);
                    else if (dragOffset.x > 0) commitRating(3);
                    else commitRating(1);
                  } else {
                    setDragOffset({ x: 0, y: 0, dragging: false });
                  }
                }}
              >
                {showStamp && (
                  <div
                    className="swipe-stamp"
                    style={{
                      opacity: stampOpacity,
                      color: stampColor,
                      left: dragOffset.x > 0 ? 20 : 'auto',
                      right: dragOffset.x > 0 ? 'auto' : 20,
                      transform: dragOffset.x > 0 ? 'rotate(-5deg)' : 'rotate(5deg)',
                    }}
                  >
                    {stampText}
                  </div>
                )}

                <div className={`card-flipper ${flipped ? 'flipped' : ''}`}>
                <div className="card-face card-front">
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
                        autoFocus={recallMode === 'type'}
                      />
                    </form>
                  </Reveal>
                </div>

                <div className="card-face card-back">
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
                    className="rounded-xl px-3.5 py-2 text-xs text-center mt-3.5"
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
            <div className="study-dock" data-flipped={flipped ? 'true' : 'false'} data-away={exitingDir !== null && lastOutRef.current ? 'true' : undefined}>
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
              Space to flip · 1–4 or drag card to rate · Z to undo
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

      {/* Slide-Up Quick Inline Edit Sheet */}
      <SheetModal open={editing} ariaLabel="Edit Card" onClose={() => setEditing(false)} maxWidthClass="max-w-md">
        <form className="flex flex-col gap-4" onSubmit={saveQuickEdit}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-base font-bold">Edit Card</div>
            <button
              type="button"
              className="t-btn icon-only"
              style={{ height: 30, width: 30, minWidth: 30 }}
              onClick={() => setEditing(false)}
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
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="study-edit-front" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Front
              </label>
              <ImageSlot imageId={editFrontImageId} label="Image" compact onChange={setEditFrontImageId} onError={onToast} />
            </div>
            <textarea
              id="study-edit-front"
              className="t-input w-full resize-none"
              style={{ height: 'auto', paddingTop: 10, paddingBottom: 10 }}
              rows={2}
              value={editFront}
              onChange={(e) => setEditFront(e.target.value)}
              onPaste={async (e) => {
                const img = extractPastedImage(e);
                if (!img) return;
                e.preventDefault();
                try {
                  const uploaded = await uploadMediaFile(img);
                  setEditFrontImageId(uploaded.id);
                  playClick(460);
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not paste image');
                }
              }}
              required={!editFrontImageId}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="study-edit-back" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Back
              </label>
              <ImageSlot imageId={editBackImageId} label="Image" compact onChange={setEditBackImageId} onError={onToast} />
            </div>
            <textarea
              id="study-edit-back"
              className="t-input w-full resize-none"
              style={{ height: 'auto', paddingTop: 10, paddingBottom: 10 }}
              rows={4}
              value={editBack}
              onChange={(e) => setEditBack(e.target.value)}
              onPaste={async (e) => {
                const img = extractPastedImage(e);
                if (!img) return;
                e.preventDefault();
                try {
                  const uploaded = await uploadMediaFile(img);
                  setEditBackImageId(uploaded.id);
                  playClick(460);
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not paste image');
                }
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="study-edit-hint" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Hint
            </label>
            <input
              id="study-edit-hint"
              className="t-input w-full"
              value={editHint}
              onChange={(e) => setEditHint(e.target.value)}
              placeholder="Optional hint"
            />
          </div>
          <div className="flex justify-end pt-1">
            <button type="submit" className="t-btn primary" disabled={savingEdit}>
              {savingEdit ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </SheetModal>
    </section>
    )}
    </Swap>
  );
}
