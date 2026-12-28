import { stackColorKeys, stackHexColor } from '@reverb/shared';

export interface TagColorPreset {
  key: string;
  label: string;
  css: string;
}

const colors = {
  accent: { label: 'Terracotta', css: 'var(--accent)' },
  easy: { label: 'Cobalt', css: 'var(--c-easy)' },
  good: { label: 'Sage', css: 'var(--c-good)' },
  hard: { label: 'Amber', css: 'var(--c-hard)' },
  plum: { label: 'Plum', css: '#7B4B94' },
  teal: { label: 'Teal', css: '#257D7B' },
  rose: { label: 'Rose', css: '#B84A62' },
  slate: { label: 'Slate', css: '#52606D' },
};

export const TAG_COLOR_PRESETS: TagColorPreset[] = stackColorKeys.map((key) => ({ key, ...colors[key] }));

const PRESET_MAP = new Map(TAG_COLOR_PRESETS.map((p) => [p.key, p.css]));

export function isHexColor(val: string): boolean {
  return stackHexColor.test(val);
}

export function resolveTagBackground(tabColor: string, dueCount: number): string {
  if (dueCount === 0) return 'var(--c-good)';
  if (isHexColor(tabColor)) return tabColor;
  return PRESET_MAP.get(tabColor) ?? 'var(--accent)';
}

const DARK_INK = '#1D1A16';
const LIGHT_INK = '#FFFDF9';

function luminance(hex: string) {
  const ch = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/**
 * The text colour on a tag. Theme colours (accent, the status colours) change
 * between light and dark mode, so they use --accent-ink, which changes with
 * them. A fixed colour gets the ink (dark or light) with the higher WCAG contrast.
 */
export function resolveTagInk(tabColor: string, dueCount: number): string {
  const bg = dueCount === 0 ? 'good' : tabColor;
  if (!isHexColor(bg)) {
    const css = PRESET_MAP.get(bg) ?? 'var(--accent)';
    if (!isHexColor(css)) return 'var(--accent-ink)';
    return contrast(css, DARK_INK) > contrast(css, LIGHT_INK) ? DARK_INK : LIGHT_INK;
  }
  return contrast(bg, DARK_INK) > contrast(bg, LIGHT_INK) ? DARK_INK : LIGHT_INK;
}
