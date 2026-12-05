import { useEffect, useRef, useState } from 'react';

/** True when the app runs with reduced motion (Settings, or the system setting). */
export function motionReduced(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced';
}

/**
 * The value on screen lags behind `value` by `ms` when it changes, so the old
 * content can play its exit animation before the new content enters.
 * Returns [shown value, leaving, has changed before].
 * Rule: anything that animates in also animates out.
 */
export function useSwap<T>(value: T, ms = 150): [T, boolean, boolean] {
  const [shown, setShown] = useState(value);
  const changed = useRef(false);
  const leaving = !Object.is(shown, value);
  if (leaving) changed.current = true;
  useEffect(() => {
    if (!leaving) return;
    if (motionReduced()) {
      setShown(value);
      return;
    }
    const timer = window.setTimeout(() => setShown(value), ms);
    return () => window.clearTimeout(timer);
  }, [leaving, value, ms]);
  return [shown, leaving, changed.current];
}

/**
 * Keeps an element mounted while it plays its exit animation.
 * `mounted`: render it. `leaving`: give it its exit class.
 */
export function usePresence(open: boolean, ms = 200): { mounted: boolean; leaving: boolean } {
  // Mounts at once when it opens; when it closes, stays `ms` for the exit.
  // A close during the entry also plays the exit (it never vanishes at once).
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  useEffect(() => {
    if (open || !mounted) return;
    if (motionReduced()) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), ms);
    return () => window.clearTimeout(timer);
  }, [open, mounted, ms]);
  return { mounted: open || mounted, leaving: !open && mounted };
}

/** The last value seen while `keep` was true: content to show during an exit. */
export function useHeld<T>(value: T, keep: boolean): T {
  const held = useRef(value);
  if (keep) held.current = value;
  return held.current;
}
