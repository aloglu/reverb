import { apiFetch, type StudyPreset } from './api';

/**
 * The data that Settings shows, loaded before Settings opens and kept for the
 * next visit. So Settings shows complete at once: no section appears late.
 * Settings still loads it again in the background to stay current.
 */
export interface SettingsData {
  presets: StudyPreset[] | null;
  ai: unknown | null;
  version: { currentVersion: string } | null;
}

const data: SettingsData = { presets: null, ai: null, version: null };
let pending: Promise<void> | null = null;

export function settingsData(): SettingsData {
  return data;
}

export function settingsReady(): boolean {
  return data.presets !== null && data.ai !== null && data.version !== null;
}

/** Load everything Settings needs (once at a time). Errors leave the old values. */
export function prefetchSettings(): Promise<void> {
  if (pending) return pending;
  pending = Promise.allSettled([
    apiFetch<{ presets: StudyPreset[] }>('/api/presets').then((r) => (data.presets = r.presets)),
    apiFetch<unknown>('/api/ai/config').then((r) => (data.ai = r)),
    apiFetch<{ currentVersion: string }>('/api/version').then((r) => (data.version = r)),
  ]).then(() => {
    pending = null;
  });
  return pending;
}

export function rememberPresets(presets: StudyPreset[]) {
  data.presets = presets;
}

export function rememberAi(ai: unknown) {
  data.ai = ai;
}

/** After sign-out, another user may sign in: forget this user's data. */
export function forgetSettings() {
  data.presets = null;
  data.ai = null;
  data.version = null;
}
