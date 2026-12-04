import { useEffect, useState } from 'react';
import { apiFetch, type StackSummary } from '../lib/api';

interface StatsResponse {
  retentionRate: number | null;
  todayCount: number;
  todayMinutes: number;
  streakDays: number;
  forecast: { day: string; count: number; today: boolean }[];
  heatmap: { date: string; count: number; level: 0 | 1 | 2 | 3 }[];
  maturity: {
    mature: number;
    learning: number;
    newCards: number;
    total: number;
  };
  stackHealth: {
    id: string;
    name: string;
    totalCards: number;
    dueCount: number;
    retentionRate: number | null;
  }[];
}

interface StatsScreenProps {
  stacks: StackSummary[];
  onStudyStack: (stackId: string) => void;
}

export function StatsScreen({ onStudyStack }: StatsScreenProps) {
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchStats = () => {
    setLoadError(null);
    // The server uses the time zone saved in preferences (it follows daylight-saving changes).
    apiFetch<StatsResponse>('/api/stats')
      .then(setStats)
      .catch((err) => {
        setStats(null);
        setLoadError(err instanceof Error ? err.message : 'Could not load stats');
      });
  };

  useEffect(() => {
    fetchStats();
  }, []);

  if (loadError) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 px-4 text-center">
        <div className="text-sm font-semibold" style={{ color: 'var(--ink-2)' }}>
          {loadError}
        </div>
        <button className="t-btn" onClick={fetchStats}>
          Retry
        </button>
      </div>
    );
  }

  if (!stats) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm" style={{ color: 'var(--ink-2)' }}>
        Loading stats…
      </div>
    );
  }

  const maxForecast = Math.max(1, ...stats.forecast.map((f) => f.count));
  const totalForecast = stats.forecast.reduce((sum, f) => sum + f.count, 0);
  const mTotal = Math.max(1, stats.maturity.total);

  return (
    <section className="screen-in w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-4">
      {/* Phones have no header: the screen names itself. */}
      <h1 className="sm:hidden text-[26px] font-bold tracking-tight leading-none pt-1">Stats</h1>
      {/* KPI Strip */}
      <div className="grid grid-cols-3 gap-2.5">
        <div
          className="rounded-2xl p-3.5 flex flex-col gap-1"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="text-[22px] font-bold tracking-tight tabular-nums leading-tight">
            {stats.retentionRate !== null ? `${stats.retentionRate}%` : '—'}
          </div>
          <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>Retention</div>
          <div className="text-[11px]" style={{ color: 'var(--ink-3)' }}>FSRS recall</div>
        </div>

        <div
          className="rounded-2xl p-3.5 flex flex-col gap-1"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="text-[22px] font-bold tracking-tight tabular-nums leading-tight">
            {stats.todayCount}
          </div>
          <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>Today</div>
          <div className="text-[11px]" style={{ color: 'var(--ink-3)' }}>{stats.todayMinutes}m focus</div>
        </div>

        <div
          className="rounded-2xl p-3.5 flex flex-col gap-1"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="text-[22px] font-bold tracking-tight tabular-nums leading-tight">
            {stats.streakDays}d
          </div>
          <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>Streak</div>
          <div className="text-[11px]" style={{ color: 'var(--ink-3)' }}>Daily habit</div>
        </div>
      </div>

      {/* 7-Day Forecast + 4-Week Heatmap */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div
          className="rounded-[18px] p-4 flex flex-col gap-3.5"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex items-baseline justify-between gap-2">
            <div className="text-sm font-bold">7-Day Forecast</div>
            <div className="text-xs tabular-nums" style={{ color: 'var(--ink-3)' }}>{totalForecast} due total</div>
          </div>

          <div className="flex-1 min-h-[120px] grid grid-cols-7 items-stretch gap-2 pt-1.5">
            {stats.forecast.map((d, i) => {
              const pct = d.count === 0 ? 8 : Math.max(14, Math.round((d.count / maxForecast) * 100));
              return (
                <div key={i} className="flex flex-col items-center gap-1.5 h-full">
                  <span
                    className="text-[11px] font-semibold tabular-nums shrink-0"
                    style={{ color: d.today ? 'var(--accent)' : 'var(--ink-3)' }}
                  >
                    {d.count}
                  </span>
                  <div className="flex-1 w-full flex items-end justify-center min-h-[64px]">
                    <div
                      className="w-full max-w-[34px] rounded-t-[6px] rounded-b-[3px]"
                      style={{
                        height: `${pct}%`,
                        background: d.today ? 'var(--accent)' : 'var(--well)',
                        border: d.today ? '1px solid transparent' : '1px solid var(--line)',
                      }}
                    />
                  </div>
                  <span
                    className="text-[11px] font-semibold"
                    style={{ color: d.today ? 'var(--ink)' : 'var(--ink-3)' }}
                  >
                    {d.day}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div
          className="rounded-[18px] p-4 flex flex-col gap-3.5"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex items-baseline justify-between gap-2">
            <div className="text-sm font-bold">Activity</div>
            <div className="text-xs" style={{ color: 'var(--ink-3)' }}>Last 4 weeks</div>
          </div>

          <div className="grid grid-cols-7 gap-1.5">
            {stats.heatmap.map((cell) => {
              const bg =
                cell.level === 3
                  ? 'var(--accent)'
                  : cell.level === 2
                    ? 'color-mix(in srgb, var(--accent) 52%, var(--surface))'
                    : cell.level === 1
                      ? 'color-mix(in srgb, var(--accent) 24%, var(--surface))'
                      : 'var(--well)';
              return (
                <div
                  key={cell.date}
                  className="aspect-square rounded-[6px]"
                  style={{
                    background: bg,
                    border: cell.level === 0 ? '1px solid var(--line)' : '1px solid transparent',
                  }}
                  title={`${cell.date}: ${cell.count} review${cell.count === 1 ? '' : 's'}`}
                />
              );
            })}
          </div>

          <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--ink-3)' }}>
            <span>Less</span>
            <div className="flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: 'var(--well)', border: '1px solid var(--line)' }} />
              <span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: 'color-mix(in srgb, var(--accent) 24%, var(--surface))' }} />
              <span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: 'color-mix(in srgb, var(--accent) 52%, var(--surface))' }} />
              <span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: 'var(--accent)' }} />
            </div>
            <span>More</span>
          </div>
        </div>
      </div>

      {/* Card Maturity */}
      <div
        className="rounded-[18px] p-4 flex flex-col gap-3"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
      >
        <div className="flex items-baseline justify-between gap-2">
          <div className="text-sm font-bold">Card Maturity</div>
          <div className="text-xs tabular-nums" style={{ color: 'var(--ink-3)' }}>
            {stats.maturity.total} card{stats.maturity.total === 1 ? '' : 's'}
          </div>
        </div>

        <div className="flex h-3 rounded-full overflow-hidden gap-0.5" style={{ background: 'var(--well)', boxShadow: 'var(--well-shadow)' }}>
          {stats.maturity.mature > 0 && (
            <div style={{ width: `${(stats.maturity.mature / mTotal) * 100}%`, background: 'var(--c-good)' }} />
          )}
          {stats.maturity.learning > 0 && (
            <div style={{ width: `${(stats.maturity.learning / mTotal) * 100}%`, background: 'var(--c-hard)' }} />
          )}
          {stats.maturity.newCards > 0 && (
            <div style={{ width: `${(stats.maturity.newCards / mTotal) * 100}%`, background: 'var(--c-easy)' }} />
          )}
        </div>

        <div className="flex items-center justify-between gap-3 flex-wrap text-xs tabular-nums" style={{ color: 'var(--ink-2)' }}>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--c-good)' }} />
            Mature <strong style={{ color: 'var(--ink)' }}>{stats.maturity.mature}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--c-hard)' }} />
            Learning <strong style={{ color: 'var(--ink)' }}>{stats.maturity.learning}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full" style={{ background: 'var(--c-easy)' }} />
            New <strong style={{ color: 'var(--ink)' }}>{stats.maturity.newCards}</strong>
          </span>
        </div>
      </div>

      {/* Stack Health */}
      <div
        className="rounded-[18px] p-4 flex flex-col gap-3"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
      >
        <div className="flex items-baseline justify-between gap-2">
          <div className="text-sm font-bold">Stack Health</div>
          <div className="text-xs" style={{ color: 'var(--ink-3)' }}>Tap to study</div>
        </div>

        {stats.stackHealth.length === 0 ? (
          <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
            No stacks yet.
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {stats.stackHealth.map((s) => (
              <button
                key={s.id}
                className="flex flex-col gap-1.5 text-left border-0 bg-transparent cursor-pointer p-0"
                onClick={() => onStudyStack(s.id)}
              >
                <div className="flex items-baseline justify-between gap-2 text-[13.5px]">
                  <span className="font-semibold" style={{ color: 'var(--ink)' }}>{s.name}</span>
                  <span className="text-xs tabular-nums" style={{ color: 'var(--ink-2)' }}>
                    {s.retentionRate !== null ? `${s.retentionRate}% · ` : ''}
                    {s.totalCards === 0 ? 'empty' : s.dueCount > 0 ? `${s.dueCount} due` : 'clear'}
                  </span>
                </div>
                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--well)' }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${s.retentionRate ?? 0}%`,
                      background: 'var(--c-good)',
                    }}
                  />
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
