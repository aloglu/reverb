import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../db/client.js';
import { cards, media, stacks, users } from '../db/schema.js';
import { createInitialFsrsFields } from './fsrs.js';
import { createBackup } from './backup.js';

test('backup copies the database and its images, and keeps only the newest N', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-bk-'));
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await handle.db.insert(users).values({ id: 'u1', displayName: 'U', role: 'admin', preferencesJson: '{}', aiAccessMode: 'off', createdAt: 1 });
    await handle.db.insert(stacks).values({ id: 's1', userId: 'u1', name: 'S', createdAt: 1, updatedAt: 1 });
    fs.mkdirSync(path.join(dataDir, 'media'));
    for (const id of ['med_a', 'med_gone']) {
      await handle.db.insert(media).values({ id, userId: 'u1', mimeType: 'image/png', ext: 'png', sizeBytes: 3, createdAt: 1 });
    }
    fs.writeFileSync(path.join(dataDir, 'media', 'med_a.png'), 'png');
    for (let i = 0; i < 50; i++) {
      await handle.db.insert(cards).values({
        id: `c${i}`, stackId: 's1', userId: 'u1', front: `Q${i}`, frontImageId: i === 0 ? 'med_a' : null,
        ...createInitialFsrsFields(1), createdAt: 1, updatedAt: 1,
      });
    }
    // The running server holds an open write transaction on its own connection.
    // The backup command uses a second connection, as `reverb backup` does.
    handle.sqlite.exec("BEGIN IMMEDIATE; INSERT INTO stacks (id, user_id, name, created_at, updated_at) VALUES ('s_half', 'u1', 'H', 1, 1);");
    const cli = openDatabase(path.join(dataDir, 'reverb.db'));
    const root = path.join(dataDir, 'backups');
    let r;
    try {
      r = createBackup(cli.sqlite, dataDir, root, { now: new Date(2026, 11, 4, 10, 0, 0) });
    } finally {
      handle.sqlite.exec('ROLLBACK;');
    }
    assert.equal(path.basename(r.dir), 'reverb-backup-20261204-100000');
    assert.deepEqual([r.mediaFiles, r.missingMedia], [1, 1]);

    const copy = new DatabaseSync(path.join(r.dir, 'reverb.db'), { readOnly: true });
    const n = (sql: string) => (copy.prepare(sql).get() as { n: number }).n;
    assert.equal(n('SELECT count(*) AS n FROM cards'), 50);
    assert.equal(n("SELECT count(*) AS n FROM stacks WHERE id = 's_half'"), 0);
    assert.equal((copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    copy.close();
    assert.equal(fs.readFileSync(path.join(r.dir, 'media', 'med_a.png'), 'utf8'), 'png');

    // Two more backups with --keep 2: the oldest goes.
    createBackup(cli.sqlite, dataDir, root, { now: new Date(2026, 11, 5, 10, 0, 0) });
    const third = createBackup(cli.sqlite, dataDir, root, { now: new Date(2026, 11, 6, 10, 0, 0), keep: 2 });
    cli.close();
    assert.deepEqual(third.removedOld, ['reverb-backup-20261204-100000']);
    assert.deepEqual(fs.readdirSync(root).sort(), ['reverb-backup-20261205-100000', 'reverb-backup-20261206-100000']);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
