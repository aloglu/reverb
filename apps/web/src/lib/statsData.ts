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

export function statsData(): StatsResponse | null {
  return cached;
}

/** Load Stats (deduping concurrent calls). Updates the cache on success. */
export function fetchStatsData(): Promise<StatsResponse> {
  if (pending) return pending;
  pending = apiFetch<StatsResponse>('/api/stats')
    .then((res) => {
      cached = res;
      return res;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Best-effort background refresh (errors leave the last cached snapshot intact). */
export function prefetchStats(): void {
  fetchStatsData().catch(() => {});
}

/** After sign-out, another user may sign in: forget this user's stats. */
export function forgetStats(): void {
  cached = null;
}
