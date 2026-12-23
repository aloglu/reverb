import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseHandle } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { createBackup, listBackups, runAlone } from './backup.js';

/**
 * Automatic backups. The settings live in a small file in the data folder,
 * not in the database: a restore does not change how backups are made.
 *
 * Backups run at BACKUP_HOUR (server time, TZ), so they happen at night. A
 * backup is due when no automatic backup exists since the last such time
 * (daily), or since that time six days before (weekly). A server that was
 * off at that hour makes the backup soon after it starts; the next one is
 * again at BACKUP_HOUR. Backups made by hand do not move the schedule.
 */
export type BackupFrequency = 'off' | 'daily' | 'weekly';
export interface BackupSettings {
  frequency: BackupFrequency;
  keep: number;
}

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = { frequency: 'daily', keep: 7 };
export const KEEP_CHOICES = [3, 7, 14, 30];
const BACKUP_HOUR = 3;
const CHECK_EVERY_MS = 15 * 60 * 1000;

/**
 * The last automatic backup that failed, until one works again. Settings shows
 * it: nobody reads the server log until the backups are needed.
 */
export interface BackupFailure {
  at: number;
  reason: string;
}
let lastFailure: BackupFailure | null = null;
export const lastBackupFailure = (): BackupFailure | null => lastFailure;

function failureReason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC' || /disk is full/i.test(String(err))) return 'The disk is full.';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'reverb may not write to the backup folder.';
  return 'The server log says why.';
}

const settingsFile = (config: ServerConfig) => path.join(config.dataDir, 'backup-settings.json');

export function readBackupSettings(config: ServerConfig): BackupSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(config), 'utf8')) as Partial<BackupSettings>;
    const frequency = raw.frequency === 'off' || raw.frequency === 'weekly' || raw.frequency === 'daily' ? raw.frequency : DEFAULT_BACKUP_SETTINGS.frequency;
    const keep = KEEP_CHOICES.includes(Number(raw.keep)) ? Number(raw.keep) : DEFAULT_BACKUP_SETTINGS.keep;
    return { frequency, keep };
  } catch {
    return { ...DEFAULT_BACKUP_SETTINGS };
  }
}

export function writeBackupSettings(config: ServerConfig, settings: BackupSettings) {
  const file = settingsFile(config);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(settings, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/** Whether an automatic backup is due now. `newest`: the newest automatic backup. Exported for tests. */
export function backupDue(settings: BackupSettings, newest: number | null, now: Date): boolean {
  if (settings.frequency === 'off') return false;
  if (newest === null) return true;
  // The last BACKUP_HOUR that has passed: today's, or else yesterday's.
  const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate(), BACKUP_HOUR);
  if (slot.getTime() > now.getTime()) slot.setDate(slot.getDate() - 1);
  if (settings.frequency === 'weekly') slot.setDate(slot.getDate() - 6);
  return newest < slot.getTime();
}

/** Make a backup now if one is due. Returns its name, or null. */
export async function runScheduledBackup(handle: DatabaseHandle, config: ServerConfig, now = new Date()): Promise<string | null> {
  const settings = readBackupSettings(config);
  // A backup or restore that runs now goes first; the next check tries again.
  let result: Awaited<ReturnType<typeof createBackup>> | null;
  try {
    // Reading the backup folder can fail too (a disk that is not there).
    const newest = listBackups(config.backupDir).find((b) => b.kind === 'auto')?.createdAt ?? null;
    if (!backupDue(settings, newest, now)) return null;
    result = await runAlone(() => createBackup(handle, config.dataDir, config.backupDir, { keep: settings.keep, now, kind: 'auto' }));
  } catch (err) {
    lastFailure = { at: now.getTime(), reason: failureReason(err) };
    throw err;
  }
  if (!result) return null;
  lastFailure = null;
  console.log(`Automatic backup saved: ${result.file}`);
  return result.name;
}

export function scheduleBackups(handle: DatabaseHandle, config: ServerConfig): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    runScheduledBackup(handle, config)
      .catch((err) => console.error('Automatic backup failed:', err))
      .finally(() => {
        running = false;
      });
  };
  const first = setTimeout(tick, 60 * 1000);
  const timer = setInterval(tick, CHECK_EVERY_MS);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
