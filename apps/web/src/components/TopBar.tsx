import { useHeld, usePresence } from '../lib/presence';

export type ScreenName = 'drafts' | 'batch' | 'box' | 'study' | 'index' | 'stats' | 'create' | 'settings' | 'help';

interface TopBarProps {
  activeScreen: ScreenName;
  dueCount: number;
  totalCards: number;
  onNavigate: (screen: ScreenName) => void;
  draftCount: number;
}

/** The screen whose key shows as pressed: the stack page and study belong to Today. */
export function navTarget(screen: ScreenName): ScreenName | null {
  if (screen === 'batch' || screen === 'drafts') return 'drafts';
  if (screen === 'box' || screen === 'index' || screen === 'study') return 'box';
  if (screen === 'stats' || screen === 'settings') return screen;
  return null;
}

export const NAV_ITEMS: { screen: ScreenName; label: string }[] = [
  { screen: 'box', label: 'Today' },
  { screen: 'drafts', label: 'Drafts' },
  { screen: 'stats', label: 'Stats' },
  { screen: 'settings', label: 'Settings' },
];

/**
 * Desktop navigation: one key for each place. The key of the current place
 * stays pressed down. The due count shows on Today only away from Today,
 * because the Today screen shows it.
 */
export function TopBar({ activeScreen, dueCount, totalCards, onNavigate, draftCount }: TopBarProps) {
  const current = navTarget(activeScreen);
  const showDue = totalCards > 0 && dueCount > 0 && activeScreen !== 'box';
  return (
    <header className="w-full max-w-[960px] mx-auto hidden sm:flex items-center justify-between gap-2 px-9 pt-6 pb-3 shrink-0">
      <button
        className="flex items-center gap-2 font-bold text-[17px] tracking-tight border-0 bg-transparent cursor-pointer"
        style={{ color: 'var(--ink)' }}
        onClick={() => onNavigate('box')}
        aria-label="reverb, Today"
      >
        <svg
          className="w-[21px] h-[21px]"
          style={{ color: 'var(--accent)' }}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <rect x="3" y="5" width="11" height="14" rx="2.5" fill="currentColor" fillOpacity="0.16" />
          <path d="M17.5 7.5c1.6 1.5 1.6 7.5 0 9" />
          <path d="M20.5 5.2c2.5 2.6 2.5 11 0 13.6" opacity="0.55" />
        </svg>
        <span className="hidden min-[420px]:inline">reverb</span>
      </button>

      <nav aria-label="Main" className="flex items-center gap-2">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.screen}
            type="button"
            className={`t-btn nav-key ${current === item.screen ? 'is-current' : ''}`}
            aria-current={current === item.screen ? 'page' : undefined}
            onClick={() => onNavigate(item.screen)}
          >
            {item.label}
            {item.screen === 'drafts' && <NavCount count={draftCount} label="pending" />}
            {item.screen === 'box' && <NavCount count={showDue ? dueCount : 0} label="due" />}
          </button>
        ))}
      </nav>
    </header>
  );
}

/** Desktop keys open room before a count appears, and close it after the count leaves.
 * On the phone the count sits on the icon so the tabs never change width. */
export function NavCount({
  count,
  label,
  phone = false,
}: {
  count: number;
  label: 'pending' | 'due';
  phone?: boolean;
}) {
  const visible = count > 0;
  const badge = usePresence(visible, phone ? 300 : 560);
  const number = useHeld(count, visible);
  const content = badge.mounted && (
    <span
      key={phone ? number : label}
      className={`${phone ? 'bottom-bar-badge' : 'count-badge'} tabular-nums ${badge.leaving ? 'badge-out' : ''}`}
      aria-label={`${number} ${label}`}
      aria-hidden={badge.leaving || undefined}
    >
      {number > 999 ? '999+' : number}
    </span>
  );
  return phone ? (
    content
  ) : (
    <span className="badge-room" data-open={visible}>
      <span>{content}</span>
    </span>
  );
}
