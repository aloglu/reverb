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
  /** The saved backups. Only the admin can see them. */
  backups: unknown | null;
}

const data: SettingsData = { presets: null, ai: null, version: null, backups: null };
let pending: Promise<void> | null = null;

export function settingsData(): SettingsData {
  return data;
}

export function settingsReady(admin: boolean): boolean {
  return data.presets !== null && data.ai !== null && data.version !== null && (!admin || data.backups !== null);
}

/** Load everything Settings needs (once at a time). Errors leave the old values. */
export function prefetchSettings(admin: boolean): Promise<void> {
  if (pending) return pending;
  pending = Promise.allSettled([
    apiFetch<{ presets: StudyPreset[] }>('/api/presets').then((r) => (data.presets = r.presets)),
    apiFetch<unknown>('/api/ai/config').then((r) => (data.ai = r)),
    apiFetch<{ currentVersion: string }>('/api/version').then((r) => (data.version = r)),
    admin ? apiFetch<unknown>('/api/backups').then((r) => (data.backups = r)) : null,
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

export function rememberBackups(backups: unknown) {
  data.backups = backups;
}

/** After sign-out, another user may sign in: forget this user's data. */
export function forgetSettings() {
  data.presets = null;
  data.ai = null;
  data.version = null;
  data.backups = null;
}
