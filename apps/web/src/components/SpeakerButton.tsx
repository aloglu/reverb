import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { motionReduced } from '../lib/presence';
import type { SpeechState } from '../lib/speech';
import { useMediaQuery } from '../lib/useMediaQuery';

const HOLD_MS = 350;
const DRAG_PX = 10;
const EDGE_PX = 6;
const OUT_SIZE = 44;
const STORAGE_KEY = 'reverb.speakerSpot';

export interface SpeakerSpot {
  side: 'left' | 'right';
  /** Normalized vertical position [0, 1] between card top and dock top. */
  y: number;
}

function loadSpot(): SpeakerSpot | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      ((parsed as SpeakerSpot).side === 'left' || (parsed as SpeakerSpot).side === 'right') &&
      typeof (parsed as SpeakerSpot).y === 'number' &&
      Number.isFinite((parsed as SpeakerSpot).y)
    ) {
      return { side: (parsed as SpeakerSpot).side, y: Math.max(0, Math.min(1, (parsed as SpeakerSpot).y)) };
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function saveSpot(spot: SpeakerSpot | null) {
  try {
    if (spot) localStorage.setItem(STORAGE_KEY, JSON.stringify(spot));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

interface SpeakerButtonProps {
  disabled: boolean;
  speechState: SpeechState;
  rate: number;
  stageRef: RefObject<HTMLDivElement | null>;
  dockRef: RefObject<HTMLDivElement | null>;
  onSpeak: (rate: number) => void;
  onStop: () => void;
  onFreeChange: (free: boolean) => void;
}

export function SpeakerButton({
  disabled,
  speechState,
  rate,
  stageRef,
  dockRef,
  onSpeak,
  onStop,
  onFreeChange,
}: SpeakerButtonProps) {
  const homeRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  // Phones and tablets only: with a mouse, the button stays in the header.
  const movable = useMediaQuery('(hover: none) and (pointer: coarse)');
  const movableRef = useRef(movable);
  movableRef.current = movable;
  const spotRef = useRef<SpeakerSpot | null>(loadSpot());
  const offRef = useRef({ x: 0.5, y: 0.5 });
  const pressRef = useRef<{
    x: number;
    y: number;
    id: number;
    slow: boolean;
    moved: boolean;
    timer: number | null;
  } | null>(null);
  const heldAtRef = useRef(0);
  const [down, setDown] = useState(false);
  const [lifted, setLifted] = useState(false);
  const [out, setOut] = useState(() => movable && spotRef.current !== null);

  const onSpeakRef = useRef(onSpeak);
  const onStopRef = useRef(onStop);
  const onFreeRef = useRef(onFreeChange);
  const disabledRef = useRef(disabled);
  onSpeakRef.current = onSpeak;
  onStopRef.current = onStop;
  onFreeRef.current = onFreeChange;
  disabledRef.current = disabled;

  const getRange = useCallback((): [number, number] => {
    const stageTop = stageRef.current?.getBoundingClientRect().top ?? 80;
    const dockTop = dockRef.current?.getBoundingClientRect().top ?? window.innerHeight - 96;
    const maxTop = Math.max(stageTop, dockTop - OUT_SIZE - 12);
    return [stageTop, maxTop];
  }, [dockRef, stageRef]);

  const put = useCallback((x: number, y: number) => {
    const home = homeRef.current;
    const btn = btnRef.current;
    if (!home || !btn) return;
    const h = home.getBoundingClientRect();
    btn.style.transform = `translate(${x - h.left}px, ${y - h.top}px)`;
  }, []);

  const isHomeward = useCallback(() => {
    const home = homeRef.current;
    const btn = btnRef.current;
    if (!home || !btn) return true;
    const k = btn.getBoundingClientRect();
    const h = home.getBoundingClientRect();
    const cx = k.left + k.width / 2;
    const cy = k.top + k.height / 2;
    const [top] = getRange();
    return cy < top - 4 || Math.hypot(cx - (h.left + h.width / 2), cy - (h.top + h.height / 2)) < 56;
  }, [getRange]);

  const rest = useCallback(() => {
    const spot = movableRef.current ? spotRef.current : null;
    const btn = btnRef.current;
    onFreeRef.current(spot !== null);
    setOut(spot !== null);
    if (!btn) return;
    if (!spot) {
      btn.style.transform = '';
      return;
    }
    const vw = document.documentElement.clientWidth;
    const page = Math.min(vw, 680);
    const left = (vw - page) / 2;
    const [a, b] = getRange();
    const x = spot.side === 'left' ? left + EDGE_PX : left + page - EDGE_PX - OUT_SIZE;
    const y = a + (b - a) * spot.y;
    put(x, y);
  }, [getRange, put]);

  useLayoutEffect(() => {
    rest();
  }, [rest, movable]);

  useEffect(() => {
    const onResize = () => {
      if (!pressRef.current?.moved) rest();
    };
    window.addEventListener('resize', onResize);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    if (ro) {
      if (stageRef.current) ro.observe(stageRef.current);
      if (dockRef.current) ro.observe(dockRef.current);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [dockRef, rest, stageRef]);

  // Prevent touch scrolling while dragging the speaker button on phones.
  useEffect(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const preventTouch = (e: TouchEvent) => e.preventDefault();
    btn.addEventListener('touchmove', preventTouch, { passive: false });
    return () => btn.removeEventListener('touchmove', preventTouch);
  }, []);

  const clearPress = useCallback(() => {
    const p = pressRef.current;
    pressRef.current = null;
    if (p?.timer !== null && p?.timer !== undefined) window.clearTimeout(p.timer);
    setDown(false);
    return p;
  }, []);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const p = pressRef.current;
      if (!p || e.pointerId !== p.id) return;
      if (!p.moved && movableRef.current && Math.hypot(e.clientX - p.x, e.clientY - p.y) > DRAG_PX) {
        p.moved = true;
        if (p.timer !== null) {
          window.clearTimeout(p.timer);
          p.timer = null;
        }
        setDown(false);
        if (p.slow) onStopRef.current();
        btnRef.current?.getAnimations().forEach((a) => a.cancel());
        setOut(true);
        setLifted(true);
      }
      if (p.moved) {
        put(e.clientX - offRef.current.x * OUT_SIZE, e.clientY - offRef.current.y * OUT_SIZE);
        onFreeRef.current(!isHomeward());
      }
    };

    const onPointerEnd = (e: PointerEvent) => {
      const p = pressRef.current;
      if (!p || e.pointerId !== p.id) return;
      const q = clearPress();
      if (!q) return;
      if (q.slow || q.moved) heldAtRef.current = performance.now();
      if (q.moved) {
        const btn = btnRef.current;
        const from = btn?.style.transform ?? '';
        const k = btn?.getBoundingClientRect();
        const [a, b] = getRange();
        setLifted(false);
        if (!k || isHomeward()) {
          spotRef.current = null;
        } else {
          const vw = document.documentElement.clientWidth;
          const span = Math.max(1, b - a);
          spotRef.current = {
            side: k.left + k.width / 2 < vw / 2 ? 'left' : 'right',
            y: Math.max(0, Math.min(1, (k.top - a) / span)),
          };
        }
        saveSpot(spotRef.current);
        rest();
        if (btn && !motionReduced()) {
          btn.animate([{ transform: from }, { transform: btn.style.transform || 'none' }], {
            duration: 380,
            easing: 'cubic-bezier(.3,1.35,.5,1)',
          });
        }
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
    };
  }, [clearPress, getRange, isHomeward, put, rest]);

  useEffect(() => {
    return () => {
      if (pressRef.current?.timer !== null && pressRef.current?.timer !== undefined) {
        window.clearTimeout(pressRef.current.timer);
      }
    };
  }, []);

  function startPress(x = 0, y = 0, id = -1) {
    setDown(true);
    const entry = {
      x,
      y,
      id,
      slow: false,
      moved: false,
      timer: null as number | null,
    };
    if (!disabledRef.current) {
      entry.timer = window.setTimeout(() => {
        entry.timer = null;
        entry.slow = true;
        onSpeakRef.current(0.25);
      }, HOLD_MS);
    }
    pressRef.current = entry;
  }

  const isPressed = down || speechState === 'loading';
  const isPlaying = speechState === 'playing';
  const beatSec = (0.6 / Math.max(0.25, rate)).toFixed(2) + 's';

  return (
    <div ref={homeRef} className="speaker-home">
      <button
        ref={btnRef}
        type="button"
        className={`t-btn study-key speech-key${isPressed ? ' down' : ''}${isPlaying ? ' on' : ''}${out ? ' out' : ''}${lifted ? ' lift' : ''}`}
        style={{ '--beat': beatSec } as React.CSSProperties}
        disabled={disabled}
        aria-label={`Listen. Hold to listen slowly${movable ? ', drag to move' : ''}.`}
        aria-pressed={isPlaying}
        title={`Listen (R). Hold to listen slowly${movable ? ', drag to move' : ''}.`}
        onContextMenu={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onBlur={() => {
          if (pressRef.current?.id === -1) clearPress();
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || pressRef.current) return;
          heldAtRef.current = 0;
          const k = e.currentTarget.getBoundingClientRect();
          offRef.current = {
            x: k.width ? (e.clientX - k.left) / k.width : 0.5,
            y: k.height ? (e.clientY - k.top) / k.height : 0.5,
          };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Ignore synthetic pointer events
          }
          startPress(e.clientX, e.clientY, e.pointerId);
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (heldAtRef.current && performance.now() - heldAtRef.current < 500) {
            heldAtRef.current = 0;
            return;
          }
          if (!disabled) onSpeak(1);
        }}
        onKeyDown={(e) => {
          if (e.key !== ' ' && e.key !== 'Enter') return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat && !pressRef.current) startPress();
        }}
        onKeyUp={(e) => {
          if (!pressRef.current || pressRef.current.id !== -1 || (e.key !== ' ' && e.key !== 'Enter')) return;
          e.preventDefault();
          e.stopPropagation();
          const q = clearPress();
          if (q && !q.slow && !disabled) onSpeak(1);
        }}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M11 5 6 9H2v6h4l5 4V5Z" />
          <path className="speech-w" d="M15.5 8.5a5 5 0 0 1 0 7" />
          <path className="speech-w speech-w2" d="M19 5a10 10 0 0 1 0 14" />
        </svg>
        <span className="speech-word">Listen</span>
      </button>
    </div>
  );
}
