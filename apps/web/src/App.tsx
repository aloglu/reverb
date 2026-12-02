import { useEffect, useState } from 'react';
import { DEFAULT_USER_PREFERENCES, type Appearance, type ThemeId } from '@reverb/shared';

interface HealthStatus {
  status: string;
  db: string;
  rpId: string;
  origin: string;
}

export function App() {
  const [surface, setSurface] = useState<ThemeId>(DEFAULT_USER_PREFERENCES.theme);
  const [appearance, setAppearance] = useState<Exclude<Appearance, 'system'>>('light');
  const [health, setHealth] = useState<HealthStatus | null>(null);

  useEffect(() => {
    document.documentElement.dataset.surface = surface;
    document.documentElement.dataset.theme = appearance;
  }, [surface, appearance]);

  useEffect(() => {
    fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: HealthStatus | null) => setHealth(data))
      .catch(() => setHealth(null));
  }, []);

  return (
    <div className="min-h-dvh flex flex-col items-center justify-center p-6">
      <div
        className="w-full max-w-md rounded-2xl p-6 flex flex-col gap-5"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--line)',
          boxShadow: 'var(--card-shadow)',
        }}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 font-bold text-lg tracking-tight">
            <svg
              className="w-5 h-5"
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
            <span>reverb</span>
          </div>
          <span
            className="text-xs font-semibold px-2.5 py-1 rounded-full"
            style={{
              background: 'var(--well)',
              color: health?.status === 'ok' ? 'var(--c-good)' : 'var(--ink-2)',
            }}
          >
            {health?.status === 'ok' ? 'Server ready' : 'Connecting…'}
          </span>
        </div>

        <p className="text-sm leading-relaxed" style={{ color: 'var(--ink-2)' }}>
          M1 foundation is running. Theme tokens, SQLite WAL database, and single-port Hono server are connected.
        </p>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            className="t-btn"
            onClick={() => setSurface((s) => (s === 'paper' ? 'studio' : 'paper'))}
          >
            Theme: {surface === 'paper' ? 'Warm Paper' : 'Crisp Studio'}
          </button>
          <button
            className="t-btn primary"
            onClick={() => setAppearance((a) => (a === 'light' ? 'dark' : 'light'))}
          >
            {appearance === 'light' ? 'Dark Mode' : 'Light Mode'}
          </button>
        </div>
      </div>
    </div>
  );
}
