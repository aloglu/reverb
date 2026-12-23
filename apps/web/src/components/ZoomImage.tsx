import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motionReduced, usePresence } from '../lib/presence';

const MAX_SCALE = 6;
/** One click or tap on the picture zooms in this much. */
const TAP_SCALE = 2.5;

/**
 * A card picture. The card shows it small, so the words keep their room; a tap
 * opens it over the whole screen, where it can be zoomed. The page itself never
 * zooms (see main.tsx), so without this a detailed picture could not be read.
 */
export function ZoomImage({ src, className }: { src: string; className: string }) {
  const [open, setOpen] = useState(false);
  const viewer = usePresence(open, 180);
  return (
    <>
      <button
        type="button"
        className="card-pic"
        aria-label="Enlarge image"
        onClick={(e) => {
          // The card under the picture must not flip.
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <img src={src} alt="" className={className} style={{ border: '1px solid var(--line)' }} draggable={false} />
      </button>
      {viewer.mounted && <ImageViewer src={src} leaving={viewer.leaving} onClose={() => setOpen(false)} />}
    </>
  );
}

interface View {
  scale: number;
  x: number;
  y: number;
}
const FIT: View = { scale: 1, x: 0, y: 0 };

function ImageViewer({ src, leaving, onClose }: { src: string; leaving: boolean; onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const closeKey = useRef<HTMLButtonElement>(null);
  const view = useRef<View>(FIT);
  const [zoomed, setZoomed] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  /** Show a view. The picture never leaves the screen: it moves only as far as its own edges. */
  const show = (next: View, smooth: boolean) => {
    const el = img.current;
    if (!el) return;
    const scale = Math.min(MAX_SCALE, Math.max(1, next.scale));
    const roomX = Math.max(0, (el.offsetWidth * scale - window.innerWidth) / 2);
    const roomY = Math.max(0, (el.offsetHeight * scale - window.innerHeight) / 2);
    const v = {
      scale,
      x: Math.min(roomX, Math.max(-roomX, next.x)),
      y: Math.min(roomY, Math.max(-roomY, next.y)),
    };
    view.current = v;
    el.style.transition = smooth && !motionReduced() ? 'transform 0.28s var(--spring)' : 'none';
    el.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.scale})`;
    setZoomed(v.scale > 1.01);
  };
  /** Change the zoom and keep the point under the finger or the pointer in its place. */
  const zoomAt = (scale: number, cx: number, cy: number, smooth: boolean) => {
    const v = view.current;
    const to = Math.min(MAX_SCALE, Math.max(1, scale));
    const px = cx - window.innerWidth / 2;
    const py = cy - window.innerHeight / 2;
    const k = to / v.scale;
    show({ scale: to, x: px - (px - v.x) * k, y: py - (py - v.y) * k }, smooth);
  };
  const zoomRef = useRef(zoomAt);
  zoomRef.current = zoomAt;

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeKey.current?.focus({ preventScroll: true });
    // Keys belong to the picture while it is open: Space must not flip the card under it.
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') closeRef.current();
      // The Close key is the only thing to reach.
      if (e.key === 'Tab') e.preventDefault();
    };
    document.addEventListener('keydown', onKey, true);
    // React adds wheel listeners as passive, and a passive one cannot stop the page behind from scrolling.
    const el = root.current;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoomRef.current(view.current.scale * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY, false);
    };
    el?.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      document.removeEventListener('keydown', onKey, true);
      el?.removeEventListener('wheel', onWheel);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  // One finger moves a zoomed picture, two fingers zoom it.
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(false);
  const onPointerMove = (e: React.PointerEvent) => {
    const was = fingers.current.get(e.pointerId);
    if (!was) return;
    const now = { x: e.clientX, y: e.clientY };
    const other = [...fingers.current].find(([id]) => id !== e.pointerId)?.[1];
    if (other) {
      const d0 = Math.hypot(was.x - other.x, was.y - other.y);
      const d1 = Math.hypot(now.x - other.x, now.y - other.y);
      moved.current = true;
      zoomAt(view.current.scale * (d1 / Math.max(1, d0)), (now.x + other.x) / 2, (now.y + other.y) / 2, false);
    } else {
      // A finger is never quite still: a few pixels are still a tap.
      if (!moved.current && Math.hypot(now.x - was.x, now.y - was.y) < 6) return;
      moved.current = true;
      if (view.current.scale > 1) {
        show({ ...view.current, x: view.current.x + now.x - was.x, y: view.current.y + now.y - was.y }, false);
      }
    }
    fingers.current.set(e.pointerId, now);
  };
  const onPointerEnd = (e: React.PointerEvent) => void fingers.current.delete(e.pointerId);

  return createPortal(
    <div
      ref={root}
      className="pic-view"
      data-leaving={leaving || undefined}
      role="dialog"
      aria-modal="true"
      aria-label="Image"
      // A click on the picture must not take the focus from the Close key.
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (fingers.current.size === 0) moved.current = false;
        fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onPointerLeave={onPointerEnd}
      onClick={(e) => {
        // React passes clicks on to the card this picture belongs to, also from here.
        e.stopPropagation();
        if (moved.current) return;
        if (e.target !== img.current) return onClose();
        if (view.current.scale > 1.01) show(FIT, true);
        else zoomAt(TAP_SCALE, e.clientX, e.clientY, true);
      }}
    >
      <img ref={img} src={src} alt="" draggable={false} data-zoomed={zoomed || undefined} />
      <button ref={closeKey} type="button" className="t-btn icon-only pic-view-close" aria-label="Close" title="Close" onClick={onClose}>
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      </button>
    </div>,
    document.body,
  );
}
