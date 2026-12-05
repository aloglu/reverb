import { useEffect, useId, useRef, useState } from 'react';
import { usePresence } from '../lib/presence';

interface AddMenuProps {
  /** The bottom bar opens the stack upward; the top bar opens it downward. */
  placement: 'up' | 'down';
  /** The key is pressed down while its screen is open (Create). */
  current?: boolean;
  className?: string;
  /** Extra classes for the key itself, for example the bottom bar's wide key. */
  keyClassName?: string;
  onAddCards: () => void;
  onNewStack: () => void;
}

const ITEMS = [
  { key: 'cards', label: 'Cards' },
  { key: 'stack', label: 'Stack' },
] as const;

/** How long the stack takes to fold back into the key (see .add-stack-out). */
const EXIT_MS = 240;

/**
 * The Add key holds a small stack of two cards: Cards and Stack. Opening it
 * deals them out of the key; closing folds them back in, in reverse order.
 * Keyboard: Enter, Space or ArrowDown opens it, arrows move, Escape closes.
 */
export function AddMenu({ placement, current = false, className = '', keyClassName = 'nav-key', onAddCards, onNewStack }: AddMenuProps) {
  const [open, setOpen] = useState(false);
  const { mounted, leaving } = usePresence(open, EXIT_MS);
  const rootRef = useRef<HTMLDivElement>(null);
  const keyRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => itemRefs.current[0]?.focus({ preventScroll: true }));
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    // Escape closes the menu wherever the focus is (after a tap it can stay on the key).
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      keyRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onEsc, true);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onEsc, true);
    };
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) keyRef.current?.focus({ preventScroll: true });
  }

  function pick(key: (typeof ITEMS)[number]['key']) {
    close(false);
    if (key === 'cards') onAddCards();
    else onNewStack();
  }

  function onMenuKey(e: React.KeyboardEvent) {
    const at = itemRefs.current.findIndex((el) => el === document.activeElement);
    const move = (i: number) => itemRefs.current[(i + ITEMS.length) % ITEMS.length]?.focus();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      // The list reads top to bottom on screen, in both placements.
      const down = e.key === 'ArrowDown' ? 1 : -1;
      move(at + (placement === 'up' ? -down : down));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      move(e.key === 'Home' ? 0 : ITEMS.length - 1);
    } else if (e.key === 'Tab') {
      close(false);
    }
  }

  return (
    <div ref={rootRef} className={`add-root ${className}`}>
      <button
        ref={keyRef}
        type="button"
        className={`t-btn primary add-key ${keyClassName} ${open || current ? 'is-current' : ''}`}
        aria-label="Add"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={mounted ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <svg className="add-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span>Add</span>
      </button>
      {mounted && (
        <div
          id={menuId}
          role="menu"
          aria-label="Add"
          className={`add-stack ${leaving ? 'add-stack-out' : ''}`}
          data-placement={placement}
          onKeyDown={onMenuKey}
        >
          {ITEMS.map((item, i) => (
            <button
              key={item.key}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="add-card"
              data-item={item.key}
              style={{ '--i': i } as React.CSSProperties}
              onClick={() => pick(item.key)}
            >
              <span className="add-card-glyph" aria-hidden="true">
                {item.key === 'cards' ? (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
                    <rect x="5" y="4" width="14" height="16" rx="2.5" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
                    <rect x="4" y="8" width="16" height="12" rx="2.5" />
                    <path d="M6.5 5h11" />
                  </svg>
                )}
              </span>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
