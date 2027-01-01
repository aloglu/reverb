import { EASE } from '../lib/motion';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type StackSummary, type TodaySummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { motionReduced, useHeld } from '../lib/presence';
import { Swap } from '../components/Swap';
import { useScreenBackMs, useScreenReady, useScreenShown } from '../components/ScreenStage';
import { Icon } from './create/icons';
import { resolveTagBackground, resolveTagInk } from '../lib/tagColors';

interface BoxScreenProps {
  stacks: StackSummary[];
  /** Cards due now in all stacks. */
  totalDue: number;
  today: TodaySummary | null;
  onReviewAll: () => void;
  /** Free Practice: answers do not change the schedule. */
  onPractice: () => void;
  onAddCards: () => void;
  onNewStack: () => void;
  onStudyStack: (stackId: string) => void;
  /** Free Practice with one stack. */
  onPracticeStack: (stack: StackSummary) => void;
  onOpenIndex: (stack: StackSummary) => void;
  onOpenHelp: () => void;
  /** False until the first stack list arrives from the server. */
  loaded: boolean;
}

/** With more stacks than this, phones show one low row for each stack. */
const FULL_FOLDERS = 5;

/**
 * Home is one shelf. The first place on it is Today: the pile of due cards,
 * the same size as a stack, so every row and column lines up. With nothing
 * to show, that place is a dashed outline.
 */
export function BoxScreen({ stacks, loaded, totalDue, today, onReviewAll, onPractice, onAddCards, onNewStack, onStudyStack, onPracticeStack, onOpenIndex, onOpenHelp }: BoxScreenProps) {
  const totalCards = stacks.reduce((sum, st) => sum + st.totalCards, 0);
  const noStacks = stacks.length === 0;
  // Before the stacks arrive, the list is empty but that does not mean "no stacks":
  // the page waits for them, and shows nothing if they are slow.
  useScreenReady(loaded);
  if (!loaded) return <section className="home w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-10" />;

  return (
    <section className="home w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-10">
      {!noStacks && <h1 className="home-title">Today</h1>}
      <div className="stack-grid" data-many={stacks.length > FULL_FOLDERS}>
        {noStacks ? (
          <EmptySlot
            title="No stacks yet"
            note="Make a stack, then add cards to it."
            action="New Stack"
            onAction={onNewStack}
            link="How It Works"
            onLink={onOpenHelp}
          />
        ) : totalCards === 0 ? (
          <EmptySlot title="No cards yet" note="Add cards to a stack to start." action="Add Cards" onAction={onAddCards} />
        ) : (
          <TodayPile stacks={stacks} totalDue={totalDue} today={today} onReviewAll={onReviewAll} onPractice={onPractice} />
        )}

        {stacks.map((stack) => {
          // An empty stack has a grey tag: it is neither due nor done.
          const empty = stack.totalCards === 0;
          const tabBg = empty ? 'var(--ink-3)' : resolveTagBackground(stack.tabColor, stack.dueCount);
          const tabInk = empty ? 'var(--surface)' : resolveTagInk(stack.tabColor, stack.dueCount);
          const tag = empty ? 'no cards' : stack.dueCount > 0 ? `${stack.dueCount} due` : 'done today';
          return (
            <div key={stack.id} className="folder">
              <div className="folder-sheet-2">
                <div className="folder-tab" style={{ background: tabBg, color: tabInk }}>
                  {tag}
                </div>
              </div>
              <div className="folder-sheet" />
              <div className="folder-front">
                <div className="folder-words flex flex-col gap-1 min-w-0">
                  {/* The name is the folder's button: its hit area covers the whole folder. */}
                  <button
                    type="button"
                    className="folder-open text-[19px] font-bold tracking-tight leading-snug [overflow-wrap:anywhere]"
                    aria-label={`${empty ? 'Add cards to' : 'Study'} ${stack.name}, ${tag}`}
                    onClick={() => {
                      playClick(340);
                      onStudyStack(stack.id);
                    }}
                  >
                    {stack.name}
                  </button>
                  <div className="text-xs font-medium tabular-nums" style={{ color: 'var(--ink-3)' }}>
                    {empty ? 'Add cards to start' : `${stack.totalCards} ${stack.totalCards === 1 ? 'card' : 'cards'}`}
                  </div>
                </div>
                <div className="folder-foot flex items-center justify-between gap-2 border-t" style={{ borderColor: 'var(--line)' }}>
                  <span className="folder-last text-xs font-medium" style={{ color: 'var(--ink-3)' }}>
                    {empty ? '' : stack.dueCount === 0 && stack.nextDueAt ? nextReviewText(stack.nextDueAt) : lastReviewText(stack.lastReviewAt)}
                  </span>
                  <span className="folder-keys">
                    {!empty && (
                      <button type="button" className="folder-key" title="Free Practice" aria-label={`Free Practice with ${stack.name}`} onClick={() => onPracticeStack(stack)}>
                        <Icon name="shuffle" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="folder-key"
                      title="Edit"
                      aria-label={`Edit ${stack.name}`}
                      onClick={() => {
                        playClick(360);
                        onOpenIndex(stack);
                      }}
                    >
                      <Icon name="pencil" />
                    </button>
                  </span>
                </div>
              </div>
            </div>
          );
        })}
        {!noStacks && <button className="new-stack-slot" onClick={onNewStack}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>New Stack
        </button>}
      </div>
    </section>
  );
}

/** The place of the pile when there is nothing to study: a dashed outline. */
function EmptySlot({ title, note, action, onAction, link, onLink }: { title: string; note: string; action: string; onAction: () => void; link?: string; onLink?: () => void }) {
  return (
    <div className="slot">
      <span className="slot-tag" aria-hidden="true">
        today
      </span>
      <div className="slot-box">
        <div className="flex flex-col gap-1">
          <h2 className="pile-title">{title}</h2>
          <p className="pile-meta">{note}</p>
        </div>
        <div className="pile-foot">
          {link && onLink ? (
            <button type="button" className="index-link slot-link" onClick={onLink}>
              {link}
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="pile-key" onClick={onAction}>
            {action}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------- The pile ---------- */

type PileState = 'due' | 'clear';

/** How far each back card turns, in degrees, from the bottom-left corner. Phones turn half as far: their cards are wider. */
const FAN = [-2, -4, -6];
const backCount = (state: PileState, due: number) => (state === 'due' ? Math.min(due, 3) : 1);

/**
 * The pile remembers what it last showed, so on the way back from a review it
 * starts from the old count and folds to the new one.
 */
let lastShown: { state: PileState; due: number } | null = null;
/** How long the pile takes to arrive (folderEnter) before its number rolls. */
const ARRIVE_MS = 260;
/**
 * When the back cards start to fan out: while the pile still rises in, so the
 * two make one motion. (After the arrival, the pile came to rest first, then
 * moved again: a near stop in the middle.)
 */
const FAN_MS = 40;

/** A spring keeps its speed when its target changes, so quick changes blend. */
interface Spring {
  x: number;
  v: number;
  t: number;
  k: number;
  c: number;
  apply: (x: number) => void;
}

function useSpringLoop() {
  const springs = useRef(new Set<Spring>());
  const raf = useRef(0);
  const last = useRef(0);
  const loop = useCallback((ts: number) => {
    const dt = Math.min(0.032, (ts - (last.current || ts)) / 1000);
    last.current = ts;
    let busy = false;
    for (const s of springs.current) {
      s.v += (-s.k * (s.x - s.t) - s.c * s.v) * dt;
      s.x += s.v * dt;
      if (Math.abs(s.x - s.t) < 0.002 && Math.abs(s.v) < 0.002) {
        s.x = s.t;
        s.v = 0;
      } else busy = true;
      s.apply(s.x);
    }
    if (busy) raf.current = window.requestAnimationFrame(loop);
    else {
      raf.current = 0;
      last.current = 0;
    }
  }, []);
  const kick = useCallback(() => {
    if (motionReduced()) {
      for (const s of springs.current) {
        s.x = s.t;
        s.v = 0;
        s.apply(s.x);
      }
      return;
    }
    if (!raf.current) raf.current = window.requestAnimationFrame(loop);
  }, [loop]);
  useEffect(() => () => window.cancelAnimationFrame(raf.current), []);
  const make = useCallback((x: number, k: number, c: number, apply: (x: number) => void): Spring => {
    const s = { x, v: 0, t: x, k, c, apply };
    springs.current.add(s);
    apply(x);
    return s;
  }, []);
  return { make, kick };
}

function TodayPile({ stacks, totalDue: liveDue, today, onReviewAll, onPractice }: { stacks: StackSummary[]; totalDue: number; today: TodaySummary | null; onReviewAll: () => void; onPractice: () => void }) {
  const liveState: PileState = liveDue > 0 ? 'due' : 'clear';
  // The pile arrives as it was last seen, with its back cards closed. When the
  // arrival ends (ARRIVE_MS), the cards fan out to their places, the number
  // rolls to today's count and a cleared day settles. So every change is seen.
  const startView = useRef(lastShown);
  const backMs = useScreenBackMs();
  const instant = backMs !== null;
  const sameAsBefore = instant && (!startView.current || (startView.current.state === liveState && startView.current.due === liveDue));
  const [arrived, setArrived] = useState(sameAsBefore);
  const [fanned, setFanned] = useState(instant);
  // The arrival counts from when the page shows, not from when it mounts behind the old page.
  const shown = useScreenShown();
  useEffect(() => {
    if (!shown) return;
    if (instant) {
      setFanned(true);
      if (!arrived) {
        const timer = window.setTimeout(() => setArrived(true), motionReduced() ? 0 : 80 + backMs);
        return () => window.clearTimeout(timer);
      }
      return;
    }
    const timer = window.setTimeout(() => setArrived(true), motionReduced() ? 0 : ARRIVE_MS);
    const fan = window.setTimeout(() => setFanned(true), motionReduced() ? 0 : FAN_MS);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(fan);
    };
  }, [shown, instant, backMs, arrived]);
  const before = !arrived && startView.current;
  const state: PileState = before ? startView.current!.state : liveState;
  const totalDue = before ? startView.current!.due : liveDue;
  const backRefs = useRef<(HTMLDivElement | null)[]>([]);
  const carrierRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const numRef = useRef<HTMLSpanElement>(null);
  const unitRef = useRef<HTMLSpanElement>(null);
  const estRef = useRef<HTMLSpanElement>(null);
  const { make, kick } = useSpringLoop();
  const angles = useRef<Spring[]>([]);
  const carrier = useRef<Spring | null>(null);
  const lift = useRef<Spring | null>(null);
  const pointer = useRef({ hover: false, press: false });
  const shownBacks = useRef(0);
  const shownDue = useHeld(totalDue, state === 'due');
  const numShown = useRef<number | null>(null);

  const scale = () => (window.innerWidth < 560 ? 0.5 : 1);

  /** Move every card to where the current state, pointer and screen size put it. */
  const settle = useCallback(
    (stagger: boolean) => {
      // The fan goes straight to today's cards: it starts before the number rolls (FAN_MS).
      const n = fanned ? backCount(liveState, liveDue) : 0;
      const { hover, press } = pointer.current;
      const mult = (press ? 0.72 : hover ? 1.35 : 1) * scale();
      const from = shownBacks.current;
      angles.current.forEach((s, i) => {
        const go = () => {
          s.t = i < n ? FAN[i] * mult : 0;
          kick();
        };
        // Cards that join the fan go out one after another; the rest move at once.
        if (stagger && i < n && i >= from) window.setTimeout(go, 70 * (i - from));
        else go();
      });
      if (carrier.current) {
        const c = carrier.current;
        const go = () => {
          c.t = n ? FAN[n - 1] * mult : 0;
          kick();
        };
        if (stagger && n > from) window.setTimeout(go, 70 * (n - 1 - from));
        else go();
      }
      shownBacks.current = n;
    },
    [fanned, kick, liveState, liveDue],
  );

  // Build the springs once. When the user comes back, start already fanned out (no re-fanning).
  useLayoutEffect(() => {
    const startBacks = instant ? backCount(liveState, liveDue) : 0;
    const k = scale();
    angles.current = backRefs.current.map((el, i) =>
      make(i < startBacks ? FAN[i] * k : 0, 260, 19, (x) => {
        if (el) el.style.transform = `rotate(${x}deg)`;
      }),
    );
    carrier.current = make(startBacks ? FAN[startBacks - 1] * k : 0, 260, 19, (x) => {
      if (carrierRef.current) carrierRef.current.style.transform = `rotate(${x}deg)`;
    });
    lift.current = make(0, 520, 30, (x) => {
      if (topRef.current) topRef.current.style.transform = x ? `translateY(${x}px) scale(${1 - Math.max(0, x) * 0.004})` : '';
    });
    shownBacks.current = startBacks;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [make]);

  // State or count changes: fan out, fold in, roll the number.
  const prevView = useRef(startView.current);
  useEffect(() => {
    settle(true);
    if (!arrived) return;
    const prev = prevView.current;
    if (state === 'clear' && prev && prev.state === 'due' && lift.current) {
      // The day closes: the top card settles with a small bounce.
      lift.current.v = -60;
      kick();
    }
    prevView.current = { state, due: totalDue };
    lastShown = { state, due: totalDue };
  }, [arrived, kick, settle, state, totalDue]);

  useEffect(() => {
    const onResize = () => settle(false);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [settle]);

  // The number belongs to this effect, not to React: it rolls from the value it showed last.
  useLayoutEffect(() => {
    const el = numRef.current;
    if (state !== 'due' || !el) {
      numShown.current = null;
      return;
    }
    const start = numShown.current ?? shownDue;
    if (!el.firstElementChild) {
      const first = document.createElement('span');
      first.textContent = String(start);
      el.append(first);
    }
    if (start !== shownDue) rollNumber(el, shownDue);
    numShown.current = shownDue;
  }, [state, shownDue]);

  const setPointer = (patch: Partial<typeof pointer.current>) => {
    pointer.current = { ...pointer.current, ...patch };
    if (lift.current) lift.current.t = pointer.current.press ? 1.5 : 0;
    settle(false);
  };

  const dueStacks = stacks.filter((st) => st.dueCount > 0);
  const heldDueStacks = useHeld(dueStacks, state === 'due');
  const source = heldDueStacks.length === 1 ? heldDueStacks[0].name : `${heldDueStacks.length} stacks`;
  // The daily limit for all stacks can hold cards back: then Today has fewer than its stacks together.
  const limited = useHeld(dueStacks.reduce((sum, st) => sum + st.dueCount, 0) > liveDue, state === 'due');
  const from = `${limited ? 'Your daily limit, from' : 'From'} ${source}`;
  const minutes = today?.msPerCard ? (shownDue * today.msPerCard) / 60000 : null;
  const estimate = minutes === null ? null : minutes < 1 ? 'Under a minute' : `About ${Math.round(minutes)} ${Math.round(minutes) === 1 ? 'minute' : 'minutes'}`;
  const reviewed = today?.reviewed ?? 0;
  const clearNote = today?.limitReached
    ? 'More are due after today’s limit'
    : today?.nextDueAt
      ? `Next card ${nextDueText(today.nextDueAt)}`
      : 'Nothing due now';

  const label =
    liveState === 'due'
      ? `Start review: ${liveDue} ${liveDue === 1 ? 'card' : 'cards'}${estimate ? `, ${estimate.toLowerCase()}` : ''}`
      : 'Done for today. Free Practice';

  // The words beside the number and the time line belong to this effect too: when the count
  // changes, the words that change roll with the number (see rollWords), in the same frame.
  const unitText = shownDue === 1 ? 'card due' : 'cards due';
  const estText = estimate ?? '';
  useLayoutEffect(() => {
    if (state !== 'due') return;
    if (unitRef.current) rollWords(unitRef.current, unitText);
    if (estRef.current) rollWords(estRef.current, estText);
  }, [state, unitText, estText]);

  return (
    <button
      type="button"
      className={`pile ${state === 'clear' ? 'clear' : ''}`}
      data-state={state}
      aria-label={label}
      onPointerEnter={(e) => e.pointerType === 'mouse' && setPointer({ hover: true })}
      onPointerLeave={() => setPointer({ hover: false, press: false })}
      onPointerDown={() => setPointer({ press: true })}
      onPointerUp={() => setPointer({ press: false })}
      onPointerCancel={() => setPointer({ press: false })}
      onClick={() => {
        if (liveState === 'due') {
          playClick(340);
          onReviewAll();
        } else onPractice();
      }}
    >
      {[2, 1, 0].map((i) => (
        <span
          key={i}
          aria-hidden="true"
          className={`pile-card pile-card-${i + 1}`}
          ref={(el) => {
            backRefs.current[i] = el as HTMLDivElement | null;
          }}
        />
      ))}
      <span className="pile-carrier" aria-hidden="true" ref={carrierRef as React.RefObject<HTMLSpanElement>}>
        <span className="pile-tag">{state === 'due' ? 'today' : 'done'}</span>
      </span>
      <span className="pile-top" ref={topRef as React.RefObject<HTMLSpanElement>}>
        <Swap as="span" id={state}>
        <span className="pile-body">
          {state === 'due' ? (
            <>
              <span className="flex items-baseline gap-2">
                <span className="pile-num tabular-nums" ref={numRef} />
                <span className="pile-unit pile-words" ref={unitRef} />
              </span>
              <span className="pile-meta" style={{ marginTop: 6 }}>
                {from}
              </span>
            </>
          ) : (
            <>
              <span className="pile-title">Done for today</span>
              <span className="pile-meta">{clearNote}</span>
            </>
          )}
        </span>
        </Swap>
        <span className="pile-foot">
          <Swap as="span" id={state}>
            {state === 'due' ? (
              <span className="pile-meta pile-words" ref={estRef} />
            ) : (
              <span className="pile-meta">{reviewed > 0 ? `You reviewed ${reviewed} today` : ''}</span>
            )}
          </Swap>
          <span className={`pile-key ${state === 'clear' ? 'plain' : ''}`} aria-hidden="true">
            {state === 'due' ? 'Start Review' : 'Free Practice'}
          </span>
        </span>
      </span>
    </button>
  );
}

/** The old count slides up and out while the new one rises in. Quick changes blend: every old count leaves. */
const wordSpans = (words: string[]) =>
  words.map((w) => {
    const sp = document.createElement('span');
    sp.textContent = w;
    return sp;
  });
const shownWords = (el: HTMLElement) =>
  [...el.children]
    .map((c) => (c.classList.contains('roll') ? (c.lastElementChild?.textContent ?? '') : (c.textContent ?? '')))
    .join(' ')
    .split(' ')
    .filter(Boolean);

/**
 * Words that change with the count ("cards due" to "card due", "About 3 minutes"
 * to "About 2 minutes"). Only the words that change roll, exactly as the number
 * rolls (rollNumber: the same distance, curves and times, in the same frame).
 * The words that stay do not roll: the ones after a change slide to their new
 * place at the number's pace. An empty element gets its words at once.
 */
function rollWords(el: HTMLElement, text: string) {
  const b = text.split(' ').filter(Boolean);
  const a = shownWords(el);
  if (a.join(' ') === b.join(' ')) return;
  if (a.length === 0 || motionReduced()) {
    el.replaceChildren(...wordSpans(b));
    return;
  }
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  // The same words before and after the change (they do not move on their own), and one box for the words that change.
  const roll = document.createElement('span');
  roll.className = 'roll';
  const old = document.createElement('span');
  old.textContent = a.slice(pre, a.length - suf).join(' ');
  roll.append(old);
  el.replaceChildren(...wordSpans(b.slice(0, pre)), roll, ...wordSpans(b.slice(b.length - suf)));
  const w0 = roll.getBoundingClientRect().width;
  const next = document.createElement('span');
  next.textContent = b.slice(pre, b.length - suf).join(' ');
  roll.append(next);
  const w1 = next.getBoundingClientRect().width;
  if (Math.abs(w1 - w0) > 0.5) roll.animate([{ width: `${w0}px` }, { width: `${w1}px` }], { duration: 380, easing: EASE.even });
  old.style.opacity = '0';
  old.animate([{ transform: 'none', opacity: 1 }, { transform: 'translateY(-70%)', opacity: 0 }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
    .finished.then(() => old.remove(), () => old.remove());
  next.animate([{ transform: 'translateY(70%)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 380, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' });
}

function rollNumber(el: HTMLElement, to: number) {
  const olds = [...el.children] as HTMLElement[];
  const w0 = el.getBoundingClientRect().width;
  const next = document.createElement('span');
  next.textContent = String(to);
  el.append(next);
  if (motionReduced()) {
    for (const o of olds) o.remove();
    return;
  }
  // A number with fewer or more digits: the box changes width with the roll, so the words
  // beside it slide (as RollNumber does), instead of moving in one frame when the old digits go.
  el.getAnimations().forEach((a) => a.cancel());
  const w1 = next.getBoundingClientRect().width;
  if (Math.abs(w1 - w0) > 0.5) el.animate([{ width: `${w0}px` }, { width: `${w1}px` }], { duration: 380, easing: EASE.even });
  for (const o of olds) {
    o.getAnimations().forEach((a) => a.cancel());
    o.style.opacity = '0';
    o.animate([{ transform: 'none', opacity: 1 }, { transform: 'translateY(-70%)', opacity: 0 }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
      .finished.then(() => o.remove(), () => o.remove());
  }
  next.animate([{ transform: 'translateY(70%)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 380, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' });
}

const DAY_MS = 86_400_000;

function startOfDay(t: number) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "Reviewed today", "Reviewed 3 days ago": calendar days on this device. */
function lastReviewText(at: number | null): string {
  if (at === null) return 'Not reviewed yet';
  const days = Math.round((startOfDay(Date.now()) - startOfDay(at)) / DAY_MS);
  if (days <= 0) return 'Reviewed today';
  if (days === 1) return 'Reviewed yesterday';
  if (days < 30) return `Reviewed ${days} days ago`;
  return `Reviewed on ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** "Next review at 6:40 PM", "Next review tomorrow" or "Next review on Dec 9". */
function nextReviewText(at: number): string {
  const tomorrow = Math.round((startOfDay(at) - startOfDay(Date.now())) / DAY_MS) === 1;
  return `Next review ${tomorrow ? 'tomorrow' : nextDueText(at)}`;
}

/** "at 6:40 PM", "tomorrow at 9:10 AM" or "on Dec 9". */
function nextDueText(at: number): string {
  const days = Math.round((startOfDay(at) - startOfDay(Date.now())) / DAY_MS);
  const time = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (days <= 0) return `at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `on ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}
