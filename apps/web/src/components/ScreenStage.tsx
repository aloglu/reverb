import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ScreenName } from './TopBar';
import { FIRST_ENTRY, screenMotion, type ScreenMotion } from '../lib/screenMotion';
import { motionReduced } from '../lib/presence';

/**
 * Shows one page at a time and moves between pages in a fixed order:
 *
 * 1. The old page plays its exit. The new page is already in the document,
 *    invisible, so it can load its data meanwhile.
 * 2. When the exit ends and the new page has its first data (or after
 *    WAIT_LIMIT_MS, whichever comes first), the new page plays its entry.
 *
 * So two pages never show at the same time, and a page never comes in
 * empty and then fills up. screenMotion() picks the motion for each change.
 */

/** How long a page may wait for its data after the old page has left. */
const WAIT_LIMIT_MS = 300;

type Phase = 'enter' | 'idle' | 'exit' | 'wait';
interface Page<S> {
  screen: ScreenName;
  stack: S;
  /**
   * The user came back to it, so its own entries are skipped (its lists and cards do not come in
   * again, as after a refresh): how long the page as a whole moves, 0 after swipe-back.
   * It stays for as long as the page is there, also while it leaves: if the entries were
   * allowed again later, the browser would play them then.
   */
  backMs?: number;
}
interface StageState<S> {
  /** The page on screen, or leaving. Null while the next page waits for its data. */
  cur: Page<S> | null;
  /** The page that comes next: in the document but invisible. */
  next: Page<S> | null;
  phase: Phase;
  motion: ScreenMotion;
  /** Clip tall exiting pages to viewport height when at scroll top, so iOS WebKit never downscales the GPU layer. */
  clipExit: boolean;
}

/** True once the page is on screen: it no longer waits behind the old page. */
const ShownContext = createContext(true);
const SettledContext = createContext(true);

/** Deep links can scroll to a section after the entry stops clipping the page. */
export function useScreenSettled(): boolean {
  return useContext(SettledContext);
}

const BackContext = createContext<number | null>(null);

/**
 * Null, or if the user came back to this page: how long it moves as a whole (0 after swipe-back).
 * Then the page shows as it was left, without its own entries.
 */
export function useScreenBackMs(): number | null {
  return useContext(BackContext);
}

/**
 * A page mounts before it shows (it loads its data while the old page
 * leaves). A motion that must be seen, such as the Today pile's arrival,
 * starts when this turns true.
 */
export function useScreenShown(): boolean {
  return useContext(ShownContext);
}

/** A page reports whether its first data is ready. */
const ReadyContext = createContext<((ready: boolean | undefined) => void) | null>(null);

/**
 * Call in a page with `false` until its first data is in. The page then
 * comes in complete. Pages that never call it count as ready.
 */
export function useScreenReady(ready: boolean) {
  const report = useContext(ReadyContext);
  useLayoutEffect(() => {
    report?.(ready);
  }, [report, ready]);
  useLayoutEffect(() => () => report?.(undefined), [report]);
}

export function ScreenStage<S>({
  screen,
  stack,
  back = false,
  instant = false,
  restoreScrollY = 0,
  onDisplayScreenChange,
  render,
}: {
  screen: ScreenName;
  stack: S;
  /** The user goes back: the page returns to where it was scrolled, and its own entries are skipped. */
  back?: boolean;
  /** Switch without exit and entry (swipe-back: the system moved the page). */
  instant?: boolean;
  /** Where the page was scrolled, for `back`. */
  restoreScrollY?: number;
  /** Fires with the screen currently occupying the viewport (switches during the blank wait phase). */
  onDisplayScreenChange?: (screen: ScreenName | null) => void;
  render: (screen: ScreenName, stack: S) => ReactNode;
}) {
  const [st, setSt] = useState<StageState<S>>(() =>
    motionReduced()
      ? { cur: { screen, stack }, next: null, phase: 'idle', motion: FIRST_ENTRY, clipExit: false }
      : { cur: null, next: { screen, stack }, phase: 'wait', motion: FIRST_ENTRY, clipExit: false },
  );
  // Readiness by page, written at once by the pages (their layout effects run before this component's effects).
  const ready = useRef(new Map<ScreenName, boolean>());
  const [readyTick, setReadyTick] = useState(0);
  const reporters = useRef(new Map<ScreenName, (r: boolean | undefined) => void>());
  const reporter = (name: ScreenName) => {
    let fn = reporters.current.get(name);
    if (!fn) {
      fn = (r) => {
        if (r === undefined) ready.current.delete(name);
        else ready.current.set(name, r);
        setReadyTick((n) => n + 1);
      };
      reporters.current.set(name, fn);
    }
    return fn;
  };

  // The newest stack each page had while it was the current page. A leaving
  // page shows this, not the stack it had when it was asked for (that one can
  // be old, or null when the page opened before the stacks loaded).
  const lastStack = useRef(new Map<ScreenName, S>());
  lastStack.current.set(screen, stack);
  // When the wait for the next page's data started, so the limit counts from there.
  const waitSince = useRef<number | null>(null);

  // A new page asked for (derived state, set during render).
  const target = st.next?.screen ?? st.cur?.screen;
  if (screen !== target) {
    const next = (motion: ScreenMotion): Page<S> => ({ screen, stack, backMs: back ? motion.enterMs : undefined });
    if (motionReduced() || instant) {
      setSt({ cur: { screen, stack, backMs: back ? 0 : undefined }, next: null, phase: 'idle', motion: st.motion, clipExit: false });
    } else if (st.phase === 'exit' && st.cur?.screen === screen) {
      // Back to the page that is leaving: it comes back in.
      setSt({ cur: st.cur, next: null, phase: 'enter', motion: screenMotion(st.next!.screen, screen), clipExit: false });
    } else if (st.phase === 'exit' || st.phase === 'wait') {
      // Another change while one runs: the newest page is the one that comes next.
      const nextMotion = st.cur ? screenMotion(st.cur.screen, screen) : st.motion;
      setSt({ ...st, next: next(nextMotion), motion: nextMotion });
    } else {
      const atTop = typeof window === 'undefined' || window.scrollY <= 2;
      const motion = screenMotion(st.cur!.screen, screen);
      setSt({ cur: st.cur, next: next(motion), phase: 'exit', motion, clipExit: atTop });
    }
  }

  // Exit timer: isolated from readyTick and next changes so it never restarts mid-exit.
  useEffect(() => {
    if (st.phase !== 'exit') return;
    const t = window.setTimeout(
      () => setSt((s) => (s.phase === 'exit' ? { ...s, cur: null, phase: 'wait', clipExit: false } : s)),
      st.motion.exitMs,
    );
    return () => window.clearTimeout(t);
  }, [st.phase, st.motion.exitMs]);

  // Wait phase: hold only until the next page is ready or WAIT_LIMIT_MS elapses.
  const nextScreen = st.next?.screen;
  useEffect(() => {
    waitSince.current = null;
  }, [nextScreen]);

  useEffect(() => {
    if (st.phase !== 'wait' || !nextScreen) return;
    waitSince.current ??= performance.now();
    const go = () => {
      waitSince.current = null;
      // A new page starts at its top. Now no page shows, so the scroll change is not seen,
      // and the entry plays where the user looks.
      if (window.scrollY !== 0) window.scrollTo({ top: 0, behavior: 'instant' });
      setSt((s) => (s.phase === 'wait' && s.next ? { ...s, cur: s.next, next: null, phase: 'enter', clipExit: false } : s));
    };
    if (ready.current.get(nextScreen) !== false) {
      go();
      return;
    }
    const t = window.setTimeout(go, Math.max(0, WAIT_LIMIT_MS - (performance.now() - waitSince.current)));
    return () => window.clearTimeout(t);
  }, [st.phase, nextScreen, readyTick]);

  // Enter timer: isolated from readyTick so unmounting the old screen never restarts it.
  useEffect(() => {
    if (st.phase !== 'enter') return;
    // The entry class goes when the entry ends, so no transform stays on the page.
    const t = window.setTimeout(() => setSt((s) => (s.phase === 'enter' ? { ...s, phase: 'idle' } : s)), st.motion.enterMs);
    return () => window.clearTimeout(t);
  }, [st.phase, st.motion.enterMs]);

  // With reduced motion the page changes at once; it still starts at its top.
  const shown = st.cur?.screen;
  const displayScreen: ScreenName | null = st.cur?.screen ?? (st.phase === 'wait' ? st.next?.screen ?? null : null);
  useLayoutEffect(() => {
    onDisplayScreenChange?.(displayScreen);
  }, [displayScreen, onDisplayScreenChange]);

  // Back: the page moves in at the place where the user left it. Only now is the page in the
  // flow, so only now can it scroll there.
  const arrivesBack = back && st.phase === 'enter' && st.cur?.backMs !== undefined && st.cur.screen === screen;
  useLayoutEffect(() => {
    if (arrivesBack && window.scrollY !== restoreScrollY) window.scrollTo({ top: restoreScrollY, behavior: 'instant' });
  }, [arrivesBack, restoreScrollY]);

  const atOnce = instant || (back && motionReduced());
  useLayoutEffect(() => {
    if (atOnce) {
      if (window.scrollY !== restoreScrollY) window.scrollTo({ top: restoreScrollY, behavior: 'instant' });
    } else if (motionReduced() && window.scrollY !== 0) {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }, [shown, atOnce, restoreScrollY]);

  // The current page gets the current stack; a leaving page keeps the newest one it had.
  const live = (p: Page<S>): S => (p.screen === screen ? stack : lastStack.current.has(p.screen) ? lastStack.current.get(p.screen)! : p.stack);
  // Clipped to one screen, a page could not be scrolled down.
  const clipCur = (st.phase === 'enter' && !(arrivesBack && restoreScrollY > 2)) || (st.phase === 'exit' && st.clipExit);
  const curClass = `${st.phase === 'exit' ? st.motion.exit : st.phase === 'enter' ? st.motion.enter : ''}${clipCur ? ' screen-layer-clip' : ''}`.trim();
  // One keyed list, so a page keeps its instance (and its data) when it moves from waiting to shown.
  const layers: { p: Page<S>; className: string; hidden: boolean }[] = [];
  if (st.cur) layers.push({ p: st.cur, className: curClass, hidden: st.phase === 'exit' });
  if (st.next && st.next.screen !== st.cur?.screen) layers.push({ p: st.next, className: 'screen-layer-pending', hidden: true });

  return (
    <div className="screen-stack">
      {layers.map(({ p, className, hidden }) => (
        // A waiting page is not inert: a field in it may take the focus as it mounts.
        <div key={p.screen} className={`screen-layer ${className}${p.backMs !== undefined ? ' screen-layer-back' : ''}`} inert={(hidden && className !== 'screen-layer-pending') || undefined} aria-hidden={hidden || undefined}>
          <ShownContext.Provider value={className !== 'screen-layer-pending'}>
            <BackContext.Provider value={p.backMs ?? null}>
              <SettledContext.Provider value={st.phase === 'idle'}>
                <ReadyContext.Provider value={reporter(p.screen)}>{render(p.screen, live(p))}</ReadyContext.Provider>
              </SettledContext.Provider>
            </BackContext.Provider>
          </ShownContext.Provider>
        </div>
      ))}
    </div>
  );
}
