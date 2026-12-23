import { apiFetch } from './api';

export interface StatsResponse {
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

/**
 * The data that Stats shows, loaded ahead of time and kept for the next visit
 * so switching to Stats is instant. Stats still refreshes in the background.
 */
let cached: StatsResponse | null = null;
let pending: Promise<StatsResponse> | null = null;
let generation = 0;

export function statsData(): StatsResponse | null {
  return cached;
}

/** Load Stats (deduping concurrent calls). Updates the cache on success if still in the same session. */
export function fetchStatsData(): Promise<StatsResponse> {
  if (pending) return pending;
  const gen = generation;
  const req = apiFetch<StatsResponse>('/api/stats')
    .then((res) => {
      if (gen === generation) cached = res;
      return res;
    })
    .finally(() => {
      if (pending === req) pending = null;
    });
  pending = req;
  return req;
}

/** Best-effort background refresh (errors leave the last cached snapshot intact). */
export function prefetchStats(): void {
  fetchStatsData().catch(() => {});
}

/** The same, but one time for a run of changes (for example many cards added one after another). */
let soon: ReturnType<typeof setTimeout> | null = null;
export function prefetchStatsSoon(): void {
  if (soon) clearTimeout(soon);
  soon = setTimeout(() => {
    soon = null;
    prefetchStats();
  }, 1500);
}

/** After sign-out, another user may sign in: forget this user's stats and ignore any in-flight fetch. */
export function forgetStats(): void {
  generation += 1;
  if (soon) clearTimeout(soon);
  soon = null;
  cached = null;
  pending = null;
}
