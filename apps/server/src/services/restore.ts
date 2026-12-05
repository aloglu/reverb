import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import yauzl from 'yauzl';
import { openDatabase, RESTORE_FAILED_NOTE, SCHEMA_VERSION, type DatabaseHandle } from '../db/client.js';
import { inRestoreMode } from './restoreMode.js';
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  countData,
  createBackup,
  integrityCheck,
  type BackupCounts,
  type BackupManifest,
} from './backup.js';

/**
 * Restore in two steps, as other self-hosted apps do:
 *
 * 1. inspectBackup: unpack an uploaded file into a staging folder and check
 *    it. Nothing on the server changes. The admin sees what is in it.
 * 2. applyRestore: on the admin's confirmation, save a backup of the current
 *    data first (so the restore can be undone), then swap the files in. If
 *    the new database does not open, the old files go back.
 *
 * After a restore everyone signs in again. Saved AI keys stay on this server:
 * they are never in a backup.
 */

/** Free disk space that a restore leaves at least, for the server's own work. */
const SPARE_BYTES = 256 * 1024 ** 2;

/** Free disk space in the folder's file system. */
export function freeBytes(dir: string): number {
  const st = fs.statfsSync(dir);
  return st.bavail * st.bsize;
}

/** The size of the data now: the database and the images. A safety backup needs about this much. */
export function dataBytes(dataDir: string): number {
  let total = 0;
  for (const f of ['reverb.db', 'reverb.db-wal']) {
    const p = path.join(dataDir, f);
    if (fs.existsSync(p)) total += fs.statSync(p).size;
  }
  const media = path.join(dataDir, 'media');
  if (fs.existsSync(media)) for (const n of fs.readdirSync(media)) total += fs.statSync(path.join(media, n)).size;
  return total;
}

/**
 * There is no fixed size limit: a backup of any size that reverb made can
 * come back. The limit is the free disk space, which a restore needs for the
 * upload, the unpacked data and a safety backup of the current data.
 */
export function checkSpace(dataDir: string, needed: number) {
  if (freeBytes(dataDir) < needed + SPARE_BYTES) {
    throw new BackupFileError('There is not enough free disk space on the server for this restore.');
  }
}
/** A checked upload that is not restored goes after this time. */
const STAGING_TTL_MS = 60 * 60 * 1000;

const MEDIA_ENTRY = /^media\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

export class BackupFileError extends Error {}

export interface InspectResult {
  id: string;
  createdAt: string;
  appVersion: string;
  counts: BackupCounts;
  /** Images that the database names but the file does not have. */
  missingImages: number;
}

const stagingRoot = (dataDir: string) => path.join(dataDir, 'restore-staging');

/** A folder for one upload. The caller writes the uploaded file to `upload`. */
export function newStaging(dataDir: string): { id: string; dir: string; upload: string } {
  const root = stagingRoot(dataDir);
  fs.mkdirSync(root, { recursive: true });
  // Old uploads that were never restored go.
  for (const n of fs.readdirSync(root)) {
    const p = path.join(root, n);
    if (Date.now() - fs.statSync(p).mtimeMs > STAGING_TTL_MS) fs.rmSync(p, { recursive: true, force: true });
  }
  const id = crypto.randomUUID();
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  return { id, dir, upload: path.join(dir, 'upload.zip') };
}

function stagingDir(dataDir: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new BackupFileError('Unknown upload.');
  const dir = path.join(stagingRoot(dataDir), id);
  if (!fs.existsSync(dir)) throw new BackupFileError('The upload has expired. Upload the backup again.');
  return dir;
}

export function discardStaging(dataDir: string, id: string) {
  try {
    fs.rmSync(stagingDir(dataDir, id), { recursive: true, force: true });
  } catch {
    // Already gone.
  }
}

/**
 * A fault of the server (disk full, no permission, too many open files), not
 * of the file: it has a system error code. Zip and inflate faults (the file)
 * have no code, or a zlib code (Z_...).
 */
function isServerFault(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && !code.startsWith('Z_');
}

/**
 * Unpack the zip into `target`. Only the names a backup has are allowed.
 * yauzl reads the zip's table of contents (the central directory), which
 * has the true size and checksum of each file; each file is checked
 * against both, so a damaged file is found here, before any data changes.
 */
async function unpack(zipFile: string, target: string, reserve: number) {
  fs.mkdirSync(path.join(target, 'media'), { recursive: true });
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.openPromise(zipFile, { lazyEntries: true, strictFileNames: true });
  } catch (err) {
    if (isServerFault(err)) throw err;
    throw new BackupFileError('This is not a reverb backup: it is not a zip file.');
  }
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith('/')) continue; // a folder entry
      const name = entry.fileName;
      if (name !== 'manifest.json' && name !== 'reverb.db' && !MEDIA_ENTRY.test(name)) {
        throw new BackupFileError(`This is not a reverb backup: it has an unknown file (${name.slice(0, 60)}).`);
      }
      // The size in the table of contents: yauzl stops a file that is larger
      // than this, so the check holds. `reserve`: room for the safety backup.
      checkSpace(target, entry.uncompressedSize + reserve);
      let crc = 0;
      const sum = new Transform({
        transform(chunk: Buffer, _enc, done) {
          crc = zlib.crc32(chunk, crc);
          done(null, chunk);
        },
      });
      await pipeline(await zip.openReadStreamPromise(entry), sum, fs.createWriteStream(path.join(target, name)));
      if (crc !== entry.crc32) throw new BackupFileError('The backup file is damaged.');
    }
  } catch (err) {
    if (err instanceof BackupFileError || isServerFault(err)) throw err;
    throw new BackupFileError('The backup file is damaged.');
  } finally {
    zip.close();
  }
}

/** Step 1: unpack and check an uploaded backup. Nothing on the server changes. */
export async function inspectBackup(dataDir: string, id: string): Promise<InspectResult> {
  const dir = stagingDir(dataDir, id);
  const data = path.join(dir, 'data');
  fs.rmSync(data, { recursive: true, force: true });
  await unpack(path.join(dir, 'upload.zip'), data, dataBytes(dataDir));

  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(data, 'manifest.json'), 'utf8')) as BackupManifest;
  } catch {
    throw new BackupFileError('This is not a reverb backup: it has no manifest.');
  }
  if (manifest.format !== BACKUP_FORMAT) throw new BackupFileError('This is not a reverb backup.');
  if (manifest.formatVersion > BACKUP_FORMAT_VERSION || manifest.schemaVersion > SCHEMA_VERSION) {
    throw new BackupFileError(`This backup is from a newer reverb (${manifest.appVersion}). Update reverb first.`);
  }
  const dbFile = path.join(data, 'reverb.db');
  if (!fs.existsSync(dbFile)) throw new BackupFileError('The backup has no database.');

  let counts: BackupCounts;
  let imageNames: string[];
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
  } catch {
    throw new BackupFileError('The database in the backup is damaged.');
  }
  try {
    const check = (() => {
      try {
        return integrityCheck(db);
      } catch {
        return 'unreadable';
      }
    })();
    if (check !== 'ok') throw new BackupFileError('The database in the backup is damaged.');
    counts = countData(db);
    imageNames = (db.prepare('SELECT id, ext FROM media').all() as { id: string; ext: string }[]).map((m) => `${m.id}.${m.ext}`);
  } catch (err) {
    if (err instanceof BackupFileError) throw err;
    throw new BackupFileError('The database in the backup is not a reverb database.');
  } finally {
    db.close();
  }
  if (counts.members === 0) throw new BackupFileError('The backup has no members, so nobody could sign in.');
  const missingImages = imageNames.filter((n) => !fs.existsSync(path.join(data, 'media', n))).length;
  // The checked data stays; the upload itself is no longer needed.
  fs.rmSync(path.join(dir, 'upload.zip'), { force: true });
  fs.writeFileSync(path.join(dir, 'checked'), '');
  return { id, createdAt: manifest.createdAt, appVersion: manifest.appVersion, counts, missingImages };
}

/**
 * Step 2: replace the server's data with a checked backup.
 * Returns the name of the backup of the data as it was before.
 */
export async function applyRestore(
  handle: DatabaseHandle,
  dataDir: string,
  backupDir: string,
  id: string,
): Promise<{ safetyBackup: string }> {
  const dir = stagingDir(dataDir, id);
  if (!fs.existsSync(path.join(dir, 'checked'))) throw new BackupFileError('Check the backup before you restore it.');
  const data = path.join(dir, 'data');
  const stagedDb = path.join(data, 'reverb.db');

  // Prepare the restored database first, while members still study: current
  // schema, no old sessions, sign-in links or keys.
  const staged = openDatabase(stagedDb);
  try {
    staged.sqlite.exec('DELETE FROM sessions; DELETE FROM auth_tokens; DELETE FROM ai_keys;');
    staged.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    staged.close();
  }
  for (const ext of ['-wal', '-shm']) fs.rmSync(stagedDb + ext, { force: true });

  // Restore mode: other requests wait outside, and the running ones finish
  // first. So nothing changes between the safety backup and the swap.
  // Room for the safety backup on the backup disk (BACKUP_DIR can be another disk).
  fs.mkdirSync(backupDir, { recursive: true });
  checkSpace(backupDir, dataBytes(dataDir));

  return inRestoreMode(async () => {
    // The current data, saved first: this restore can be undone.
    const safety = await createBackup(handle, dataDir, backupDir, { kind: 'before-restore' });

    // This server's AI keys go into the restored database (a backup never has keys).
    const keys = handle.sqlite.prepare('SELECT * FROM ai_keys').all() as Record<string, string | number | null>[];
    const db = new DatabaseSync(stagedDb);
    try {
      const hasUser = db.prepare('SELECT 1 FROM users WHERE id = ?');
      const insert = db.prepare(
        'INSERT INTO ai_keys (id, scope, user_id, provider, model, encrypted_key, iv, auth_tag, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const k of keys) {
        if (k.scope === 'user' && !hasUser.get(k.user_id)) continue;
        insert.run(k.id, k.scope, k.user_id, k.provider, k.model, k.encrypted_key, k.iv, k.auth_tag, k.updated_at);
      }
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.close();
    }
    for (const ext of ['-wal', '-shm']) fs.rmSync(stagedDb + ext, { force: true });

    // Swap the files. The old ones wait in their own folder (not in staging,
    // which cleanup removes) until the new database opens. Each move is noted,
    // so an undo reverses only the moves that happened.
    const live = path.join(dataDir, 'reverb.db');
    const liveMedia = path.join(dataDir, 'media');
    const old = path.join(dataDir, `restore-old-${Date.now()}`);
    const moves: [from: string, to: string][] = [];
    const move = (from: string, to: string) => {
      if (!fs.existsSync(from)) return;
      fs.renameSync(from, to);
      moves.push([from, to]);
    };
    // The note goes first: if the process stops in the middle of the swap
    // (power failure, killed), reverb does not start with a half-swapped or
    // empty database. It goes when the swap ends one way or the other.
    const note = path.join(dataDir, RESTORE_FAILED_NOTE);
    fs.writeFileSync(note, failedNote(dataDir, old, safety.name));
    let undone = false;
    try {
      await handle.replaceFiles(
        () => {
          fs.mkdirSync(old, { recursive: true });
          for (const f of [live, `${live}-wal`, `${live}-shm`]) move(f, path.join(old, path.basename(f)));
          move(liveMedia, path.join(old, 'media'));
          move(stagedDb, live);
          move(path.join(data, 'media'), liveMedia);
        },
        () => {
          // The new database may have made -wal and -shm files: they belong to it.
          for (const ext of ['-wal', '-shm']) {
            if (!moves.some(([from]) => from === live + ext)) fs.rmSync(live + ext, { force: true });
          }
          for (const [from, to] of moves.reverse()) fs.renameSync(to, from);
          undone = true;
        },
      );
    } catch (err) {
      if (undone) {
        // The old files are back in place: reverb may start on them.
        fs.rmSync(note, { force: true });
        fs.rmSync(old, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
        if (!handle.isOpen()) console.error('Restore failed. The old data is back in place, but it did not open. Restart reverb.');
      } else {
        console.error(fs.readFileSync(note, 'utf8'));
      }
      throw err;
    }
    fs.rmSync(note, { force: true });
    fs.rmSync(old, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    return { safetyBackup: safety.name };
  });
}

/** What the note says: where the data from before the restore is, and how to put it back. */
function failedNote(dataDir: string, old: string, safetyBackup: string): string {
  return [
    'A restore did not end. reverb does not start while this file is here.',
    '',
    `The data from before the restore is in: ${old}`,
    `It is also in the backup ${safetyBackup}.`,
    '',
    `To go back to that data: delete reverb.db, reverb.db-wal, reverb.db-shm and the media folder in ${dataDir}.`,
    `Then move all files and folders from ${old} into ${dataDir}. Then delete this file and start reverb.`,
  ].join('\n');
}
