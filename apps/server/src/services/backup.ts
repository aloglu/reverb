import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface BackupResult {
  dir: string;
  databaseBytes: number;
  mediaFiles: number;
  /** Images the database names but the media folder does not have. */
  missingMedia: number;
  removedOld: string[];
}

function stamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/**
 * Make a backup folder with a consistent copy of the database and the image
 * files that it uses. It is safe while the server runs: VACUUM INTO writes a
 * complete, compact copy of the database as it is at one moment.
 * `keep`: when set, remove older backups so only this many stay.
 */
export function createBackup(
  sqlite: DatabaseSync,
  dataDir: string,
  targetRoot: string,
  opts: { keep?: number; now?: Date } = {},
): BackupResult {
  const root = path.resolve(targetRoot);
  fs.mkdirSync(root, { recursive: true });
  let dir = path.join(root, `reverb-backup-${stamp(opts.now ?? new Date())}`);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(root, `reverb-backup-${stamp(opts.now ?? new Date())}-${n}`);
  const partial = `${dir}.partial`;
  fs.mkdirSync(partial);

  try {
    const dbFile = path.join(partial, 'reverb.db');
    sqlite.prepare('VACUUM INTO ?').run(dbFile);

    // Copy the images that the copied database uses.
    const snapshot = new DatabaseSync(dbFile, { readOnly: true });
    let names: string[];
    try {
      names = (snapshot.prepare('SELECT id, ext FROM media').all() as { id: string; ext: string }[]).map(
        (m) => `${m.id}.${m.ext}`,
      );
    } finally {
      snapshot.close();
    }
    const fromMedia = path.join(dataDir, 'media');
    const toMedia = path.join(partial, 'media');
    fs.mkdirSync(toMedia);
    let mediaFiles = 0;
    let missingMedia = 0;
    for (const name of names) {
      try {
        fs.copyFileSync(path.join(fromMedia, name), path.join(toMedia, name));
        mediaFiles++;
      } catch {
        missingMedia++;
      }
    }

    // The folder gets its final name only when everything is in it.
    fs.renameSync(partial, dir);

    const removedOld: string[] = [];
    if (opts.keep && opts.keep > 0) {
      const all = fs
        .readdirSync(root)
        .filter((n) => /^reverb-backup-\d{8}-\d{6}(-\d+)?$/.test(n))
        .sort();
      for (const old of all.slice(0, Math.max(0, all.length - opts.keep))) {
        fs.rmSync(path.join(root, old), { recursive: true, force: true });
        removedOld.push(old);
      }
    }

    return { dir, databaseBytes: fs.statSync(path.join(dir, 'reverb.db')).size, mediaFiles, missingMedia, removedOld };
  } catch (err) {
    fs.rmSync(partial, { recursive: true, force: true });
    throw err;
  }
}
