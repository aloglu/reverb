import { useEffect, useRef } from 'react';

export type ScreenName = 'box' | 'study' | 'index' | 'stats' | 'create' | 'settings' | 'help';

interface TopBarProps {
  activeScreen: ScreenName;
  dueCount: number;
  totalCards: number;
  onNavigate: (screen: ScreenName) => void;
}

export function TopBar({ activeScreen, dueCount, totalCards, onNavigate }: TopBarProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const hasPositionedRef = useRef(false);
  const tabTarget = activeScreen === 'index' ? 'box' : activeScreen;

  useEffect(() => {
    const position = () => {
      const rail = railRef.current;
      const thumb = thumbRef.current;
      if (!rail || !thumb) return;
      const active = rail.querySelector<HTMLButtonElement>('.seg-tab.active');
      if (!active) {
        thumb.style.opacity = '0';
        return;
      }
      if (!hasPositionedRef.current) {
        thumb.style.transition = 'none';
      }
      thumb.style.opacity = '1';
      thumb.style.width = `${active.offsetWidth}px`;
      thumb.style.transform = `translateX(${active.offsetLeft - 3}px)`;
      if (!hasPositionedRef.current) {
        void thumb.offsetWidth;
        thumb.style.transition = '';
        hasPositionedRef.current = true;
      }
    };

    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [tabTarget, dueCount, totalCards]);

  return (
    <header className="w-full max-w-[960px] mx-auto hidden sm:flex items-center justify-between gap-1.5 min-[360px]:gap-2 px-3 min-[360px]:px-4 sm:px-9 pt-4 sm:pt-6 pb-3 shrink-0">
      <button
        className="flex items-center gap-2 font-bold text-[17px] tracking-tight border-0 bg-transparent cursor-pointer"
        style={{ color: 'var(--ink)' }}
        onClick={() => onNavigate('box')}
      >
        <svg
          className="w-[21px] h-[21px]"
          style={{ color: 'var(--accent)' }}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
        >
          <rect x="3" y="5" width="11" height="14" rx="2.5" fill="currentColor" fillOpacity="0.16" />
          <path d="M17.5 7.5c1.6 1.5 1.6 7.5 0 9" />
          <path d="M20.5 5.2c2.5 2.6 2.5 11 0 13.6" opacity="0.55" />
        </svg>
        <span className="hidden min-[420px]:inline">reverb</span>
      </button>

      <div className="seg-rail" ref={railRef}>
        <div className="seg-thumb" ref={thumbRef} />
        <button
          className={`seg-tab ${tabTarget === 'box' ? 'active' : ''}`}
          onClick={() => onNavigate('box')}
        >
          Stacks
        </button>
        <button
          className={`seg-tab ${tabTarget === 'study' ? 'active' : ''}`}
          style={totalCards === 0 ? { opacity: 0.45 } : undefined}
          aria-disabled={totalCards === 0}
          onClick={() => onNavigate('study')}
        >
          Study
          {totalCards > 0 && (
            dueCount > 0 ? (
              // The same badge as the phone tab bar. Accent text on the grey rail was below 4.5:1.
              <span className="count-badge tabular-nums" aria-label={`${dueCount} due`}>
                {dueCount > 999 ? '999+' : dueCount}
              </span>
            ) : (
              <span className="text-[11.5px] font-bold" style={{ color: 'var(--ink-2)' }} aria-label="nothing due">
                ✓
              </span>
            )
          )}
        </button>
        <button
          className={`seg-tab ${tabTarget === 'stats' ? 'active' : ''}`}
          onClick={() => onNavigate('stats')}
        >
          Stats
        </button>
      </div>

      <div className="flex items-center gap-1.5">
        <button
          className={`t-btn icon-only ${activeScreen === 'settings' ? 'active' : ''}`}
          onClick={() => onNavigate('settings')}
          title="Settings"
          aria-label="Settings"
        >
          <svg className="w-[15px] h-[15px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
        </button>
        <button
          className={`t-btn primary ${activeScreen === 'create' ? 'active' : ''}`}
          style={{ padding: '0 10px' }}
          onClick={() => onNavigate('create')}
          title="Add cards"
          aria-label="Add cards"
        >
          <svg className="w-[14px] h-[14px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <span className="hidden sm:inline">Add</span>
        </button>
      </div>
    </header>
  );
}
