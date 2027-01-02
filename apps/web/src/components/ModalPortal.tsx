import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { afterPaint, canAutoFocus, motionReduced } from '../lib/presence';

const SHEET_EXIT_MS = 260;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const EDITABLE_SELECTOR =
  'textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"], input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="file"]):not([type="color"])';

/** Ref-counted body scroll lock that works reliably on iOS Safari (even with the on-screen keyboard open). */
let scrollLockCount = 0;
let lockedScrollY = 0;
let savedStyles: {
  bodyOverflow: string;
  bodyPosition: string;
  bodyTop: string;
  bodyLeft: string;
  bodyRight: string;
} | null = null;

let rootLockCount = 0;
let savedRootOverflow = '';

function lockRootScroll() {
  if (rootLockCount++ === 0) {
    savedRootOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
  }
}

function unlockRootScroll() {
  if (--rootLockCount === 0) document.documentElement.style.overflow = savedRootOverflow;
}

function lockBackgroundScroll() {
  if (scrollLockCount === 0) {
    lockedScrollY = window.scrollY;
    savedStyles = {
      bodyOverflow: document.body.style.overflow,
      bodyPosition: document.body.style.position,
      bodyTop: document.body.style.top,
      bodyLeft: document.body.style.left,
      bodyRight: document.body.style.right,
    };
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${lockedScrollY}px`;
    document.body.style.left = '0';
    document.body.style.right = '0';
  }
  scrollLockCount += 1;
}

function unlockBackgroundScroll() {
  scrollLockCount = Math.max(0, scrollLockCount - 1);
  if (scrollLockCount === 0 && savedStyles) {
    const s = savedStyles;
    savedStyles = null;
    document.body.style.overflow = s.bodyOverflow;
    document.body.style.position = s.bodyPosition;
    document.body.style.top = s.bodyTop;
    document.body.style.left = s.bodyLeft;
    document.body.style.right = s.bodyRight;
    window.scrollTo({ top: lockedScrollY, behavior: 'instant' });
  }
}

/** Scrolls the focused input into view inside the sheet panel so the mobile keyboard never covers it. */
function keepFocusedVisible(panel: HTMLElement | null) {
  if (!panel) return;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !panel.contains(active) || !active.matches(EDITABLE_SELECTOR)) return;
  const pad = 20;
  const pRect = panel.getBoundingClientRect();
  const aRect = active.getBoundingClientRect();
  if (aRect.bottom > pRect.bottom - pad) {
    panel.scrollTop += aRect.bottom - (pRect.bottom - pad);
  } else if (aRect.top < pRect.top + pad) {
    panel.scrollTop -= pRect.top + pad - aRect.top;
  }
}

function hasScrollableAncestor(target: EventTarget | null, stopAt: HTMLElement, upOrDown: boolean): boolean {
  let node: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (node) {
    const style = window.getComputedStyle(node);
    const canScrollY = (style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1;
    const canScrollX = (style.overflowX === 'auto' || style.overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 1;
    if (canScrollY || (canScrollX && !upOrDown)) return true;
    if (node === stopAt) break;
    node = node.parentElement;
  }
  return false;
}

/** Something between the touch and the sheet is scrolled down: the finger scrolls that back up first. */
function scrolledDown(target: EventTarget | null, panel: HTMLElement): boolean {
  for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
    if (node === panel) break;
  }
  return false;
}

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.tabIndex >= 0 && !el.closest('[inert]') && el.getClientRects().length > 0,
  );
}

export function openDialog() {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]');
  return dialogs[dialogs.length - 1];
}

interface SheetModalProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  maxWidthClass?: string;
  panelClassName?: string;
  /** 'sheet': slides up from bottom on phones, centered on desktop. 'dialog': centered pop-up on both phone and desktop. */
  variant?: 'sheet' | 'dialog';
  /** The dialog's name for screen readers, for example "Edit Card". */
  ariaLabel: string;
  /** It has no text field, so no keyboard comes: the page behind stays as it is. */
  noFields?: boolean;
  /** Runs when the dialog is off the screen, for a change on the page that the person should see. */
  onClosed?: () => void;
}

export function SheetModal({
  open,
  onClose,
  children,
  maxWidthClass = 'max-w-sm',
  panelClassName = '',
  variant = 'sheet',
  ariaLabel,
  noFields = false,
  onClosed,
}: SheetModalProps) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const [visible, setVisible] = useState(false);
  const closed = useRef(onClosed);
  closed.current = onClosed;
  const [vp, setVp] = useState<{ top: number; height: number } | null>(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return null;
    return { top: window.visualViewport.offsetTop, height: window.visualViewport.height };
  });
  const backdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // A dialog keeps the keyboard focus inside it: focus moves in when it opens,
  // Tab and Shift+Tab cycle inside it, and focus goes back when it closes.
  useEffect(() => {
    if (!open || !mounted) return;
    const panel = panelRef.current;
    if (!panel) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // The panel itself takes focus, not its first field: on a phone a focused field opens the keyboard.
    panel.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || openDialog() !== panel) return;
      const items = focusableIn(panel);
      const toast = document.querySelector<HTMLElement>('.toast-pill[data-state="open"] .toast-act');
      if (toast && toast.getClientRects().length) items.push(toast);
      const index = items.indexOf(document.activeElement as HTMLElement);
      if (!toast && index >= 0 && (e.shiftKey ? index > 0 : index < items.length - 1)) return;
      e.preventDefault();
      const next = e.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : index + 1;
      (items[next] ?? items[0] ?? panel).focus();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      // On touch devices, skip restoring focus to dropdowns and text inputs so native iOS
      // pickers and keyboards never re-open or wedge; regular buttons still get focus back.
      if (previous && previous.isConnected && (canAutoFocus() || !previous.matches(EDITABLE_SELECTOR))) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open, mounted]);

  useEffect(() => {
    if (!mounted) return;
    // First drawn closed, then opened: so the opening always plays.
    if (open) return afterPaint(() => setVisible(true));

    setVisible(false);
    const timer = window.setTimeout(() => {
      setMounted(false);
      // In a frame of its own: taking the dialog off the page already fills this one.
      afterPaint(() => closed.current?.());
    }, motionReduced() ? 0 : SHEET_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!mounted) return;
    // On wide screens fixing the body resets the sticky Settings navigation.
    // Lock only the scrolling root. Keep the fixed body on phones for iOS keyboards.
    lockRootScroll();
    const fixBody = variant === 'sheet' && !noFields && window.matchMedia('(max-width: 639px)').matches;
    if (fixBody) lockBackgroundScroll();
    return () => {
      unlockRootScroll();
      if (fixBody) unlockBackgroundScroll();
    };
  }, [mounted, variant, noFields]);

  // Phones: pull the sheet down to close it. It follows the finger; a short, slow pull lets it spring back.
  const latest = useRef({ open, onClose });
  latest.current = { open, onClose };
  useEffect(() => {
    if (!mounted || variant !== 'sheet') return;
    const panel = panelRef.current;
    if (!panel) return;
    let from: { x: number; y: number } | null = null;
    let pulling = false;
    let last = { y: 0, t: 0 };
    let speed = 0;
    let back = 0;
    const start = (e: TouchEvent) => {
      const t = e.touches[0];
      const field = e.target instanceof Element ? e.target.closest(EDITABLE_SELECTOR) : null;
      pulling = false;
      // In the field being edited, the finger moves the caret.
      const blocked = e.touches.length !== 1 || !latest.current.open || !window.matchMedia('(max-width: 639px)').matches || (field && field === document.activeElement);
      from = blocked ? null : { x: t.clientX, y: t.clientY };
      last = { y: t.clientY, t: e.timeStamp };
      speed = 0;
    };
    const move = (e: TouchEvent) => {
      if (!from) return;
      const t = e.touches[0];
      const dx = t.clientX - from.x;
      const dy = t.clientY - from.y;
      if (!pulling) {
        if (!dx && !dy) return;
        if (dy <= Math.abs(dx) || scrolledDown(e.target, panel)) {
          from = null;
          return;
        }
        pulling = true;
        window.clearTimeout(back);
        panel.style.transition = 'none';
      }
      e.preventDefault();
      if (e.timeStamp > last.t) speed = (t.clientY - last.y) / (e.timeStamp - last.t);
      last = { y: t.clientY, t: e.timeStamp };
      panel.style.top = `${Math.max(0, dy)}px`;
    };
    const end = (e: TouchEvent) => {
      if (!from || !pulling) return;
      const pulled = last.y - from.y;
      from = null;
      pulling = false;
      panel.style.transition = '';
      const quick = speed > 0.5 && e.timeStamp - last.t < 80;
      if (e.type === 'touchend' && (pulled > Math.min(140, panel.offsetHeight / 3) || (quick && pulled > 24))) {
        latest.current.onClose();
        // Closed: it goes on down from here (the effect below). Still open, for example while it saves: it comes back.
        back = window.setTimeout(() => latest.current.open && (panel.style.top = ''), 60);
      } else {
        panel.style.top = '';
      }
    };
    panel.addEventListener('touchstart', start, { passive: true });
    panel.addEventListener('touchmove', move, { passive: false });
    panel.addEventListener('touchend', end);
    panel.addEventListener('touchcancel', end);
    return () => {
      window.clearTimeout(back);
      panel.removeEventListener('touchstart', start);
      panel.removeEventListener('touchmove', move);
      panel.removeEventListener('touchend', end);
      panel.removeEventListener('touchcancel', end);
    };
  }, [mounted, variant]);

  useLayoutEffect(() => {
    if (!visible && panelRef.current) panelRef.current.style.top = '';
  }, [visible]);

  // Prevent touch scrolling on the backdrop (or a non-scrolling sheet) from dragging the page behind it on iOS.
  useEffect(() => {
    if (!mounted) return;
    const backdrop = backdropRef.current;
    const panel = panelRef.current;
    if (!backdrop || !panel) return;
    let from = { x: 0, y: 0 };
    const onTouchStart = (e: TouchEvent) => {
      from = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const onTouchMove = (e: TouchEvent) => {
      const t = e.touches[0];
      // Something that scrolls only sideways does not hold a finger that moves up or down.
      const upOrDown = Math.abs(t.clientY - from.y) > Math.abs(t.clientX - from.x);
      if (!panel.contains(e.target as Node) || !hasScrollableAncestor(e.target, panel, upOrDown)) {
        if (e.cancelable) e.preventDefault();
      }
    };
    backdrop.addEventListener('touchstart', onTouchStart, { passive: true });
    backdrop.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      backdrop.removeEventListener('touchstart', onTouchStart);
      backdrop.removeEventListener('touchmove', onTouchMove);
    };
  }, [mounted]);

  useEffect(() => {
    if (!mounted) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      setVp({ top: vv.offsetTop, height: vv.height });
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [mounted]);

  // Keep any focused text field inside the sheet visible above the mobile keyboard.
  useEffect(() => {
    if (!mounted || !vp) return;
    const raf = window.requestAnimationFrame(() => keepFocusedVisible(panelRef.current));
    return () => window.cancelAnimationFrame(raf);
  }, [mounted, vp]);

  useEffect(() => {
    if (!mounted) return;
    const panel = panelRef.current;
    if (!panel) return;
    let t1 = 0;
    let t2 = 0;
    const onFocusIn = () => {
      window.requestAnimationFrame(() => keepFocusedVisible(panel));
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      t1 = window.setTimeout(() => keepFocusedVisible(panel), 150);
      t2 = window.setTimeout(() => keepFocusedVisible(panel), 350);
    };
    panel.addEventListener('focusin', onFocusIn);
    return () => {
      panel.removeEventListener('focusin', onFocusIn);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [mounted]);

  if (!mounted) return null;

  const state = visible ? 'open' : 'closed';

  const isDialog = variant === 'dialog';

  return createPortal(
    <div
      ref={backdropRef}
      className={`sheet-backdrop fixed inset-x-0 top-0 bottom-0 z-50 flex ${isDialog ? 'items-center justify-center p-4' : 'items-end sm:items-center justify-center p-0 sm:p-4'}`}
      data-state={state}
      style={
        vp
          ? ({ top: `${vp.top}px`, height: `${vp.height}px`, bottom: 'auto', '--sheet-vp-h': `${vp.height}px` } as React.CSSProperties)
          : undefined
      }
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        className={`${isDialog ? 'dialog-panel rounded-2xl p-5' : 'sheet-panel rounded-t-3xl sm:rounded-2xl px-5 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:p-5'} outline-none w-full ${maxWidthClass} max-h-[90%] overflow-y-auto ${panelClassName}`}
        data-state={state}
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {!isDialog && <div className="w-9 h-1 rounded-full mx-auto mb-3 sm:hidden" style={{ background: 'var(--line-strong)' }} />}
        {children}
      </div>
    </div>,
    document.body,
  );
}
