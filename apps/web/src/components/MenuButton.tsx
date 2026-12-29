import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { dismissOutside } from '../lib/dismiss';
import { usePresence } from '../lib/presence';
const DEAL_EXIT_MS=320;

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
  /** Moves like the Add menu: the items come out of the key one after another, and its icon turns. */
  deal?: boolean;
}

/**
 * A button that opens a short list of actions. Keyboard: Enter or Space or
 * ArrowDown opens it, arrows move, Escape closes and returns focus. A click
 * outside only closes it.
 */
export function MenuButton({ label, items, children, className = '', align = 'end', deal = false }: MenuButtonProps) {
  const [open, setOpen] = useState(false);
  // The menu folds back up the way it opened before it leaves the page.
  const { mounted, leaving } = usePresence(open, deal ? DEAL_EXIT_MS : 200);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  // Keep the menu inside the screen, and inside a box that cuts off what leaves it (a Settings card).
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const root = rootRef.current;
    if (!mounted || !menu || !root) return;
    let left = 8;
    let right = document.documentElement.clientWidth - 8;
    for (let el = root.parentElement; el; el = el.parentElement) {
      if (el === document.body || getComputedStyle(el).overflowX === 'visible') continue;
      const box = el.getBoundingClientRect();
      left = Math.max(left, box.left + 8);
      right = Math.min(right, box.right - 8);
    }
    menu.style.maxWidth = `${right - left}px`;
    // offsetLeft leaves out the opening motion.
    const at = root.getBoundingClientRect().left + menu.offsetLeft;
    const shift = Math.max(left - at, Math.min(0, right - at - menu.offsetWidth));
    menu.style.translate = shift ? `${shift}px 0` : '';
  }, [mounted, items]);

  const focusItem = (i: number) => {
    const enabled = items.map((it, k) => (it.disabled ? -1 : k)).filter((k) => k >= 0);
    if (enabled.length === 0) return;
    const at = ((i % enabled.length) + enabled.length) % enabled.length;
    itemRefs.current[enabled[at]]?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => focusItem(0));
    const release = dismissOutside((t) => !!rootRef.current?.contains(t), () => setOpen(false));
    return () => {
      window.cancelAnimationFrame(raf);
      release();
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
        className={`t-btn ${className} ${deal ? 'deal-key' : ''} ${deal && open ? 'active' : ''}`}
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
        <div ref={menuRef} id={menuId} role="menu" inert={leaving} aria-label={label} className={deal ? `add-stack ${align === 'start' ? 'add-start' : ''} ${leaving ? 'add-stack-out' : ''}` : `menu-pop ${align === 'start' ? 'menu-start' : ''} ${leaving ? 'menu-out' : ''}`} data-placement={deal ? 'down' : undefined} onKeyDown={onMenuKey}>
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
              className={`menu-item ${deal ? 'add-item' : ''} ${item.danger ? 'danger' : ''}`}
              style={deal ? ({ '--i': i } as React.CSSProperties) : undefined}
              onClick={() => {
                close(true);
                item.onSelect();
              }}
            >
              <span className="truncate">{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
