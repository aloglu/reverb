import { useEffect, useRef, useState } from 'react';

/** True when the app runs with reduced motion (Settings, or the system setting). */
export function motionReduced(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduced';
}

/**
 * True on devices with a physical keyboard/pointer (desktop).
 * On phones and tablets (touchscreens), never programmatically focus text fields
 * so the on-screen keyboard only opens when the user explicitly taps a field.
 */
export function canAutoFocus(): boolean {
  return typeof window !== 'undefined' && (window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false);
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

/**
 * Calls `fn` after the browser has drawn the page as it is now, so a change of state in
 * `fn` moves from there. Call it in an effect of the render that put the element on the
 * page: counted from an earlier moment (a click), the element may not be there yet on a
 * busy phone, and then it shows with no motion. Returns a function that cancels it.
 */
export function afterPaint(fn: () => void): () => void {
  let raf = window.requestAnimationFrame(() => {
    raf = window.requestAnimationFrame(fn);
  });
  return () => window.cancelAnimationFrame(raf);
}

/** The last value seen while `keep` was true: content to show during an exit. */
export function useHeld<T>(value: T, keep: boolean): T {
  const held = useRef(value);
  if (keep) held.current = value;
  return held.current;
}
