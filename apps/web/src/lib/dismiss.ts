/**
 * A tap outside an open menu or dropdown only closes it. What is under the finger
 * does not act: a second tap does that.
 */

const REST = ['mousedown', 'mouseup', 'pointerup', 'touchstart', 'touchend', 'click', 'contextmenu'] as const;

let quiet = 0;
/** The browser marks what is under the finger as :active all the same: while this is set, nothing looks pressed. */
function lookPressed(on: boolean) {
  window.clearTimeout(quiet);
  document.documentElement.toggleAttribute('data-dismissing', !on);
}

/** Keeps the rest of the tap that starts with this pointerdown from the page. */
function swallowTap(down: Event) {
  down.stopPropagation();
  lookPressed(false);
  let timer = 0;
  const end = () => {
    window.clearTimeout(timer);
    // iPhones let go of :active a moment after the click.
    window.clearTimeout(quiet);
    quiet = window.setTimeout(() => lookPressed(true), 300);
    for (const type of REST) window.removeEventListener(type, eat, true);
    window.removeEventListener('pointerdown', next, true);
    window.removeEventListener('pointercancel', end, true);
  };
  function eat(e: Event) {
    e.stopPropagation();
    // The mousedown would move the focus or open a native control; the click would press what is there.
    if (e.type === 'mousedown' || e.type === 'click' || e.type === 'contextmenu') e.preventDefault();
    if (e.type === 'click') end();
    // A long press has no click.
    if (e.type === 'pointerup') timer = window.setTimeout(end, 500);
  }
  const next = (e: Event) => {
    if (e === down) return;
    end();
    lookPressed(true);
  };
  for (const type of REST) window.addEventListener(type, eat, { capture: true, passive: false });
  window.addEventListener('pointerdown', next, true);
  // The finger scrolls the page: no click comes.
  window.addEventListener('pointercancel', end, true);
}

/** While a menu is open: a tap outside it calls `close` and does nothing else. Returns the clean-up. */
export function dismissOutside(inside: (target: Node | null) => boolean, close: () => void): () => void {
  const onDown = (e: PointerEvent) => {
    if (inside(e.target as Node | null)) return;
    swallowTap(e);
    // Enter can still reach a focused item before the browser applies inert.
    const active = document.activeElement;
    if (active instanceof HTMLElement && inside(active) && active.closest('[role="menu"], [role="listbox"]')) active.blur();
    close();
  };
  window.addEventListener('pointerdown', onDown, true);
  return () => window.removeEventListener('pointerdown', onDown, true);
}

/** The same for the browser's own dropdown list (Chromium), which closes by itself. */
export function guardNativeSelects(): void {
  window.addEventListener(
    'pointerdown',
    (e) => {
      const open = document.querySelector('select.dd:open');
      if (open && !open.contains(e.target as Node | null)) swallowTap(e);
    },
    true,
  );
}
