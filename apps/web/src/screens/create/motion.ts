import { EASE, play } from '../../lib/motion';
import { motionReduced } from '../../lib/presence';

/** A hidden word: the pill grows out of the plain text. */
export function pillIn(span: HTMLElement) {
  if (motionReduced()) return;
  const cs = getComputedStyle(span);
  const parentInk = span.parentElement ? getComputedStyle(span.parentElement).color : cs.color;
  span.animate(
    [
      { backgroundColor: 'transparent', textDecorationColor: 'transparent', color: parentInk, paddingLeft: '0px', paddingRight: '0px' },
      { backgroundColor: cs.backgroundColor, textDecorationColor: cs.textDecorationColor, color: cs.color, paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight },
    ],
    { duration: 240, easing: EASE.spring },
  );
}

/** A hidden word shows again: the pill melts back into the plain text, then becomes plain text. */
export async function pillOut(span: HTMLElement) {
  const parent = span.parentElement;
  if (!parent) return;
  await play(
    span,
    [{}, { backgroundColor: 'transparent', textDecorationColor: 'transparent', color: getComputedStyle(parent).color, paddingLeft: '0px', paddingRight: '0px' }],
    { duration: 220, easing: EASE.spring, fill: 'forwards' },
  );
  span.replaceWith(document.createTextNode(span.textContent ?? ''));
  parent.normalize();
}

/**
 * A card goes into the stack key: a copy of `from` flies to the key's centre,
 * shrinks and fades at the end. The copy floats above the page, so nothing
 * in the page moves. Resolves when it lands.
 */
export async function flyCopyInto(from: HTMLElement, target: HTMLElement, hide: HTMLElement = from): Promise<void> {
  if (motionReduced()) return;
  const r = from.getBoundingClientRect();
  const t = target.getBoundingClientRect();
  const copy = from.cloneNode(true) as HTMLElement;
  copy.removeAttribute('id');
  copy.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
  copy.querySelectorAll('[contenteditable]').forEach((n) => n.removeAttribute('contenteditable'));
  copy.setAttribute('aria-hidden', 'true');
  Object.assign(copy.style, {
    position: 'fixed',
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
    margin: '0',
    zIndex: '60',
    pointerEvents: 'none',
    transform: 'none',
  });
  document.body.append(copy);
  hide.style.visibility = 'hidden';
  const dx = t.left + t.width / 2 - (r.left + r.width / 2);
  const dy = t.top + t.height / 2 - (r.top + r.height / 2);
  try {
    await play(
      copy,
      [
        { transform: 'none', opacity: 1 },
        { opacity: 1, offset: 0.8 },
        { transform: `translate(${dx}px, ${dy}px) scale(0.08) rotate(-4deg)`, opacity: 0 },
      ],
      { duration: 460, easing: EASE.throw, fill: 'forwards' },
    );
  } finally {
    copy.remove();
  }
}

/**
 * Draft rows go into the stack key, one after the other. The rows move
 * themselves (with a transform, so the list does not change size). Rows that
 * are not on screen fade where they are.
 */
export async function flyRowsInto(rows: HTMLElement[], hidden: HTMLElement[], target: HTMLElement): Promise<void> {
  if (motionReduced()) return;
  const t = target.getBoundingClientRect();
  const fades = hidden.map((el) => play(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 200, fill: 'forwards' }));
  const flights = rows.map((el, i) => {
    const r = el.getBoundingClientRect();
    el.style.position = 'relative';
    el.style.zIndex = '6';
    return play(
      el,
      [
        { transform: 'none', opacity: 1 },
        { opacity: 1, offset: 0.75 },
        { transform: `translate(${t.left + t.width / 2 - (r.left + r.width / 2)}px, ${t.top - r.top}px) scale(0.1)`, opacity: 0 },
      ],
      { duration: 420, delay: 50 * i, easing: EASE.throw, fill: 'forwards' },
    );
  });
  await Promise.all([...fades, ...flights]);
}

/** New content is dealt in: each element rises in, one a little after the other. */
export function dealIn(els: HTMLElement[], stagger = 45, maxSteps = 8) {
  if (motionReduced()) return;
  els.forEach((el, i) =>
    el.animate([{ opacity: 0, transform: 'translateY(12px) scale(0.98)' }, { opacity: 1, transform: 'none' }], {
      duration: 320,
      delay: stagger * Math.min(i, maxSteps),
      easing: EASE.spring,
      fill: 'backwards',
    }),
  );
}

/** Content leaves before new content comes: the rows on screen rise out; the others hide at once (nobody sees them). */
export async function dealOut(els: HTMLElement[]): Promise<void> {
  const vh = window.innerHeight;
  const shown = els.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < vh;
  });
  els.filter((el) => !shown.includes(el)).forEach((el) => (el.style.opacity = '0'));
  await Promise.all(
    shown.map((el) =>
      play(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-10px) scale(0.98)' }], { duration: 180, easing: 'ease-in', fill: 'forwards' }),
    ),
  );
}
