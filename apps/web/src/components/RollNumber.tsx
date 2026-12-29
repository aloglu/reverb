import { useLayoutEffect, useRef } from 'react';
import { motionReduced } from '../lib/presence';
import { EASE } from '../lib/motion';

const ROLL_MS = 460;
const SPRING = EASE.spring;

/**
 * A number that rolls when it changes: up when it grows, down when it
 * shrinks. Only this number moves. It has room for `digits` digits, so up to
 * that nothing beside it moves; one more digit widens the room smoothly.
 * `align`: the side the digits keep to inside the room.
 */
export function RollNumber({ value, align = 'start', digits = 2 }: { value: number; align?: 'start' | 'end'; digits?: number }) {
  const box = useRef<HTMLSpanElement>(null);
  const last = useRef(value);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const was = last.current;
    last.current = value;
    // The spans are made here, not by React, because the old number stays while it rolls out.
    if (el.childElementCount === 0) {
      const first = document.createElement('span');
      first.className = 'roll-digit';
      first.textContent = String(value);
      el.append(first);
      return;
    }
    if (was === value) return;
    const olds = [...el.children] as HTMLElement[];
    const next = document.createElement('span');
    next.className = 'roll-digit';
    next.textContent = String(value);
    el.append(next);
    if (motionReduced()) {
      for (const o of olds) o.remove();
      return;
    }
    const dir = value > was ? 1 : -1;
    for (const o of olds) {
      o.getAnimations().forEach((a) => a.cancel());
      o.classList.add('roll-digit-out');
      o.setAttribute('aria-hidden', 'true');
      o.animate([{ transform: 'translateY(0)' }, { transform: `translateY(${-100 * dir}%)` }], { duration: ROLL_MS, easing: SPRING, fill: 'forwards' })
        .finished.then(() => o.remove(), () => o.remove());
    }
    next.animate([{ transform: `translateY(${100 * dir}%)` }, { transform: 'translateY(0)' }], { duration: ROLL_MS, easing: SPRING });
  }, [value]);

  return (
    <span
      ref={box}
      className="roll-number"
      data-align={align}
      style={{ width: `${Math.max(digits, String(value).length)}ch` }}
    />
  );
}
