import { useEffect, useState } from 'react';
import { apiFetch, type StackSummary } from '../lib/api';
import { useScreenReady } from '../components/ScreenStage';

interface StatsResponse {
  retentionRate: number | null;
  todayCount: number;
  todayMinutes: number;
  streakDays: number;
  bestStreakDays: number;
  retentionAnswers: number;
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
  // The page comes in with its numbers, not with a loading note first.
  useScreenReady(stats !== null || loadError !== null);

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
        <span className="slow-note">Loading stats…</span>
      </div>
    );
  }

  const maxForecast = Math.max(1, ...stats.forecast.map((f) => f.count));
  const totalForecast = stats.forecast.reduce((sum, f) => sum + f.count, 0);
  const mTotal = Math.max(1, stats.maturity.total);

  return (
    <section className="w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-4">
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
          <div className="text-[11px] leading-snug tabular-nums" style={{ color: 'var(--ink-3)' }}>
            {stats.retentionRate === null
              ? 'After your first answers'
              : `From ${stats.retentionAnswers.toLocaleString()} ${stats.retentionAnswers === 1 ? 'answer' : 'answers'}`}
          </div>
        </div>

        <div
          className="rounded-2xl p-3.5 flex flex-col gap-1"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="text-[22px] font-bold tracking-tight tabular-nums leading-tight">
            {stats.todayCount}
          </div>
          <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
            {stats.todayCount === 1 ? 'Answer today' : 'Answers today'}
          </div>
          <div className="text-[11px] leading-snug tabular-nums" style={{ color: 'var(--ink-3)' }}>{stats.todayMinutes} min</div>
        </div>

        <div
          className="rounded-2xl p-3.5 flex flex-col gap-1"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="text-[22px] font-bold tracking-tight tabular-nums leading-tight">
            {stats.streakDays}
          </div>
          <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
            Day streak
          </div>
          <div className="text-[11px] leading-snug tabular-nums" style={{ color: 'var(--ink-3)' }}>
            Best: {stats.bestStreakDays} {stats.bestStreakDays === 1 ? 'day' : 'days'}
          </div>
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

          <Heatmap cells={stats.heatmap} />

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
          <div className="text-xs" style={{ color: 'var(--ink-3)' }}>Retention per stack</div>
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
                className="tap-44 flex flex-col gap-1.5 text-left border-0 bg-transparent cursor-pointer p-0 min-w-0 w-full"
                onClick={() => onStudyStack(s.id)}
              >
                <div className="flex items-baseline justify-between gap-3 text-[13.5px] min-w-0">
                  <span className="font-semibold truncate min-w-0" style={{ color: 'var(--ink)' }}>
                    {s.name}
                  </span>
                  <span className="text-xs tabular-nums whitespace-nowrap shrink-0" style={{ color: 'var(--ink-2)' }}>
                    {s.retentionRate !== null ? `${s.retentionRate}% retention` : 'No answers yet'}
                    {s.totalCards === 0 ? ', empty' : s.dueCount > 0 ? `, ${s.dueCount} due` : ''}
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

/** The day key "YYYY-MM-DD" as a local date (noon, so no time zone moves the day). */
function dayDate(key: string) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}

function cellColor(level: 0 | 1 | 2 | 3) {
  if (level === 3) return 'var(--accent)';
  if (level === 2) return 'color-mix(in srgb, var(--accent) 52%, var(--surface))';
  if (level === 1) return 'color-mix(in srgb, var(--accent) 24%, var(--surface))';
  return 'var(--well)';
}

/**
 * 4 weeks of answers, one row per week, oldest at the top. Each column is one
 * weekday (named above), each row starts with its first date, and today has a ring.
 */
function Heatmap({ cells }: { cells: { date: string; count: number; level: 0 | 1 | 2 | 3 }[] }) {
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' });
  const weekdayLong = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  const short = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  const rows = Array.from({ length: Math.ceil(cells.length / 7) }, (_, r) => cells.slice(r * 7, r * 7 + 7));
  const lastIndex = cells.length - 1;

  return (
    <div className="heatmap" role="group" aria-label="Answers per day, last 4 weeks">
      <span aria-hidden="true" />
      {rows[0]?.map((c) => (
        <span key={`h-${c.date}`} className="heatmap-weekday" aria-hidden="true">
          {weekday.format(dayDate(c.date))}
        </span>
      ))}
      {rows.map((row, r) => (
        <div key={row[0].date} className="contents">
          <span className="heatmap-date tabular-nums" aria-hidden="true">
            {short.format(dayDate(row[0].date))}
          </span>
          {row.map((cell, i) => {
            const today = r * 7 + i === lastIndex;
            const label = `${today ? 'Today, ' : ''}${weekdayLong.format(dayDate(cell.date))}: ${cell.count} answer${cell.count === 1 ? '' : 's'}`;
            return (
              <div
                key={cell.date}
                role="img"
                aria-label={label}
                title={label}
                className={`heatmap-cell ${today ? 'is-today' : ''}`}
                style={{
                  background: cellColor(cell.level),
                  border: cell.level === 0 ? '1px solid var(--line)' : '1px solid transparent',
                }}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}
