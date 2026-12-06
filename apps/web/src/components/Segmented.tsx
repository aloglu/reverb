import { useLayoutEffect, useRef } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/**
 * Keys side by side, one of them chosen (.seg-rail). The light thumb slides
 * to the chosen key; on first show it is already in place.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const placed = useRef(false);

  useLayoutEffect(() => {
    const place = () => {
      const r = rail.current;
      const t = thumb.current;
      const active = r?.querySelector<HTMLButtonElement>('.seg-tab.active');
      if (!r || !t || !active) return;
      if (!placed.current) t.style.transition = 'none';
      t.style.width = `${active.offsetWidth}px`;
      t.style.transform = `translateX(${active.offsetLeft - 3}px)`;
      if (!placed.current) {
        void t.offsetWidth;
        t.style.transition = '';
        placed.current = true;
      }
    };
    place();
    const ro = new ResizeObserver(place);
    if (rail.current) ro.observe(rail.current);
    return () => ro.disconnect();
  }, [value, options]);

  return (
    <div className={`seg-rail ${className}`} ref={rail} role="radiogroup" aria-label={ariaLabel}>
      <div className="seg-thumb" ref={thumb} />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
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
