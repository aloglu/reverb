import { useEffect, useRef, useState } from 'react';
import { useScreenShown } from './ScreenStage';

interface SettingsNavProps {
  /** Sections to scroll to. An item with `open` is a link to another page instead (Help). */
  sections: { id: string; label: string; open?: () => void }[];
}

/** Keys that scroll the page. A press of one of them ends a click's hold on the menu. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/**
 * The section menu beside Settings on wide screens (hidden below 1024px by CSS).
 * It marks the section at the top of the view, and a click scrolls to a section.
 *
 * Two rules keep the mark correct:
 * - The sections are looked up at each check, not once: some sections (Study,
 *   Members) appear only after their data loads.
 * - Near the end of the page, the marking line moves down (see pick).
 * - A clicked section stays marked until the next scroll after the click's own
 *   scroll. The last sections are short and cannot reach the top of the view,
 *   so the position alone would mark a different section after the scroll.
 */
export function SettingsNav({ sections }: SettingsNavProps) {
  const shown = useScreenShown();
  const [active, setActive] = useState(sections[0]?.id ?? '');
  // The clicked section, and whether the scroll that the click started has stopped.
  const clickedRef = useRef<{ id: string; settled: boolean } | null>(null);
  const settleTimer = useRef(0);
  const ids = sections.filter((s) => !s.open).map((s) => s.id).join(',');

  useEffect(() => {
    if (!shown) return;
    const list = ids.split(',');
    const pick = () => {
      const clicked = clickedRef.current;
      if (clicked) {
        // A scroll after the click's own scroll stopped comes from the user: it ends the hold.
        if (clicked.settled) clickedRef.current = null;
        else {
          window.clearTimeout(settleTimer.current);
          settleTimer.current = window.setTimeout(() => {
            if (clickedRef.current === clicked) clicked.settled = true;
          }, 160);
          return setActive(clicked.id);
        }
      }
      const els = list.map((id) => document.getElementById(id)).filter((el): el is HTMLElement => !!el);
      if (els.length === 0) return;
      // The last section whose top has passed a line near the top of the view.
      // The last sections are short and never reach that line, so in the last
      // screen of the page the line moves down with the scroll: at the very
      // bottom it is at the bottom of the view, and the last section is marked.
      const left = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
      const line = Math.max(120, window.innerHeight - Math.max(0, left) - 1);
      let current = els[0].id;
      for (const el of els) if (el.getBoundingClientRect().top <= line) current = el.id;
      setActive(current);
    };
    // Input that scrolls by hand ends the hold at once, also during the click's smooth scroll.
    const release = () => {
      if (!clickedRef.current) return;
      clickedRef.current = null;
      window.requestAnimationFrame(pick);
    };
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (SCROLL_KEYS.has(e.key)) release();
    };
    // A press on the scroll bar is a pointerdown on the root element.
    const onPointer = (e: PointerEvent) => {
      if (e.target === document.documentElement) release();
    };
    pick();
    // Sections that load later can move the others.
    const late = window.setTimeout(pick, 600);
    window.addEventListener('scroll', pick, { passive: true });
    window.addEventListener('resize', pick);
    window.addEventListener('wheel', release, { passive: true });
    window.addEventListener('touchmove', release, { passive: true });
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.clearTimeout(late);
      window.clearTimeout(settleTimer.current);
      window.removeEventListener('scroll', pick);
      window.removeEventListener('resize', pick);
      window.removeEventListener('wheel', release);
      window.removeEventListener('touchmove', release);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [ids, shown]);

  const activeIndex = Math.max(0, sections.findIndex((s) => s.id === active));

  return (
    <nav className="settings-nav" aria-label="Settings sections">
      <span className="settings-nav-thumb" style={{ transform: `translateY(${activeIndex * 100}%)` }} aria-hidden="true" />
      {sections.map((s) =>
        s.open ? (
          // Opens another page: the arrow says so, and it is never the marked section.
          <button key={s.id} type="button" className="settings-nav-link settings-nav-out" onClick={s.open}>
            {s.label}
            <span aria-hidden="true">↗</span>
          </button>
        ) : (
        <a
          key={s.id}
          href={`#${s.id}`}
          className={`settings-nav-link ${s.id === active ? 'active' : ''}`}
          aria-current={s.id === active ? 'location' : undefined}
          onClick={(e) => {
            e.preventDefault();
            const el = document.getElementById(s.id);
            if (!el) return;
            const reduced = document.documentElement.dataset.motion === 'reduced';
            const clicked = { id: s.id, settled: false };
            clickedRef.current = clicked;
            setActive(s.id);
            // If the page cannot scroll (the section is in place already), no scroll event comes.
            window.clearTimeout(settleTimer.current);
            settleTimer.current = window.setTimeout(() => {
              if (clickedRef.current === clicked) clicked.settled = true;
            }, 160);
            el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
          }}
        >
          {s.label}
        </a>
        ),
      )}
    </nav>
  );
}
