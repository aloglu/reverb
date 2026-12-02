export interface TagColorPreset {
  key: string;
  label: string;
  css: string;
}

export const TAG_COLOR_PRESETS: TagColorPreset[] = [
  { key: 'accent', label: 'Terracotta', css: 'var(--accent)' },
  { key: 'easy', label: 'Cobalt', css: 'var(--c-easy)' },
  { key: 'good', label: 'Sage', css: 'var(--c-good)' },
  { key: 'hard', label: 'Amber', css: 'var(--c-hard)' },
  { key: 'plum', label: 'Plum', css: '#7B4B94' },
  { key: 'teal', label: 'Teal', css: '#257D7B' },
  { key: 'rose', label: 'Rose', css: '#B84A62' },
  { key: 'slate', label: 'Slate', css: '#52606D' },
];

const PRESET_MAP = new Map(TAG_COLOR_PRESETS.map((p) => [p.key, p.css]));

export function isHexColor(val: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(val);
}

export function resolveTagBackground(tabColor: string, dueCount: number): string {
  if (dueCount === 0) return 'var(--c-good)';
  if (isHexColor(tabColor)) return tabColor;
  return PRESET_MAP.get(tabColor) ?? 'var(--accent)';
}

/**
 * Computes readable foreground ink (#1D1A16 or #FFFDF9) for custom hex tag colors.
 */
export function resolveTagInk(tabColor: string, dueCount: number): string {
  if (dueCount === 0) return '#FFFDF9';
  if (!isHexColor(tabColor)) {
    return tabColor === 'accent' || !PRESET_MAP.has(tabColor) ? 'var(--accent-ink)' : '#FFFDF9';
  }
  const r = parseInt(tabColor.slice(1, 3), 16);
  const g = parseInt(tabColor.slice(3, 5), 16);
  const b = parseInt(tabColor.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.64 ? '#1D1A16' : '#FFFDF9';
}
