import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/**
 * Keys side by side, one of them chosen (.seg-rail). The light thumb slides
 * to the chosen key; on first show it is already in place. With `value` null,
 * no key is chosen and the thumb is not there. With `follow`, a box of pages
 * that scrolls sideways (lib/sidePages.ts), one for each key, the thumb is as
 * far between two keys as the box is between two pages.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
  follow,
}: {
  options: SegmentedOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  follow?: RefObject<HTMLElement | null>;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const placed = useRef(false);

  // Not a layout effect: the box comes after this control, so its ref is not set yet then.
  useEffect(() => {
    const pages = follow?.current;
    const r = rail.current;
    const t = thumb.current;
    if (!pages || !r || !t) return;
    const keys = Array.from(r.querySelectorAll<HTMLButtonElement>('.seg-tab'));
    t.style.transition = 'none';
    const place = () => {
      const at = Math.max(0, Math.min(keys.length - 1, pages.scrollLeft / (pages.clientWidth || 1)));
      const a = keys[Math.floor(at)];
      const b = keys[Math.ceil(at)];
      const part = at % 1;
      t.style.width = `${a.offsetWidth + (b.offsetWidth - a.offsetWidth) * part}px`;
      t.style.transform = `translateX(${a.offsetLeft + (b.offsetLeft - a.offsetLeft) * part - 3}px)`;
    };
    place();
    pages.addEventListener('scroll', place, { passive: true });
    const ro = new ResizeObserver(place);
    ro.observe(r);
    return () => {
      pages.removeEventListener('scroll', place);
      ro.disconnect();
    };
  }, [follow, options]);

  useLayoutEffect(() => {
    if (follow) return;
    const place = () => {
      const r = rail.current;
      const t = thumb.current;
      const active = r?.querySelector<HTMLButtonElement>('.seg-tab.active');
      if (!r || !t) return;
      if (!active) {
        t.style.opacity = '0';
        placed.current = false;
        return;
      }
      if (!placed.current) t.style.transition = 'none';
      t.style.width = `${active.offsetWidth}px`;
      t.style.transform = `translateX(${active.offsetLeft - 3}px)`;
      if (!placed.current) {
        void t.offsetWidth;
        t.style.transition = '';
        placed.current = true;
      }
      t.style.opacity = '';
    };
    place();
    const ro = new ResizeObserver(place);
    if (rail.current) ro.observe(rail.current);
    return () => ro.disconnect();
  }, [value, options, follow]);

  return (
    <div className={`seg-rail ${className}`} ref={rail} role="radiogroup" aria-label={ariaLabel}>
      <div className="seg-thumb" ref={thumb} />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === (value ?? options[0].value) ? 0 : -1}
          onKeyDown={(e) => {
            const step = ['ArrowLeft', 'ArrowUp'].includes(e.key)
              ? -1
              : ['ArrowRight', 'ArrowDown'].includes(e.key)
                ? 1
                : 0;
            if (!step) return;
            e.preventDefault();
            const index = (options.indexOf(o) + step + options.length) % options.length;
            rail.current?.querySelectorAll<HTMLButtonElement>('.seg-tab')[index]?.focus();
            onChange(options[index].value);
          }}
          className={`seg-tab ${o.value === value ? 'active' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
