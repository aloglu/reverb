import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { EASE } from '../lib/motion';
import { useHeld, motionReduced } from '../lib/presence';
import { LABEL } from './Swap';

/**
 * The chosen words in a dropdown's key: the old words rise out, then the new words rise in,
 * while the key's width follows. Both halves are handed to the browser in one go, at the pick.
 * So a busy moment (the list goes, the theme changes, a save returns) cannot leave the key
 * empty or cut the entry short, as it could if a script had to start the second half.
 */
export function KeyWords({ id, children }: { id: string; children: ReactNode }) {
  const [shown, setShown] = useState(id);
  const [old, setOld] = useState<{ id: string; node: ReactNode } | null>(null);
  const before = useHeld(children, id === shown);
  if (id !== shown) {
    setOld(motionReduced() ? null : { id: shown, node: before });
    setShown(id);
  }
  const box = useRef<HTMLSpanElement>(null);
  const oldLayer = useRef<HTMLSpanElement>(null);
  const layer = useRef<HTMLSpanElement>(null);
  const width = useRef(0);

  useLayoutEffect(() => {
    const b = box.current;
    const el = layer.current;
    if (!b || !el) return;
    const was = width.current;
    b.getAnimations().forEach((a) => a.cancel());
    const now = b.offsetWidth;
    width.current = now;
    const out = oldLayer.current;
    if (!old || !out) return;
    const { exit, enter } = LABEL;
    // Picked again during the motion: the words leave from where they are.
    const from = getComputedStyle(out);
    const start = { opacity: from.opacity, transform: from.transform };
    for (const l of [out, el]) l.getAnimations().forEach((a) => a.cancel());
    out.animate([start, exit.frame!], { duration: exit.ms, easing: exit.easing, fill: 'forwards' });
    const timing = { delay: exit.ms, duration: enter.ms, fill: 'backwards' as const };
    if (Math.abs(was - now) > 0.5) b.animate([{ width: `${was}px` }, { width: `${now}px` }], { ...timing, easing: EASE.even });
    const entry = el.animate([enter.frame!, { opacity: '1', transform: 'none' }], { ...timing, easing: enter.easing });
    entry.finished.then(() => setOld((o) => (o === old ? null : o)), () => undefined);
  }, [shown, old]);

  return (
    <span ref={box} className="dd-val-box">
      {old && (
        <span key={old.id} ref={oldLayer} className="dd-val dd-val-old" aria-hidden="true">
          {old.node}
        </span>
      )}
      <span key={shown} ref={layer} className="dd-val">
        {children}
      </span>
    </span>
  );
}
