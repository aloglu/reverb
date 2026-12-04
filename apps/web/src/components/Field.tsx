import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A number field with its unit inside the border ("$" before, "min" after).
 * Every row control in Settings has the same width (.setting-control).
 */
export function NumberField({
  id,
  value,
  onChange,
  onBlur,
  onEnter,
  prefix,
  suffix,
  min,
  max,
  step,
  decimal = false,
  grouped = false,
  ariaLabel,
  placeholder,
  className = 'setting-control',
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onEnter?: () => void;
  prefix?: string;
  suffix?: string;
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
    // The value reads from the left, as in a dropdown; a unit after it sits at the right edge, where a dropdown has its arrow.
    <span className={`t-field ${className}`}>
      <input
        id={id}
        className="no-spinner"
        style={{ paddingLeft: pad.left, paddingRight: pad.right }}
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
 * screen readers skip it.
 */
export function Reveal({ open, children, className = '' }: { open: boolean; children: ReactNode; className?: string }) {
  return (
    <div className={`reveal-box ${className}`} data-open={open} inert={!open} aria-hidden={!open}>
      <div className="reveal-box-inner">{children}</div>
    </div>
  );
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** This month's AI spend, with a bar when there is a limit. The same in Settings → AI and in Edit Member. */
export function UsageMeter({ usedCents, budgetCents, estimated = false }: { usedCents: number; budgetCents: number; estimated?: boolean }) {
  const share = budgetCents > 0 ? Math.min(1, usedCents / budgetCents) : 0;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-semibold">Monthly Usage</span>
        <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--ink-2)' }}>
          {dollars(usedCents)}
          {budgetCents > 0 ? ` of ${dollars(budgetCents)}` : ', no limit'}
          {estimated ? ' (est.)' : ''}
        </span>
      </div>
      {budgetCents > 0 && (
        <span
          className="meter"
          role="meter"
          aria-label="Monthly usage"
          aria-valuemin={0}
          aria-valuemax={budgetCents}
          aria-valuenow={Math.min(usedCents, budgetCents)}
          data-full={share >= 1}
        >
          <span style={{ width: `${Math.round(share * 100)}%` }} />
        </span>
      )}
    </div>
  );
}
