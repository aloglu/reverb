import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { canAutoFocus, motionReduced } from '../lib/presence';

const SHEET_EXIT_MS = 260;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const EDITABLE_SELECTOR =
  'textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"], input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="file"]):not([type="color"])';

/** Ref-counted body scroll lock that works reliably on iOS Safari (even with the on-screen keyboard open). */
let scrollLockCount = 0;
let lockedScrollY = 0;
let savedStyles: {
  htmlOverflow: string;
  bodyOverflow: string;
  bodyPosition: string;
  bodyTop: string;
  bodyLeft: string;
  bodyRight: string;
} | null = null;

let dialogLockCount = 0;
let savedDialogOverflow: { htmlOverflow: string; bodyOverflow: string } | null = null;

/** Lighter scroll lock for centered non-keyboard dialogs: avoids shifting body to position:fixed on iOS. */
function lockDialogScroll() {
  if (dialogLockCount === 0 && scrollLockCount === 0) {
    savedDialogOverflow = {
      htmlOverflow: document.documentElement.style.overflow,
      bodyOverflow: document.body.style.overflow,
    };
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
  }
  dialogLockCount += 1;
}

function unlockDialogScroll() {
  dialogLockCount = Math.max(0, dialogLockCount - 1);
  if (dialogLockCount === 0 && scrollLockCount === 0 && savedDialogOverflow) {
    const s = savedDialogOverflow;
    savedDialogOverflow = null;
    document.documentElement.style.overflow = s.htmlOverflow;
    document.body.style.overflow = s.bodyOverflow;
  }
}

function lockBackgroundScroll() {
  if (scrollLockCount === 0) {
    lockedScrollY = window.scrollY;
    savedStyles = {
      htmlOverflow: document.documentElement.style.overflow,
      bodyOverflow: document.body.style.overflow,
      bodyPosition: document.body.style.position,
      bodyTop: document.body.style.top,
      bodyLeft: document.body.style.left,
      bodyRight: document.body.style.right,
    };
    document.documentElement.style.overflow = 'hidden';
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
    document.documentElement.style.overflow = s.htmlOverflow;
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

function hasScrollableAncestor(target: EventTarget | null, stopAt: HTMLElement): boolean {
  let node: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (node) {
    const style = window.getComputedStyle(node);
    const canScrollY = (style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1;
    const canScrollX = (style.overflowX === 'auto' || style.overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 1;
    if (canScrollY || canScrollX) return true;
    if (node === stopAt) break;
    node = node.parentElement;
  }
  return false;
}

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest('[inert]') && el.getClientRects().length > 0,
  );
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
}

export function SheetModal({
  open,
  onClose,
  children,
  maxWidthClass = 'max-w-sm',
  panelClassName = '',
  variant = 'sheet',
  ariaLabel,
}: SheetModalProps) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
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
      if (e.key !== 'Tab') return;
      const items = focusableIn(panel);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const head = items[0];
      const tail = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === head || active === panel || !panel.contains(active))) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && (active === tail || !panel.contains(active))) {
        e.preventDefault();
        head.focus();
      }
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
    if (open) {
      setMounted(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, motionReduced() ? 0 : SHEET_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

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
    if (variant === 'dialog') {
      lockDialogScroll();
      return () => unlockDialogScroll();
    }
    lockBackgroundScroll();
    return () => unlockBackgroundScroll();
  }, [mounted, variant]);

  // Prevent touch scrolling on the backdrop (or a non-scrolling sheet) from dragging the page behind it on iOS.
  useEffect(() => {
    if (!mounted) return;
    const backdrop = backdropRef.current;
    const panel = panelRef.current;
    if (!backdrop || !panel) return;
    const onTouchMove = (e: TouchEvent) => {
      if (!panel.contains(e.target as Node) || !hasScrollableAncestor(e.target, panel)) {
        e.preventDefault();
      }
    };
    backdrop.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => backdrop.removeEventListener('touchmove', onTouchMove);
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
