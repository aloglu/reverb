import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { navTarget, type ScreenName } from './TopBar';
import { AddMenu } from './AddMenu';
import { useHeld, usePresence } from '../lib/presence';

interface BottomBarProps {
  open: boolean;
  /** When true (Back button or swipe-back), show immediately with no slide-up animation. */
  instant?: boolean;
  activeScreen: ScreenName;
  dueCount: number;
  totalCards: number;
  onNavigate: (screen: ScreenName) => void;
  onNewStack: () => void;
}

type Tab = { screen: ScreenName; label: string; icon: ReactNode };

const icon = (path: ReactNode) => (
  <svg className="w-[22px] h-[22px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
export function BottomBar({ open, instant = false, activeScreen, dueCount, totalCards, onNavigate, onNewStack }: BottomBarProps) {
  const bar = usePresence(open, 240);
  // Slide in only when returning from a screen without the bar (not on initial load or instant back).
  // Decided once, when the bar opens: a class added later would play the entry then.
  const entry = useRef({ open, slides: false });
  if (entry.current.open !== open) entry.current = { open, slides: open && !instant };

  const tabTarget = navTarget(activeScreen);
  const activeSlot = TABS.findIndex((t) => t.screen === tabTarget);
  // The Today screen shows the due count itself: the badge shows only elsewhere.
  const showDue = totalCards > 0 && dueCount > 0 && activeScreen !== 'box';
  // The badge shrinks away the way it popped in, showing its last count.
  const badge = usePresence(showDue, 300);
  const badgeCount = useHeld(dueCount, showDue);

  // The badge pops when the due count changes (not on first render).
  const [popKey, setPopKey] = useState(0);
  const lastDue = useRef(dueCount);
  useEffect(() => {
    if (lastDue.current !== dueCount) setPopKey((k) => k + 1);
    lastDue.current = dueCount;
  }, [dueCount]);

  if (!bar.mounted) return null;
  const motionClass = bar.leaving ? 'bottom-bar-out' : entry.current.slides ? 'bottom-bar-in' : '';

  return createPortal(
    <nav aria-label="Main" aria-hidden={bar.leaving || undefined} className={`bottom-bar sm:hidden ${motionClass}`.trim()}>
      <div className="bottom-bar-row">
        {activeSlot >= 0 && (
          <div className="bottom-bar-thumb" style={{ transform: `translateX(${activeSlot * 100}%)` }} aria-hidden="true" />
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
                {tab.screen === 'box' && badge.mounted && (
                  <span
                    key={popKey}
                    className={`bottom-bar-badge tabular-nums ${badge.leaving ? 'badge-out' : ''}`}
                    aria-label={`${badgeCount} due`}
                    aria-hidden={badge.leaving || undefined}
                  >
                    {badgeCount > 999 ? '999+' : badgeCount}
                  </span>
                )}
              </span>
              <span className="bottom-bar-label">{tab.label}</span>
            </button>
          </div>
        ))}
        <div className="bottom-bar-slot">
          <AddMenu placement="up" className="w-full flex justify-center" keyClassName="bottom-bar-add" onAddCards={() => onNavigate('create')} onNewStack={onNewStack} />
        </div>
      </div>
    </nav>,
    document.body,
  );
}
