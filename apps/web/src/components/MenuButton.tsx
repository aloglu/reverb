import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { usePresence } from '../lib/presence';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  /** Shown in the "again" colour, for actions that remove data. */
  danger?: boolean;
  disabled?: boolean;
}

interface MenuButtonProps {
  /** The name of the button for screen readers, for example "More stack actions". */
  label: string;
  items: MenuItem[];
  children: ReactNode;
  className?: string;
  /** The side of the button the menu lines up with. `start`: for a button with room on its right. */
  align?: 'start' | 'end';
}

/**
 * A button that opens a short list of actions. Keyboard: Enter or Space or
 * ArrowDown opens it, arrows move, Escape closes and returns focus. A click
 * outside closes it.
 */
export function MenuButton({ label, items, children, className = '', align = 'end' }: MenuButtonProps) {
  const [open, setOpen] = useState(false);
  // The menu folds back up the way it opened before it leaves the page.
  const { mounted, leaving } = usePresence(open, 200);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuId = useId();

  const focusItem = (i: number) => {
    const enabled = items.map((it, k) => (it.disabled ? -1 : k)).filter((k) => k >= 0);
    if (enabled.length === 0) return;
    const at = ((i % enabled.length) + enabled.length) % enabled.length;
    itemRefs.current[enabled[at]]?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => focusItem(0));
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onDown);
    };
    // focusItem reads the current items; opening is the only trigger.
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  function onMenuKey(e: React.KeyboardEvent) {
    const enabled = items.map((it, k) => (it.disabled ? -1 : k)).filter((k) => k >= 0);
    const current = enabled.indexOf(itemRefs.current.findIndex((el) => el === document.activeElement));
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusItem(current + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusItem(current - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusItem(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusItem(-1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      close(false);
    }
  }

  return (
    <div ref={rootRef} className="menu-root">
      <button
        ref={buttonRef}
        type="button"
        className={`t-btn ${className}`}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={mounted ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children}
      </button>
      {mounted && (
        <div id={menuId} role="menu" aria-label={label} className={`menu-pop ${align === 'start' ? 'menu-start' : ''} ${leaving ? 'menu-out' : ''}`} onKeyDown={onMenuKey}>
          {items.map((item, i) => (
            <button
              key={item.label}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={item.disabled}
              className={`menu-item ${item.danger ? 'danger' : ''}`}
              onClick={() => {
                close(true);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
