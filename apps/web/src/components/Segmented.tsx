import { useLayoutEffect, useRef } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/**
 * Keys side by side, one of them chosen (.seg-rail). The light thumb slides
 * to the chosen key; on first show it is already in place. With `value` null,
 * no key is chosen and the thumb is not there.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
}: {
  options: SegmentedOption<T>[];
  value: T | null;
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
