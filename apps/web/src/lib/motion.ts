import { useLayoutEffect, useRef, type RefObject } from 'react';
import { motionReduced } from './presence';

/**
 * The app's motion curves, in one place for code that animates with the Web
 * Animations API. The CSS twins are the --spring custom properties in theme.css.
 */
export const EASE = {
  /** Comes to rest softly: entries, size changes. */
  spring: 'cubic-bezier(0.22, 1, 0.36, 1)',
  /** Speeds up as it leaves: exits that go back the way they came. */
  springBack: 'cubic-bezier(0.64, 0, 0.78, 0)',
  /** A quick exit. */
  out: 'cubic-bezier(0.55, 0, 0.75, 0.2)',
  /** Even pace, soft at both ends: a room that opens or closes (the CSS twin: .reveal-even).
   *  A spring moves most in its first frames, so a short move under it would look like a cut. */
  even: 'cubic-bezier(0.45, 0, 0.2, 1)',
  /** A thing thrown into a place: slow start, fast middle, soft landing. */
  throw: 'cubic-bezier(0.5, 0, 0.2, 1)',
} as const;

/**
 * Runs an animation and waits for its real end (not a timer), so a slow frame
 * never cuts the next step short. With reduced motion it ends at once.
 */
export function play(el: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Promise<void> {
  if (motionReduced()) return Promise.resolve();
  const anim = el.animate(frames, options);
  return anim.finished.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Waits until an element's CSS transitions end (for example a Reveal that
 * opens or closes). `maxMs` is a safety limit if no transition runs.
 */
export function transitionsEnd(el: Element | null, maxMs = 800): Promise<void> {
  if (!el || motionReduced()) return Promise.resolve();
  return new Promise((resolve) => {
    // Let the browser start the transition first.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const running = el.getAnimations().filter((a) => a instanceof CSSTransition);
        if (running.length === 0) return resolve();
        const timer = window.setTimeout(resolve, maxMs);
        Promise.allSettled(running.map((a) => a.finished)).then(() => {
          window.clearTimeout(timer);
          resolve();
        });
      }),
    );
  });
}

/** How long a block takes to grow or shrink to its new content (the CSS twin: Reveal, 0.24s-0.3s). */
export const SIZE_MS = 320;

/**
 * A block whose content changes at once (a list comes in or goes) grows or
 * shrinks to its new height instead of changing size in one frame, so nothing
 * under it jumps. Each change of `key` animates from the height the block had
 * (kept up to date by a ResizeObserver, so other size changes are known) to
 * its new height. The content is not clipped while the block changes size.
 */
export function useHeightChange(ref: RefObject<HTMLElement | null>, key: unknown) {
  const last = useRef<number | null>(null);
  const anim = useRef<Animation | null>(null);

  const watched = useRef<{ el: HTMLElement; ro: ResizeObserver } | null>(null);

  // The block can come and go (for example with a mode): watch the one that is there now.
  useLayoutEffect(() => {
    const el = ref.current;
    if (watched.current?.el === el) return;
    watched.current?.ro.disconnect();
    watched.current = null;
    last.current = null;
    if (!el) return;
    last.current = el.offsetHeight;
    const ro = new ResizeObserver(() => {
      // While it animates, the height is ours, not the content's.
      if (!anim.current) last.current = el.offsetHeight;
    });
    ro.observe(el);
    watched.current = { el, ro };
  });
  useLayoutEffect(() => () => watched.current?.ro.disconnect(), []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || last.current === null || watched.current?.el !== el) return;
    const from = anim.current ? el.getBoundingClientRect().height : last.current;
    anim.current?.cancel();
    anim.current = null;
    const to = el.offsetHeight;
    last.current = to;
    if (Math.abs(from - to) < 1 || motionReduced()) return;
    const a = el.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: SIZE_MS, easing: EASE.even });
    anim.current = a;
    const done = () => {
      if (anim.current === a) anim.current = null;
      last.current = el.offsetHeight;
    };
    a.finished.then(done, done);
    // `key` is the only trigger: a change of it is a content change to animate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
