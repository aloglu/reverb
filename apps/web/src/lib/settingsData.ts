import type { ConnectionState } from '../components/Connections';
import type { Activity, Approval } from '@reverb/shared';
import { apiFetch, type StudyPreset } from './api';
import type { SpeechAdminSettings, SpeechStatus, SpeechVoices } from './speech';

/**
 * The data that Settings shows, loaded before Settings opens and kept for the
 * next visit. So Settings shows complete at once: no section appears late.
 * Settings still loads it again in the background to stay current.
 */
export type LibraryLimits = { maxBatches: number; retention: number };
export type ConnectionRequests = { pending: Omit<Approval, 'details'>[]; activity: Activity[] };
export interface SettingsData {
  library: LibraryLimits | null;
  connections: ConnectionState | null;
  requests: ConnectionRequests | null;
  presets: StudyPreset[] | null;
  version: { currentVersion: string } | null;
  /** The saved backups. Only the admin can see them. */
  backups: unknown | null;
  /** Whether AI speech is configured (for Study; never calls OpenRouter). */
  speechStatus: SpeechStatus | null;
  speechSave: Promise<void> | null;
  /** Voice list for the current model (for Settings, all signed-in users). */
  speechVoices: SpeechVoices | null;
  /** Full speech settings (admin only). */
  speechAdmin: SpeechAdminSettings | null;
}

const empty = (): SettingsData => ({
  library: null,
  connections: null,
  requests: null,
  presets: null,
  version: null,
  backups: null,
  speechStatus: null,
  speechSave: null,
  speechVoices: null,
  speechAdmin: null,
});
let data = empty();
let pending: Promise<void> | null = null;

export function settingsData(): SettingsData {
  return data;
}

export function settingsReady(admin: boolean): boolean {
  return (
    data.presets !== null &&
    data.version !== null &&
    data.connections !== null &&
    data.requests !== null &&
    data.speechVoices !== null &&
    (!admin || (data.backups !== null && data.library !== null && data.speechAdmin !== null))
  );
}

/** Load the local Settings data once at a time. Errors leave the old values. */
export function prefetchSettings(admin: boolean): Promise<void> {
  if (pending) return pending;
  // Keep responses tied to the session that requested them, even after sign-out.
  const cache = data;
  pending = Promise.allSettled([
    apiFetch<{ presets: StudyPreset[] }>('/api/presets').then((r) => (cache.presets = r.presets)),
    apiFetch<{ currentVersion: string }>('/api/version').then((r) => (cache.version = r)),
    admin ? apiFetch<LibraryLimits>('/api/library/settings').then((r) => (cache.library = r)) : null,
    apiFetch<ConnectionState>('/api/connections').then((r) => (cache.connections = r)),
    apiFetch<ConnectionRequests>('/api/approvals').then((r) => (cache.requests = r)),
    admin ? apiFetch<unknown>('/api/backups').then((r) => (cache.backups = r)) : null,
  ]).then(() => {
    if (cache === data) pending = null;
  });
  return pending;
}

export function rememberPresets(presets: StudyPreset[]) {
  data.presets = presets;
}

export function rememberLibrary(value: LibraryLimits) {
  data.library = value;
}

export function rememberBackups(backups: unknown) {
  data.backups = backups;
}

/** Study can open during a save. Only its speech status needs to wait for the new voice or model. */
export function trackSpeechSave<T>(request: Promise<T>): Promise<T> {
  const cache = data;
  cache.speechStatus = null;
  const pending = Promise.allSettled([cache.speechSave, request]).then(() => {
    if (cache.speechSave === pending) cache.speechSave = null;
  });
  cache.speechSave = pending;
  return request;
}

/** Only Settings needs the voice list, which can require a call to OpenRouter. */
export async function loadSpeechSettings(admin: boolean) {
  const cache = data;
  if (cache.speechSave) await cache.speechSave;
  if (cache !== data) return;
  if (admin) {
    const settings = await apiFetch<SpeechAdminSettings>('/api/speech/settings');
    if (cache === data) rememberSpeechAdmin(settings);
  } else {
    const voices = await apiFetch<SpeechVoices>('/api/speech/voices');
    if (cache === data) rememberSpeechVoices(voices);
  }
}

/** Known to have no AI voice: cards use the voice of the device. */
export function deviceVoiceOnly(): boolean {
  return (data.speechStatus ?? data.speechVoices)?.configured === false;
}

export function rememberSpeechVoices(voices: SpeechVoices) {
  data.speechVoices = voices;
}

export function rememberSpeechAdmin(settings: SpeechAdminSettings) {
  data.speechAdmin = settings;
  data.speechVoices = {
    configured: settings.hasKey,
    voice: settings.voice,
    voices: settings.voices,
    tag: settings.tag,
    sampleTag: settings.sampleTag,
  };
}

/** After sign-out, another user may sign in: forget this user's data. */
export function forgetSettings() {
  data = empty();
  pending = null;
}
