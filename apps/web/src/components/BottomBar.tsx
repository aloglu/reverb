import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NavCount, navTarget, type ScreenName } from './TopBar';
import { usePresence } from '../lib/presence';

interface BottomBarProps {
  open: boolean;
  /** When true (Back button or swipe-back), show immediately with no slide-up animation. */
  instant?: boolean;
  activeScreen: ScreenName;
  dueCount: number;
  totalCards: number;
  onNavigate: (screen: ScreenName) => void;
  draftCount: number;
}

type Tab = { screen: ScreenName; label: string; icon: ReactNode };

const icon = (path: ReactNode) => (
  <svg
    className="w-[22px] h-[22px]"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {path}
  </svg>
);

const TABS: Tab[] = [
  {
    screen: 'box',
    label: 'Today',
    icon: icon(
      <>
        <rect x="3" y="8" width="18" height="12" rx="3" />
        <path d="M6 5h12" />
      </>,
    ),
  },
  {
    screen: 'drafts',
    label: 'Drafts',
    icon: icon(
      <>
        <path d="M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" />
        <path d="M4 13l3-9h10l3 9h-5l-1 3h-4l-1-3z" />
      </>,
    ),
  },
  {
    screen: 'stats',
    label: 'Stats',
    icon: icon(<path d="M5 20V11M12 20V5M19 20v-7" />),
  },
  {
    screen: 'settings',
    label: 'Settings',
    icon: icon(
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
      </>,
    ),
  },
];

/**
 * Phone navigation, within thumb reach. Hidden from 640px up (the top bar
 * serves there), and during study and on Create (both have their own Back).
 */
export function BottomBar({
  open,
  instant = false,
  activeScreen,
  dueCount,
  totalCards,
  onNavigate,
  draftCount,
}: BottomBarProps) {
  const bar = usePresence(open, 240);
  // Slide in only when returning from a screen without the bar (not on initial load or instant back).
  // Decided once, when the bar opens: a class added later would play the entry then.
  const entry = useRef({ open, slides: false });
  if (entry.current.open !== open) entry.current = { open, slides: open && !instant };

  const tabTarget = navTarget(activeScreen);
  const activeSlot = TABS.findIndex((t) => t.screen === tabTarget);
  // The Today screen shows the due count itself: the badge shows only elsewhere.
  const showDue = totalCards > 0 && dueCount > 0 && activeScreen !== 'box';
  if (!bar.mounted) return null;
  const motionClass = bar.leaving ? 'bottom-bar-out' : entry.current.slides ? 'bottom-bar-in' : '';

  return createPortal(
    <nav
      aria-label="Main"
      aria-hidden={bar.leaving || undefined}
      className={`bottom-bar sm:hidden ${motionClass}`.trim()}
    >
      <div className="bottom-bar-row">
        {activeSlot >= 0 && (
          <div
            className="bottom-bar-thumb"
            style={{ transform: `translateX(${activeSlot * 100}%)` }}
            aria-hidden="true"
          />
        )}
        {TABS.map((tab) => (
          <div key={tab.screen} className="bottom-bar-slot">
            <button
              type="button"
              className={`bottom-bar-tab ${tab.screen === tabTarget ? 'active' : ''}`}
              aria-current={tab.screen === tabTarget ? 'page' : undefined}
              onClick={() => onNavigate(tab.screen)}
            >
              <span className="bottom-bar-icon">
                {tab.icon}
                {tab.screen === 'drafts' && <NavCount phone count={draftCount} label="pending" />}
                {tab.screen === 'box' && <NavCount phone count={showDue ? dueCount : 0} label="due" />}
              </span>
              <span className="bottom-bar-label">{tab.label}</span>
            </button>
          </div>
        ))}
      </div>
    </nav>,
    document.body,
  );
}
