import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useHeld, usePresence } from '../lib/presence';

export interface AnchoredMenuItem {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onSelect: () => void;
}

/**
 * A short menu under an element that is not a menu key (a picture, or a key
 * that only sometimes opens a menu). It looks and moves like every other menu
 * (.menu-pop): it grows out under its anchor and folds back before it leaves.
 * It floats above the page, so a box that clips its content cannot cut it.
 *
 * `anchor`: the element to open under; null closes the menu.
 * Keys: arrows move, Escape closes and gives the focus back to the anchor.
 * A tap outside closes it.
 */
export function AnchoredMenu({
  anchor,
  items,
  onClose,
  label,
  focusFirst = false,
  place = 'below',
}: {
  anchor: HTMLElement | null;
  items: AnchoredMenuItem[];
  onClose: () => void;
  label: string;
  /** Opened with the keyboard: the first item takes the focus. Opened with a tap, the caret stays where it is. */
  focusFirst?: boolean;
  /** Below the anchor (default), or above it: for a key at the bottom of the screen. */
  place?: 'below' | 'above';
}) {
  const open = anchor !== null;
  const { mounted, leaving } = usePresence(open, 200);
  const shownAnchor = useHeld(anchor, open);
  const shownItems = useHeld(items, open);
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; origin: string } | null>(null);

  // Place the menu under its anchor, inside the screen.
  useLayoutEffect(() => {
    if (!open || !anchor || !menu.current) return;
    const a = anchor.getBoundingClientRect();
    const w = menu.current.offsetWidth;
    let left = a.left;
    const v = place === 'above' ? 'bottom' : 'top';
    let origin = `${v} left`;
    if (left + w > window.innerWidth - 12) {
      left = Math.max(12, a.right - w);
      origin = `${v} right`;
    }
    const top = place === 'above' ? a.top - menu.current.offsetHeight - 6 : a.bottom + 6;
    setPos({ top: top + window.scrollY, left: left + window.scrollX, origin });
  }, [open, anchor, mounted, place]);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      if (focusFirst) menu.current?.querySelector<HTMLButtonElement>('.menu-item')?.focus({ preventScroll: true });
    });
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menu.current?.contains(t) || anchor?.contains(t)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [open, anchor, onClose, focusFirst]);

  if (!mounted || !shownAnchor) return null;

  const onKey = (e: React.KeyboardEvent) => {
    const list = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('.menu-item') ?? []);
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      list[(at + 1) % list.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      list[(at - 1 + list.length) % list.length]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      shownAnchor.focus({ preventScroll: true });
    } else if (e.key === 'Tab') {
      onClose();
    }
  };

  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label={label}
      className={`menu-pop anchored-menu ${leaving ? 'menu-out' : ''}`}
      style={{ top: pos?.top ?? -9999, left: pos?.left ?? 0, right: 'auto', transformOrigin: pos?.origin, visibility: pos ? undefined : 'hidden' }}
      onKeyDown={onKey}
      // A tap on the menu must not take the caret out of the field being edited.
      onMouseDown={(e) => e.preventDefault()}
    >
      {shownItems.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={`menu-item ${it.danger ? 'danger' : ''}`}
          onClick={() => {
            onClose();
            it.onSelect();
          }}
        >
          {it.icon}
          <span>{it.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
