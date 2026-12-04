import { useEffect, useRef, useState } from 'react';

interface SettingsNavProps {
  sections: { id: string; label: string }[];
}

/**
 * The section menu beside Settings on wide screens (hidden below 1024px by CSS).
 * It marks the section at the top of the view, and a click scrolls to a section.
 */
export function SettingsNav({ sections }: SettingsNavProps) {
  const [active, setActive] = useState(sections[0]?.id ?? '');
  const clickedRef = useRef<{ id: string; until: number } | null>(null);
  const pickRef = useRef<() => void>(() => {});
  const ids = sections.map((s) => s.id).join(',');

  useEffect(() => {
    const els = ids
      .split(',')
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => !!el);
    if (els.length === 0) return;
    const pick = () => {
      // During the scroll after a click, keep the clicked section marked.
      const clicked = clickedRef.current;
      if (clicked && performance.now() < clicked.until) return setActive(clicked.id);
      // The last section whose top has passed a line near the top of the view.
      const line = 120;
      let current = els[0].id;
      for (const el of els) if (el.getBoundingClientRect().top <= line) current = el.id;
      // At the page end, the last section counts, even if it is short.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = els[els.length - 1].id;
      setActive(current);
    };
    pickRef.current = pick;
    pick();
    window.addEventListener('scroll', pick, { passive: true });
    window.addEventListener('resize', pick);
    return () => {
      window.removeEventListener('scroll', pick);
      window.removeEventListener('resize', pick);
    };
  }, [ids]);

  const activeIndex = Math.max(0, sections.findIndex((s) => s.id === active));

  return (
    <nav className="settings-nav" aria-label="Settings sections">
      <span className="settings-nav-thumb" style={{ transform: `translateY(${activeIndex * 100}%)` }} aria-hidden="true" />
      {sections.map((s) => (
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
            const lock = reduced ? 50 : 900;
            clickedRef.current = { id: s.id, until: performance.now() + lock };
            setActive(s.id);
            // When the lock ends, check the position again: the page may have moved meanwhile.
            window.setTimeout(() => pickRef.current(), lock + 20);
            el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
          }}
        >
          {s.label}
        </a>
      ))}
    </nav>
  );
}
