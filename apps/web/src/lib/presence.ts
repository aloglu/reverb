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

/** The last value seen while `keep` was true: content to show during an exit. */
export function useHeld<T>(value: T, keep: boolean): T {
  const held = useRef(value);
  if (keep) held.current = value;
  return held.current;
}
