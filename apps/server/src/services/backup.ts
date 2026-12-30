import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import yazl from 'yazl';
import { SCHEMA_VERSION, type DatabaseHandle } from '../db/client.js';
import { CURRENT_VERSION } from '../routes/version.js';
import { mediaFileName } from '../routes/media.js';

/**
 * A reverb backup is one zip file:
 *
 *   manifest.json   what the backup is: format, versions, date and counts
 *   reverb.db       the database (SQLite)
 *   media/          the images that the cards use
 *
 * It holds all members, stacks, cards, study history, presets and images.
 * It does not hold saved AI keys, sign-in sessions or open invite and
 * recovery links: a backup file can travel to other places, and those are
 * secrets. Unzip it to see or use the data by hand.
 */
export const BACKUP_FORMAT = 'reverb-backup';
export const BACKUP_FORMAT_VERSION = 1;

/**
 * Three kinds of backup, told apart by the end of the file name:
 *   reverb-backup-20261205-031500-auto.zip            automatic
 *   reverb-backup-20261205-031500.zip                 made by hand (app or command)
 *   reverb-backup-20261205-031500-before-restore.zip  the data before a restore
 */
export type BackupKind = 'auto' | 'manual' | 'before-restore';
export const BACKUP_NAME = /^reverb-backup-\d{8}-\d{6}(-\d+)?(-auto|-before-restore)?\.zip$/;
/** Backups made before a restore: this many newest stay. Keep does not count them. */
export const KEEP_BEFORE_RESTORE = 3;

const SUFFIX: Record<BackupKind, string> = { auto: '-auto', manual: '', 'before-restore': '-before-restore' };

export interface BackupCounts {
  members: number;
  stacks: number;
  cards: number;
  answers: number;
  images: number;
  drafts: number;
  trashEvents: number;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  appVersion: string;
  schemaVersion: number;
  createdAt: string;
  counts: BackupCounts;
}

export interface BackupResult {
  file: string;
  name: string;
  bytes: number;
  counts: BackupCounts;
  /** Images the database names but the media folder does not have. */
  missingMedia: number;
  removedOld: string[];
}

export interface BackupInfo {
  name: string;
  kind: BackupKind;
  bytes: number;
  createdAt: number;
}

/**
 * One backup or restore at a time in this server: manual, automatic and
 * restore share this lock. Returns null, without running `fn`, when busy.
 */
let busy = false;
export async function runAlone<T>(fn: () => Promise<T>): Promise<T | null> {
  if (busy) return null;
  busy = true;
  try {
    return await fn();
  } finally {
    busy = false;
  }
}

function stamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/** The counts that a restore shows before it asks to go on. */
export function countData(db: DatabaseSync): BackupCounts {
  const n = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  // Inspect also accepts older archives. They predate Drafts or Trash.
  const optional = (table: string) => (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) ? n(table) : 0);
  return {
    members: n('users'),
    stacks: n('stacks'),
    cards: n('cards'),
    answers: n('review_logs'),
    images: n('media'),
    drafts: optional('ai_drafts'),
    trashEvents: optional('trash'),
  };
}

/** SQLite's own check of a database file: 'ok' when the file is sound. */
export function integrityCheck(db: DatabaseSync): string {
  const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
  return rows.map((r) => r.integrity_check).join('; ');
}

/** The backups in a folder, newest first. */
export function listBackups(backupDir: string): BackupInfo[] {
  if (!fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((n) => BACKUP_NAME.test(n))
    .map((name) => {
      const st = fs.statSync(path.join(backupDir, name));
      // The date is in the name (server time), so a copied file keeps it.
      const m = /^reverb-backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name)!;
      const createdAt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
      const kind: BackupKind = name.endsWith('-auto.zip') ? 'auto' : name.endsWith('-before-restore.zip') ? 'before-restore' : 'manual';
      return { name, kind, bytes: st.size, createdAt };
    })
    .sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
}

/** Folders that older reverb versions made: reverb-backup-20261204-031500/ (no zip). */
const OLD_FOLDER = /^reverb-backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(-\d+)?$/;
function oldFolders(root: string): { name: string; createdAt: number }[] {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && OLD_FOLDER.test(e.name))
    .map((e) => {
      const m = OLD_FOLDER.exec(e.name)!;
      return { name: e.name, createdAt: new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() };
    });
}

/**
 * Remove older backups.
 * - `keep` counts automatic and hand-made backups together, and the folders
 *   that older reverb versions made. The backup just made always stays, and
 *   so does the newest automatic backup: the schedule counts from it.
 * - Backups made before a restore are not counted by `keep`; the newest
 *   KEEP_BEFORE_RESTORE of them always stay.
 */
function prune(root: string, keep: number | undefined, justMade: string): string[] {
  const all = listBackups(root);
  const removed: string[] = [];
  if (keep && keep > 0) {
    // These always stay, and each takes one of the places.
    const kept = new Set([justMade, all.find((b) => b.kind === 'auto')?.name].filter((n): n is string => !!n));
    const counted = [...all.filter((b) => b.kind !== 'before-restore'), ...oldFolders(root)]
      .sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name))
      .filter((b) => !kept.has(b.name));
    const places = Math.max(0, keep - kept.size);
    for (const b of counted.slice(places)) {
      fs.rmSync(path.join(root, b.name), { recursive: true, force: true });
      removed.push(b.name);
    }
  }
  for (const b of all.filter((x) => x.kind === 'before-restore').slice(KEEP_BEFORE_RESTORE)) {
    fs.rmSync(path.join(root, b.name), { force: true });
    removed.push(b.name);
  }
  return removed;
}

/**
 * Make a backup file in `backupDir` while the server runs.
 *
 * 1. VACUUM INTO writes a complete copy of the database as it is at one
 *    moment (safe while people study). It waits until no write is open.
 * 2. The copy loses its secrets: AI keys, sessions and sign-in links.
 * 3. SQLite checks the copy (integrity_check). A copy that fails is not kept.
 * 4. The copy, the images it uses and a manifest go into one zip file. The
 *    file gets its final name only when it is complete.
 *
 * `keep`: remove older backups so only this many stay (see prune).
 */
export async function createBackup(
  handle: Pick<DatabaseHandle, 'sqlite' | 'exclusive'>,
  dataDir: string,
  backupDir: string,
  opts: { keep?: number; now?: Date; kind?: BackupKind } = {},
): Promise<BackupResult> {
  const root = path.resolve(backupDir);
  fs.mkdirSync(root, { recursive: true });
  // Leftovers of a backup that a crash stopped (a day old or more) go.
  const leftovers = [
    ...fs.readdirSync(root).filter((n) => n.endsWith('.zip.partial') || n.startsWith('.work-')).map((n) => path.join(root, n)),
    ...(fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : []).filter((n) => n.startsWith('.backup-work-')).map((n) => path.join(dataDir, n)),
  ];
  for (const p of leftovers) {
    if (Date.now() - fs.statSync(p).mtimeMs > 86_400_000) fs.rmSync(p, { recursive: true, force: true });
  }
  const now = opts.now ?? new Date();
  const base = `reverb-backup-${stamp(now)}`;
  const suffix = SUFFIX[opts.kind ?? 'manual'];
  // Claim a free name. 'wx' creates the file only if it does not exist, in
  // one step, so a backup in another process (the command) cannot take the
  // same name at the same moment.
  let name = '';
  for (let n = 1; !name; n++) {
    const candidate = n === 1 ? `${base}${suffix}.zip` : `${base}-${n}${suffix}.zip`;
    if (fs.existsSync(path.join(root, candidate))) continue;
    try {
      fs.closeSync(fs.openSync(path.join(root, `${candidate}.partial`), 'wx'));
      name = candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  const file = path.join(root, name);
  const partial = `${file}.partial`;
  // The work folder is in the data folder, on the same disk as the images, so
  // the images can be linked into it (see below).
  const work = path.join(dataDir, `.backup-work-${crypto.randomUUID()}`);
  let out: fs.WriteStream | null = null;

  try {
    fs.mkdirSync(path.join(work, 'media'), { recursive: true });
    const dbFile = path.join(work, 'reverb.db');
    await handle.exclusive(() => handle.sqlite.prepare('VACUUM INTO ?').run(dbFile));

    const copy = new DatabaseSync(dbFile);
    let counts: BackupCounts;
    let names: string[];
    try {
      copy.exec(
        "DELETE FROM push_queue; DELETE FROM push_devices; DELETE FROM ai_keys; DELETE FROM sessions; DELETE FROM receipts; DELETE FROM mcp_records WHERE kind NOT IN ('activity','blocked','policy'); UPDATE library_settings SET mcp=0; UPDATE read_only_links SET is_on=0; DELETE FROM auth_tokens;",
      );
      copy.exec('VACUUM;');
      const check = integrityCheck(copy);
      if (check !== 'ok') throw new Error(`The database copy failed its check: ${check}`);
      counts = countData(copy);
      // Only names that reverb makes: a row with another name is not a file in the media folder.
      names = (copy.prepare('SELECT id, ext FROM media').all() as { id: string; ext: string }[])
        .map(mediaFileName)
        .filter((n): n is string => n !== null);
    } finally {
      copy.close();
    }

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: CURRENT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      createdAt: now.toISOString(),
      counts,
    };

    // Each image the copy names is linked into the work folder now. A link is
    // a second name for the same file: it takes no space, and the file stays
    // even if a member deletes the card (or cleanup the image) meanwhile. An
    // image that is gone already counts as missing.
    let missingMedia = 0;
    const images: string[] = [];
    for (const n of names) {
      const src = path.join(dataDir, 'media', n);
      const dst = path.join(work, 'media', n);
      try {
        try {
          fs.linkSync(src, dst);
        } catch (err) {
          // The media folder on another disk (its own mount): copy the file.
          if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
          fs.copyFileSync(src, dst);
        }
        images.push(n);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        missingMedia++;
      }
    }

    const zip = new yazl.ZipFile();
    const output = fs.createWriteStream(partial);
    out = output;
    const done = new Promise<void>((resolve, reject) => {
      output.once('close', resolve);
      output.on('error', reject);
      // yazl reports a file it cannot read on the ZipFile itself.
      zip.on('error', reject);
      zip.outputStream.on('error', reject);
    });
    zip.outputStream.pipe(output);
    zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), 'manifest.json', { mtime: now });
    zip.addFile(dbFile, 'reverb.db', { mtime: now });
    // Images are compressed already: store them as they are.
    for (const n of images) zip.addFile(path.join(work, 'media', n), `media/${n}`, { compress: false });
    zip.end();
    await done;

    fs.renameSync(partial, file);
    const removedOld = prune(root, opts.keep, name);
    return { file, name, bytes: fs.statSync(file).size, counts, missingMedia, removedOld };
  } catch (err) {
    out?.destroy();
    fs.rmSync(partial, { force: true });
    throw err;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
