import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useHeld, usePresence } from '../lib/presence';

/**
 * A number field with its unit inside the border ("$" before, "min" after).
 * In Settings, `digits` makes the box as wide as its longest value and its unit.
 */
export function NumberField({
  id,
  value,
  onChange,
  onBlur,
  onEnter,
  prefix,
  suffix,
  digits,
  min,
  max,
  step,
  decimal = false,
  grouped = false,
  ariaLabel,
  placeholder,
  className = '',
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onEnter?: () => void;
  prefix?: string;
  suffix?: string;
  /** The box is as wide as this many digits and the unit, and no wider. */
  digits?: number;
  min?: number;
  max?: number;
  step?: number | string;
  decimal?: boolean;
  /** Show thousands with commas ("250,000"). The value is then text; read it with parseGrouped. */
  grouped?: boolean;
  ariaLabel?: string;
  /** Shown when the field is empty, for example "No limit". */
  placeholder?: string;
  className?: string;
}) {
  // The input fills the whole box (a full tap area); room is left for the units on top.
  const pre = useRef<HTMLSpanElement>(null);
  const post = useRef<HTMLSpanElement>(null);
  const [pad, setPad] = useState<{ left?: number; right?: number }>({});
  useLayoutEffect(() => {
    const measure = () =>
      setPad({
        left: pre.current ? pre.current.offsetWidth + 17 : undefined,
        right: post.current ? post.current.offsetWidth + 17 : undefined,
      });
    measure();
    // Fonts can load later and change the width of the units.
    document.fonts?.ready.then(measure).catch(() => {});
  }, [prefix, suffix]);

  return (
    <span
      className={`t-field ${digits ? 'fit' : ''} ${className}`}
      style={digits ? ({ '--digits': digits, '--unit': `${pad.right ? pad.right - 11 : 0}px` } as CSSProperties) : undefined}
    >
      <input
        id={id}
        className={`no-spinner ${digits ? 'num-end' : ''}`}
        style={
          digits
            ? ({ paddingRight: pad.right, '--len': value.length, ...(pad.right ? { '--end': `${pad.right}px` } : {}) } as CSSProperties)
            : { paddingLeft: pad.left, paddingRight: pad.right }
        }
        type={grouped ? 'text' : 'number'}
        inputMode={decimal ? 'decimal' : 'numeric'}
        min={grouped ? undefined : min}
        max={grouped ? undefined : max}
        step={grouped ? undefined : step}
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        aria-label={ariaLabel}
        onChange={(e) => onChange(grouped ? e.target.value.replace(/[^\d,]/g, '') : e.target.value)}
        onBlur={() => {
          if (grouped && value.trim() !== '') onChange(formatGrouped(parseGrouped(value)));
          onBlur?.();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && onEnter) {
            e.preventDefault();
            onEnter();
          }
        }}
      />
      {prefix && (
        <span ref={pre} className="t-field-affix pre" aria-hidden="true">
          {prefix}
        </span>
      )}
      {suffix && (
        <span ref={post} className="t-field-affix post" aria-hidden="true">
          {suffix}
        </span>
      )}
    </span>
  );
}

/** "250,000" → 250000. Not a number → NaN. */
export function parseGrouped(text: string): number {
  const digits = text.replace(/,/g, '').trim();
  return /^\d+$/.test(digits) ? Number(digits) : Number.NaN;
}

export function formatGrouped(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '';
}

/**
 * Opens and closes its content with the app's one reveal motion (.reveal-box).
 * Closed content stays in the page for the motion, but the keyboard and
 * screen readers skip it. While it closes it keeps the words it had, so
 * nothing changes or goes empty in the middle of the motion.
 */
export function Reveal({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  const { leaving } = usePresence(open, 440);
  const shown = useHeld(children, !leaving);
  return (
    <div className={`reveal-box ${className}`} data-open={open} inert={!open} aria-hidden={!open}>
      <div className="reveal-box-inner">{shown}</div>
    </div>
  );
}
