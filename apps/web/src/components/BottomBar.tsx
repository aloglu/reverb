import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navTarget, type ScreenName } from './TopBar';
import { AddMenu } from './AddMenu';
import { useHeld, usePresence } from '../lib/presence';

interface BottomBarProps {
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
 * serves there), during study and on Create (both have their own Back), and
 * while the keyboard is open.
 */
export function BottomBar({ activeScreen, dueCount, totalCards, onNavigate, onNewStack }: BottomBarProps) {
  const tabTarget = navTarget(activeScreen);
  const activeSlot = TABS.findIndex((t) => t.screen === tabTarget);
  const typing = useKeyboardOpen();
  // The Today screen shows the due count itself: the badge shows only elsewhere.
  const showDue = totalCards > 0 && dueCount > 0 && activeScreen !== 'box';
  // The badge shrinks away the way it popped in, showing its last count.
  const badge = usePresence(showDue, 260);
  const badgeCount = useHeld(dueCount, showDue);

  // The badge pops when the due count changes (not on first render).
  const [popKey, setPopKey] = useState(0);
  const lastDue = useRef(dueCount);
  useEffect(() => {
    if (lastDue.current !== dueCount) setPopKey((k) => k + 1);
    lastDue.current = dueCount;
  }, [dueCount]);

  return (
    <nav aria-label="Main" className="bottom-bar sm:hidden" data-hidden={typing ? 'true' : 'false'}>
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
    </nav>
  );
}

/** True while a text field has focus on a touch screen: the on-screen keyboard is then open. */
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const isField = (el: Element | null) =>
      !!el && (el.matches('textarea, select, [contenteditable="true"]') || (el.matches('input') && !el.matches('[type=checkbox], [type=radio], [type=button], [type=color], [type=file]')));
    const coarse = () => window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const update = () => setOpen(coarse() && isField(document.activeElement));
    // On focusout, the next field (if any) has focus only after the event.
    const later = () => window.setTimeout(update, 0);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', later);
    return () => {
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', later);
    };
  }, []);
  return open;
}
