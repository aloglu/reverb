import { useLayoutEffect, useRef } from 'react';
import type { Appearance, ThemeId } from '@reverb/shared';
import { useMediaQuery } from '../lib/useMediaQuery';

const THEMES: { id: ThemeId; name: string }[] = [
  { id: 'prism', name: 'Prism' },
  { id: 'carmine', name: 'Carmine' },
  { id: 'sienna', name: 'Sienna' },
  { id: 'ochre', name: 'Ochre' },
  { id: 'viridian', name: 'Viridian' },
  { id: 'teal', name: 'Teal' },
  { id: 'indigo', name: 'Indigo' },
  { id: 'mauve', name: 'Mauve' },
  { id: 'rose', name: 'Rose' },
  { id: 'ash', name: 'Ash' },
];

interface ThemePickerProps {
  value: ThemeId;
  appearance: Appearance;
  onChange: (theme: ThemeId) => void;
}

/**
 * A row of small desks that scrolls sideways, each drawn with its own theme's colours (the swatch carries
 * data-surface and data-theme, so the theme's tokens apply inside it). Arrow keys
 * move the choice, as in any radio group.
 */
export function ThemePicker({ value, appearance, onChange }: ThemePickerProps) {
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)');
  const mode = appearance === 'system' ? (systemDark ? 'dark' : 'light') : appearance;
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const row = useRef<HTMLDivElement>(null);
  // The chosen theme is in view when Settings opens. Only then: a tap does not move the row.
  useLayoutEffect(() => {
    const box = row.current;
    const on = refs.current[THEMES.findIndex((t) => t.id === value)];
    if (box && on) box.scrollLeft = on.offsetLeft - (box.clientWidth - on.offsetWidth) / 2;
  }, []);

  function onKey(e: React.KeyboardEvent, i: number) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (i + step + THEMES.length) % THEMES.length;
    onChange(THEMES[next].id);
    refs.current[next]?.focus({ preventScroll: true });
    refs.current[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  return (
    <div ref={row} role="radiogroup" aria-labelledby="theme-picker-label" className="theme-picker">
      {THEMES.map((t, i) => {
        const on = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            className={`theme-swatch ${on ? 'on' : ''}`}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => onKey(e, i)}
          >
            <span className="theme-swatch-desk" data-surface={t.id} data-theme={mode} aria-hidden="true">
              <span className="theme-swatch-card">
                <span className="theme-swatch-line" />
                <span className="theme-swatch-line short" />
              </span>
              <span className="theme-swatch-key" />
            </span>
            <span className="theme-swatch-name">{t.name}</span>
          </button>
        );
      })}
    </div>
  );
}
