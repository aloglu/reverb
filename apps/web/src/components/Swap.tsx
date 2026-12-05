import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { motionReduced } from '../lib/presence';

interface Layer {
  id: string;
  node: ReactNode;
}

const EASE_IN = 'cubic-bezier(0.22, 1, 0.36, 1)';
const EASE_OUT = 'cubic-bezier(0.55, 0, 0.75, 0.2)';

/**
 * Swaps one content for another without a gap: the old content leaves while
 * the new one enters, in the same place, at the same time. The box animates
 * its height from the old content's to the new content's, so nothing below
 * it jumps. Each animation starts from where the content is now, so a quick
 * change back is smooth too.
 *
 * `id` names the content: a new id starts a swap. On first render nothing moves.
 */
export function Swap({
  id,
  children,
  className = '',
  ms = 220,
  align = 'start',
  as: Tag = 'div',
  layerClassName = '',
}: {
  id: string;
  children: ReactNode;
  className?: string;
  ms?: number;
  /** Where the leaving content stays: `end` for content on the right of a row. */
  align?: 'start' | 'end';
  /** `span` inside a button, where a div is not allowed. */
  as?: 'div' | 'span';
  /** Classes for each content layer, for example to keep a flex layout. */
  layerClassName?: string;
}) {
  const [out, setOut] = useState<Layer[]>([]);
  const [current, setCurrent] = useState(id);
  const lastNode = useRef<ReactNode>(children);
  const box = useRef<HTMLElement>(null);
  const layerEls = useRef(new Map<string, HTMLElement>());
  const roles = useRef(new Map<string, 'in' | 'out'>());
  const lastHeight = useRef<number | null>(null);

  // A new id: the content shown so far starts to leave (derived state, set during render).
  if (current !== id) {
    const leaving = { id: current, node: lastNode.current };
    setOut((list) => [...list.filter((l) => l.id !== id && l.id !== leaving.id), leaving]);
    setCurrent(id);
  } else {
    lastNode.current = children;
  }

  const layers: (Layer & { role: 'in' | 'out' })[] = [
    ...out.filter((l) => l.id !== current).map((l) => ({ ...l, role: 'out' as const })),
    { id: current, node: current === id ? children : lastNode.current, role: 'in' as const },
  ];

  // Start the motion for each layer whose role changed, from where it is now.
  useLayoutEffect(() => {
    const reduced = motionReduced();
    for (const layer of layers) {
      const el = layerEls.current.get(layer.id);
      if (!el) continue;
      const before = roles.current.get(layer.id);
      if (before === layer.role) continue;
      roles.current.set(layer.id, layer.role);
      if (before === undefined && layer.role === 'in' && roles.current.size === 1) continue; // first render
      const cs = getComputedStyle(el);
      const from = { opacity: cs.opacity, transform: cs.transform === 'none' ? 'translateY(0px)' : cs.transform };
      el.getAnimations().forEach((a) => a.cancel());
      if (reduced) continue;
      if (layer.role === 'in') {
        const start = before === undefined ? { opacity: '0', transform: 'translateY(6px)' } : from;
        el.animate([start, { opacity: '1', transform: 'translateY(0px)' }], { duration: ms, easing: EASE_IN });
      } else {
        el.animate([from, { opacity: '0', transform: 'translateY(-4px)' }], { duration: ms * 0.8, easing: EASE_OUT, fill: 'forwards' });
      }
    }
    for (const key of [...roles.current.keys()]) if (!layers.some((l) => l.id === key)) roles.current.delete(key);

    // The box grows or shrinks to the new content's height.
    const el = box.current;
    if (!el) return;
    const h = el.offsetHeight;
    const was = lastHeight.current;
    lastHeight.current = h;
    if (was !== null && Math.abs(was - h) > 0.5 && !reduced) {
      el.getAnimations().forEach((a) => a.cancel());
      el.style.overflow = 'clip';
      el.style.setProperty('overflow-clip-margin', '6px');
      const anim = el.animate([{ height: `${was}px` }, { height: `${h}px` }], { duration: ms + 60, easing: EASE_IN });
      const done = () => {
        if (el.getAnimations().length > 0) return;
        el.style.overflow = '';
        el.style.removeProperty('overflow-clip-margin');
      };
      anim.finished.then(done, done);
    }
  });

  // Keep the last height current when the content changes size by itself.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (el.getAnimations().length === 0) lastHeight.current = el.offsetHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Leaving layers go when their exit ends.
  useEffect(() => {
    if (out.length === 0) return;
    const timer = window.setTimeout(() => setOut([]), motionReduced() ? 0 : ms);
    return () => window.clearTimeout(timer);
  }, [out, ms]);

  return (
    <Tag ref={box as React.RefObject<HTMLDivElement & HTMLSpanElement>} className={`swap-box ${className}`} data-align={align}>
      {layers.map((layer) => (
        <Tag
          key={layer.id}
          ref={(el) => {
            if (el) layerEls.current.set(layer.id, el);
            else layerEls.current.delete(layer.id);
          }}
          className={`swap-layer ${layerClassName} ${layer.role === 'out' ? 'swap-layer-out' : ''}`}
          inert={layer.role === 'out' || undefined}
          aria-hidden={layer.role === 'out' || undefined}
        >
          {layer.node}
        </Tag>
      ))}
    </Tag>
  );
}
