import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { motionReduced } from '../lib/presence';
import { EASE } from '../lib/motion';

const SPRING = EASE.spring;
const SPRING_BACK = EASE.springBack;
const EASE_OUT = EASE.out;

type Frame = { opacity: string; transform: string };
/** One half of a swap: the frame the content leaves to (exit) or comes from (entry). */
export interface SwapStep {
  ms: number;
  easing: string;
  frame: Frame | null;
}
export interface SwapMotion {
  exit: SwapStep;
  enter: SwapStep;
}

/** The default: the old content rises a little as it fades, then the new one rises in. */
export const RISE = (ms = 220): SwapMotion => ({
  exit: { ms: Math.round(ms * 0.8), easing: EASE_OUT, frame: { opacity: '0', transform: 'translate(0px, -4px)' } },
  enter: { ms, easing: SPRING, frame: { opacity: '0', transform: 'translate(0px, 6px)' } },
});
/** For two keys side by side: the content slides toward the key that was clicked (dir 1 = to the right). */
export const SIDE = (dir: 1 | -1): SwapMotion => ({
  exit: { ms: 140, easing: SPRING_BACK, frame: { opacity: '0', transform: `translate(${-16 * dir}px, 0px)` } },
  enter: { ms: 260, easing: SPRING, frame: { opacity: '0', transform: `translate(${16 * dir}px, 0px)` } },
});
/** The words in a key change: the old words rise out, then the new words rise in from below. */
export const LABEL: SwapMotion = {
  exit: { ms: 110, easing: EASE_OUT, frame: { opacity: '0', transform: 'translate(0px, -6px)' } },
  enter: { ms: 240, easing: SPRING, frame: { opacity: '0', transform: 'translate(0px, 6px)' } },
};
/** A study card going back into the stack (undeal) and a card being dealt. */
export const UNDEAL: SwapStep = { ms: 180, easing: SPRING_BACK, frame: { opacity: '0', transform: 'translate3d(0px, 12px, 0px) scale(0.975)' } };
export const DEAL: SwapStep = { ms: 300, easing: SPRING, frame: { opacity: '0', transform: 'translate3d(0px, 12px, 0px) scale(0.975)' } };
/** No motion of its own: the new content brings its own entry. */
export const PLAIN: SwapStep = { ms: 0, easing: SPRING, frame: null };

const REST: Frame = { opacity: '1', transform: 'none' };

/**
 * Swaps one content for another in sequence: the old content plays its exit,
 * then the new content plays its entry at once, with no pause between. The
 * two never show in the same space at the same time. The box keeps the old
 * size during the exit, then grows or shrinks to the new size during the
 * entry, so nothing below it (or beside it, with size "width") jumps.
 *
 * `id` names the content: a new id starts a swap. On first render nothing
 * moves. A change back during the exit brings the old content back from
 * where it is. `motion` picks the exit and entry for each change.
 */
export function Swap({
  id,
  children,
  className = '',
  ms = 220,
  motion,
  as: Tag = 'div',
  layerClassName = '',
  size = 'height',
  onShow,
}: {
  id: string;
  children: ReactNode;
  className?: string;
  /** The entry time of the default motion. */
  ms?: number;
  motion?: (from: string, to: string) => SwapMotion;
  /** `span` inside a button, where a div is not allowed. */
  as?: 'div' | 'span';
  /** Classes for the content layer, for example to keep a flex layout. */
  layerClassName?: string;
  /** The size that follows the new content: height (a block), width (words in a key), or both. */
  size?: 'height' | 'width' | 'both';
  /** The content with this id is now in the box (the old one has left). What is around the box
   *  can change here, in the same frame. */
  onShow?: (id: string) => void;
}) {
  // `shown`: the id of the content on screen. During an exit it is the old id.
  const [shown, setShown] = useState(id);
  const [phase, setPhase] = useState<'idle' | 'exit' | 'gone' | 'enter'>('idle');
  // The old content is gone: the content that is wanted in this very render comes in. (Chosen
  // any earlier, it could be out of date by now, and would have to leave as it comes in.)
  if (phase === 'gone') {
    setShown(id);
    setPhase('enter');
  }
  const lastNode = useRef<ReactNode>(children);
  const box = useRef<HTMLElement>(null);
  const layer = useRef<HTMLElement>(null);
  const sizeBefore = useRef<{ w: number; h: number } | null>(null);
  const plan = useRef<SwapMotion>(RISE(ms));
  const exitAnim = useRef<Animation | null>(null);
  const reduced = motionReduced();

  if (shown === id && phase !== 'exit') lastNode.current = children;
  // The old content stays as it was while it leaves.
  const node = shown === id ? children : lastNode.current;

  // A new id: the old content starts its exit (or, back to the shown id, it comes back).
  const prevId = useRef(id);
  useLayoutEffect(() => {
    if (prevId.current === id) return;
    const from = prevId.current;
    prevId.current = id;
    const el = layer.current;
    if (reduced || !el) {
      setShown(id);
      setPhase('idle');
      return;
    }
    // It changed as the old content went: the entry (below) brings it in.
    if (id === shown && phase === 'enter') return;
    if (id === shown) {
      // Back during the exit: the old content returns from where it is.
      const cs = getComputedStyle(el);
      el.getAnimations().forEach((a) => a.cancel());
      el.animate([{ opacity: cs.opacity, transform: cs.transform }, REST], { duration: plan.current.enter.ms || 200, easing: SPRING });
      setPhase('idle');
      return;
    }
    plan.current = motion ? motion(from, id) : RISE(ms);
    if (phase === 'exit') return; // Already leaving: the newest content comes next.
    const cs = getComputedStyle(el);
    el.getAnimations().forEach((a) => a.cancel());
    const { exit } = plan.current;
    exitAnim.current = exit.frame && exit.ms > 0
      ? el.animate([{ opacity: cs.opacity, transform: cs.transform }, exit.frame], { duration: exit.ms, easing: exit.easing, fill: 'forwards' })
      : null;
    setPhase('exit');
  });

  // The exit ends: the new content comes in.
  // It waits for the exit animation itself, so a slow frame never cuts the exit short.
  useEffect(() => {
    if (phase !== 'exit') return;
    let live = true;
    const next = () => {
      if (!live) return;
      const b = box.current;
      // Layout sizes, not screen sizes: a parent that scales (a sheet that opens) must not change them.
      sizeBefore.current = b ? { w: b.offsetWidth, h: b.offsetHeight } : null;
      setPhase('gone');
    };
    const anim = exitAnim.current;
    if (anim) anim.finished.then(next, () => undefined);
    else next();
    return () => {
      live = false;
    };
  }, [phase]);

  // The entry, and the box's height from the old content's to the new content's.
  useLayoutEffect(() => {
    if (phase !== 'enter') return;
    const el = layer.current;
    const b = box.current;
    const { enter } = plan.current;
    if (el) {
      el.getAnimations().forEach((a) => a.cancel());
      if (enter.frame && enter.ms > 0) el.animate([enter.frame, REST], { duration: enter.ms, easing: enter.easing });
    }
    // The box goes from the old content's size to the new content's size, so nothing beside or below it jumps.
    const was = sizeBefore.current;
    if (b && was) {
      const r = { width: b.offsetWidth, height: b.offsetHeight };
      const from: Keyframe = {};
      const to: Keyframe = {};
      if (size !== 'width' && Math.abs(was.h - r.height) > 0.5) {
        from.height = `${was.h}px`;
        to.height = `${r.height}px`;
      }
      if (size !== 'height' && Math.abs(was.w - r.width) > 0.5) {
        from.width = `${was.w}px`;
        to.width = `${r.width}px`;
      }
      if (Object.keys(from).length > 0) {
        b.getAnimations().forEach((a) => a.cancel());
        b.style.overflow = 'clip';
        b.style.setProperty('overflow-clip-margin', '6px');
        // A room that changes size moves what is around it: even pace (see EASE.even).
        const anim = b.animate([from, to], { duration: Math.max(enter.ms, 200), easing: EASE.even });
        const done = () => {
          if (b.getAnimations().length > 0) return;
          b.style.overflow = '';
          b.style.removeProperty('overflow-clip-margin');
        };
        anim.finished.then(done, done);
      }
    }
    const t = window.setTimeout(() => setPhase('idle'), enter.ms);
    return () => window.clearTimeout(t);
  }, [phase]);

  const onShowRef = useRef(onShow);
  onShowRef.current = onShow;
  useLayoutEffect(() => {
    onShowRef.current?.(shown);
  }, [shown]);

  const leaving = phase === 'exit';
  return (
    <Tag ref={box as React.RefObject<HTMLDivElement & HTMLSpanElement>} className={`swap-box ${className}`}>
      <Tag
        key={shown}
        ref={layer as React.RefObject<HTMLDivElement & HTMLSpanElement>}
        className={`swap-layer ${layerClassName}`}
        data-leaving={leaving || undefined}
        inert={leaving || undefined}
      >
        {node}
      </Tag>
    </Tag>
  );
}
