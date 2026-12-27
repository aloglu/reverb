import { apiFetch, type StudyPreset } from './api';

/**
 * The data that Settings shows, loaded before Settings opens and kept for the
 * next visit. So Settings shows complete at once: no section appears late.
 * Settings still loads it again in the background to stay current.
 */
export type LibraryLimits = { maxBatches: number; retention: number };
export interface SettingsData {
  library: LibraryLimits | null;
  connections: unknown | null;
  presets: StudyPreset[] | null;
  version: { currentVersion: string } | null;
  /** The saved backups. Only the admin can see them. */
  backups: unknown | null;
}

const data: SettingsData = { library: null, connections: null, presets: null, version: null, backups: null };
let pending: Promise<void> | null = null;

export function settingsData(): SettingsData {
  return data;
}

export function settingsReady(admin: boolean): boolean {
  return (
    data.presets !== null &&
    data.version !== null &&
    data.connections !== null &&
    (!admin || (data.backups !== null && data.library !== null))
  );
}

/** Load everything Settings needs (once at a time). Errors leave the old values. */
export function prefetchSettings(admin: boolean): Promise<void> {
  if (pending) return pending;
  pending = Promise.allSettled([
    apiFetch<{ presets: StudyPreset[] }>('/api/presets').then((r) => (data.presets = r.presets)),
    apiFetch<{ currentVersion: string }>('/api/version').then((r) => (data.version = r)),
    admin ? apiFetch<LibraryLimits>('/api/library/settings').then(rememberLibrary) : null,
    apiFetch<unknown>('/api/connections').then(rememberConnections),
    admin ? apiFetch<unknown>('/api/backups').then((r) => (data.backups = r)) : null,
  ]).then(() => {
    pending = null;
  });
  return pending;
}

export function rememberPresets(presets: StudyPreset[]) {
  data.presets = presets;
}

export function rememberLibrary(value: LibraryLimits) {
  data.library = value;
}
export function rememberConnections(value: unknown) {
  data.connections = value;
}

export function rememberBackups(backups: unknown) {
  data.backups = backups;
}

/** After sign-out, another user may sign in: forget this user's data. */
export function forgetSettings() {
  data.presets = null;
  data.version = null;
  data.backups = null;
  data.library = null;
  data.connections = null;
}
