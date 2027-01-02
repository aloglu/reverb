import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Appearance, ThemeId } from '@reverb/shared';
import { attachSidePages } from '../lib/sidePages';
import { useMediaQuery } from '../lib/useMediaQuery';
import { Icon } from '../screens/create/icons';
import { SheetModal } from './ModalPortal';
import { Segmented, type SegmentedOption } from './Segmented';

type Mood = 'calm' | 'dreamy' | 'fresh' | 'neutral' | 'warm';
type Filter = 'all' | Mood;

const FILTERS: SegmentedOption<Filter>[] = [
  { value: 'all', label: 'All' },
  { value: 'calm', label: 'Calm' },
  { value: 'dreamy', label: 'Dreamy' },
  { value: 'fresh', label: 'Fresh' },
  { value: 'neutral', label: 'Neutral' },
  { value: 'warm', label: 'Warm' },
];

interface Theme {
  id: ThemeId;
  name: string;
  /** A theme that fits two moods is in both. */
  moods: Mood[];
}

/** From A to Z in each group. */
const GROUPS: { name: string; themes: Theme[] }[] = [
  {
    name: 'Solid',
    themes: [
      { id: 'ash', name: 'Ash', moods: ['neutral'] },
      { id: 'carmine', name: 'Carmine', moods: ['warm'] },
      { id: 'indigo', name: 'Indigo', moods: ['calm'] },
      { id: 'mauve', name: 'Mauve', moods: ['dreamy'] },
      { id: 'ochre', name: 'Ochre', moods: ['warm'] },
      { id: 'prism', name: 'Prism', moods: ['neutral'] },
      { id: 'rose', name: 'Rose', moods: ['dreamy', 'warm'] },
      { id: 'sienna', name: 'Sienna', moods: ['warm'] },
      { id: 'teal', name: 'Teal', moods: ['calm', 'fresh'] },
      { id: 'viridian', name: 'Viridian', moods: ['fresh'] },
    ],
  },
  {
    name: 'Glow',
    themes: [
      { id: 'glow-aegean', name: 'Aegean', moods: ['calm'] },
      { id: 'glow-arctic', name: 'Arctic', moods: ['calm'] },
      { id: 'glow-aurora', name: 'Aurora', moods: ['fresh'] },
      { id: 'glow-ayshe', name: 'Ayshe', moods: ['calm', 'dreamy', 'fresh'] },
      { id: 'glow-dusk', name: 'Dusk', moods: ['dreamy'] },
      { id: 'glow-ember', name: 'Ember', moods: ['warm'] },
      { id: 'glow-firefly', name: 'Firefly', moods: ['fresh'] },
      { id: 'glow-honey', name: 'Honey', moods: ['warm'] },
      { id: 'glow-lagoon', name: 'Lagoon', moods: ['calm', 'fresh'] },
      { id: 'glow-lamplight', name: 'Lamplight', moods: ['warm'] },
      { id: 'glow-midnight', name: 'Midnight', moods: ['calm'] },
      { id: 'glow-moonlight', name: 'Moonlight', moods: ['neutral'] },
      { id: 'glow-orchid', name: 'Orchid', moods: ['dreamy'] },
      { id: 'glow-pride', name: 'Pride', moods: ['dreamy'] },
      { id: 'glow-sunset', name: 'Sunset', moods: ['dreamy', 'warm'] },
      { id: 'glow-trans', name: 'Trans', moods: ['calm', 'dreamy'] },
    ],
  },
];

interface ThemePickerProps {
  value: ThemeId;
  appearance: Appearance;
  onChange: (theme: ThemeId) => void;
}

/** The Theme row in Settings, and the popup it opens. */
export function ThemePicker({ value, appearance, onChange }: ThemePickerProps) {
  const [open, setOpen] = useState(false);
  const name = GROUPS.flatMap((g) => g.themes).find((t) => t.id === value)?.name;
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
      <div className="text-sm font-semibold">
        Theme
        <span className="row-count">{name}</span>
      </div>
      <button type="button" className="t-btn shrink-0" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        Open
      </button>
      <SheetModal open={open} ariaLabel="Theme" onClose={() => setOpen(false)} maxWidthClass="max-w-[620px]" panelClassName="theme-sheet" noFields>
        <ThemePages value={value} appearance={appearance} onChange={onChange} onClose={() => setOpen(false)} />
      </SheetModal>
    </div>
  );
}

/** One page of themes for each filter, side by side: a swipe, or a tap on a filter, goes to another. */
function ThemePages({ value, appearance, onChange, onClose }: ThemePickerProps & { onClose: () => void }) {
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)');
  const mode = appearance === 'system' ? (systemDark ? 'dark' : 'light') : appearance;
  const [index, setIndex] = useState(0);
  const [moving, setMoving] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const pages = useRef<ReturnType<typeof attachSidePages> | null>(null);

  useLayoutEffect(() => {
    const el = box.current!;
    pages.current = attachSidePages(el, 0, {
      onPage: (next) => {
        // The page that leaves becomes inert, and focus in it would be lost: it goes to the filter first.
        if (el.contains(document.activeElement)) {
          el.parentElement?.querySelectorAll<HTMLElement>('.theme-filter .seg-tab')[next]?.focus({ preventScroll: true });
        }
        setIndex(next);
      },
      onMoving: setMoving,
    });
    // The chosen theme is in view when the popup opens. Only then: a tap does not move the page.
    const page = el.children[0];
    const on = page.querySelector<HTMLElement>('[aria-checked="true"]');
    if (on) page.scrollTop = on.offsetTop - (page.clientHeight - on.offsetHeight) / 2;
    return () => pages.current?.stop();
  }, []);

  // On a wide screen the popup is as high as the page in view (--page-h in theme.css).
  useLayoutEffect(() => {
    const el = box.current!;
    const list = el.children[index].firstElementChild as HTMLElement;
    const measure = () => el.style.setProperty('--page-h', `${list.offsetHeight}px`);
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(list);
    return () => resized.disconnect();
  }, [index]);

  // At rest, the pages out of view go back to their top.
  useEffect(() => {
    const el = box.current!;
    if (moving) return;
    Array.from(el.children).forEach((page, i) => {
      if (i !== index) page.scrollTop = 0;
    });
  }, [moving, index]);

  return (
    <>
      <div className="flex min-h-11 items-center justify-between gap-2">
        <h2 className="text-lg font-bold">Theme</h2>
        <button type="button" className="t-btn icon-only" aria-label="Close" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <Segmented
        ariaLabel="Filter by mood"
        className="theme-filter"
        options={FILTERS}
        value={FILTERS[index].value}
        onChange={(next) => pages.current?.go(FILTERS.findIndex((f) => f.value === next))}
        follow={box}
      />
      <div ref={box} className="theme-pages">
        {FILTERS.map((filter, i) => (
          <ThemePage key={filter.value} filter={filter} value={value} mode={mode} onChange={onChange} inert={i !== index} />
        ))}
      </div>
    </>
  );
}

interface ThemePageProps {
  filter: SegmentedOption<Filter>;
  value: ThemeId;
  mode: 'light' | 'dark';
  onChange: (theme: ThemeId) => void;
  inert: boolean;
}

/**
 * Each tile is a small room in its theme's own colours: it carries data-surface and data-theme, so the
 * theme's tokens apply inside it. The arrow keys move the choice, as in any radio group.
 */
function ThemePage({ filter, value, mode, onChange, inert }: ThemePageProps) {
  const groups = GROUPS.map((g) => ({
    name: g.name,
    themes: g.themes.filter((t) => filter.value === 'all' || t.moods.includes(filter.value)),
  }));
  const shown = groups.flatMap((g) => g.themes);
  // One tile takes the Tab key: the chosen one, or the first if the chosen one is not here.
  const stop = shown.some((t) => t.id === value) ? value : shown[0].id;

  function onKey(e: React.KeyboardEvent<HTMLButtonElement>, id: ThemeId) {
    const step = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (shown.findIndex((t) => t.id === id) + step + shown.length) % shown.length;
    onChange(shown[next].id);
    const tile = e.currentTarget.closest('.theme-page')!.querySelectorAll<HTMLButtonElement>('.theme-tile')[next];
    tile.focus({ preventScroll: true });
    tile.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  return (
    <div className="theme-page" role="radiogroup" aria-label={`Theme, ${filter.label}`} inert={inert}>
      <div className="theme-page-list">
        {groups.map((g) => (
          <section key={g.name}>
            <h3 className="text-[12px] font-bold uppercase tracking-wider">{g.name}</h3>
            <div className="theme-grid">
              {g.themes.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={t.id === value}
                  tabIndex={t.id === stop ? 0 : -1}
                  className="theme-tile"
                  onClick={() => onChange(t.id)}
                  onKeyDown={(e) => onKey(e, t.id)}
                >
                  <span className="theme-room" data-surface={t.id} data-theme={mode} aria-hidden="true">
                    <span className="theme-fan">
                      <i />
                      <i />
                      <i />
                      <b />
                    </span>
                  </span>
                  <span className="theme-name">{t.name}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
