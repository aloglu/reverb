import fs from 'node:fs';
import { defaultPolicy } from '@reverb/shared';
import { accountPolicy, put } from '../mcp/store.js';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { eq } from 'drizzle-orm';
import { openDatabase, SCHEMA_VERSION, type DatabaseHandle } from '../db/client.js';
import { aiKeys, cards, media, sessions, stacks, users } from '../db/schema.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { createInitialFsrsFields } from './fsrs.js';
import { createBackup, KEEP_BEFORE_RESTORE, listBackups, runAlone } from './backup.js';
import { applyRestore, freeBytes, inspectBackup, newStaging } from './restore.js';
import { inRestoreMode, isRestoring, restoreGate, RestoreBusyError } from './restoreMode.js';
import { Hono } from 'hono';
import { backupDue, runScheduledBackup } from './backupSchedule.js';

async function seed(handle: DatabaseHandle, dataDir: string) {
  await handle.db.insert(users).values([
    { id: 'u1', displayName: 'Admin', role: 'admin', preferencesJson: '{}', aiAccessMode: 'byok', createdAt: 1 },
    { id: 'u2', displayName: 'Member', role: 'member', preferencesJson: '{}', aiAccessMode: 'off', createdAt: 1 },
  ]);
  await handle.db.insert(stacks).values({ id: 's1', userId: 'u1', name: 'S', createdAt: 1, updatedAt: 1 });
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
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
  await handle.db.insert(aiKeys).values([
    {
      id: 'k1', scope: 'user', userId: 'u1', provider: 'openai', model: 'm', encryptedKey: 'SECRET', iv: 'iv', authTag: 'tag', updatedAt: 1,
    },
    {
      id: 'tts_openrouter', scope: 'server', userId: null, provider: 'openrouter', model: 'google/gemini-3.8-flash-lite-tts', encryptedKey: 'TTS_SECRET', iv: 'iv2', authTag: 'tag2', updatedAt: 2,
    },
  ]);
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-bk-'));
}

test('a backup is one zip file: a checked database copy without secrets, its images and a manifest', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', DATA_DIR: dataDir });
    await createSession(handle.db, cfg, 'u1');
    const policy = { revision: 3, rights: { ...defaultPolicy.rights, library: 'off' } };
    await put(handle.db, 'policy', 'u1', policy, 'u1');
    handle.sqlite.exec(`UPDATE library_settings SET mcp=1;
      INSERT INTO push_devices(id,session_id,subscription,settings) SELECT 'device',id,'SENSITIVE','{}' FROM sessions;
      INSERT INTO push_queue VALUES('device','study','test',1,1);
      INSERT INTO mcp_records(kind,id,value,expires_at) VALUES ('access','access','SENSITIVE',9999999999999),('pending','one','SENSITIVE',9999999999999),('connection','id','{}',9999999999999);`);
    // The running server holds an open write transaction on its own connection.
    // The backup command uses a second connection, as `reverb backup` does.
    handle.sqlite.exec("BEGIN IMMEDIATE; INSERT INTO stacks (id, user_id, name, created_at, updated_at) VALUES ('s_half', 'u1', 'H', 1, 1);");
    const cli = openDatabase(path.join(dataDir, 'reverb.db'));
    const root = path.join(dataDir, 'backups');
    let r;
    try {
      r = await createBackup(cli, dataDir, root, { now: new Date(2026, 11, 4, 10, 0, 0) });
    } finally {
      handle.sqlite.exec('ROLLBACK;');
    }
    assert.equal(r.name, 'reverb-backup-20261204-100000.zip');
    assert.equal(r.missingMedia, 1);
    assert.deepEqual(r.counts, { members: 2, stacks: 1, cards: 50, answers: 0, images: 2, drafts: 0, trashEvents: 0 });

    const files = unzipSync(fs.readFileSync(r.file));
    assert.deepEqual(Object.keys(files).sort(), ['manifest.json', 'media/med_a.png', 'reverb.db']);
    const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
    assert.equal(manifest.format, 'reverb-backup');
    assert.equal(manifest.schemaVersion, SCHEMA_VERSION);

    const copyFile = path.join(dataDir, 'copy.db');
    fs.writeFileSync(copyFile, files['reverb.db']);
    const copy = new DatabaseSync(copyFile, { readOnly: true });
    const n = (sql: string) => (copy.prepare(sql).get() as { n: number }).n;
    assert.equal(n('SELECT count(*) AS n FROM cards'), 50);
    assert.equal(n("SELECT count(*) AS n FROM stacks WHERE id = 's_half'"), 0, 'an open transaction is not in the copy');
    assert.equal(n('SELECT count(*) AS n FROM ai_keys'), 0, 'AI keys are not in a backup');
    assert.equal(n('SELECT count(*) AS n FROM push_devices'), 0);
    assert.equal(n('SELECT count(*) AS n FROM push_queue'), 0);
    assert.equal(n('SELECT count(*) AS n FROM sessions'), 0, 'sessions are not in a backup');
    assert.equal(n('SELECT count(*) AS n FROM mcp_records'), 1);
    const saved = copy.prepare("SELECT value FROM mcp_records WHERE kind='policy' AND id='u1'").get();
    assert.deepEqual(JSON.parse(String(saved?.value)), policy);
    assert.equal(n('SELECT mcp n FROM library_settings'), 0);
    assert.equal(handle.sqlite.prepare('SELECT mcp FROM library_settings').get()!.mcp, 1);
    assert.equal(Buffer.from(files['reverb.db']).includes('SENSITIVE'), false);
    copy.close();
    // The live database keeps its keys and sessions.
    assert.equal((await handle.db.select().from(aiKeys)).length, 2);
    assert.equal((await handle.db.select().from(sessions)).length, 1);

    // Two more backups with keep 2: the oldest goes.
    await createBackup(cli, dataDir, root, { now: new Date(2026, 11, 5, 10, 0, 0) });
    const third = await createBackup(cli, dataDir, root, { now: new Date(2026, 11, 6, 10, 0, 0), keep: 2 });
    cli.close();
    assert.deepEqual(third.removedOld, ['reverb-backup-20261204-100000.zip']);
    assert.deepEqual(listBackups(root).map((b) => b.name), ['reverb-backup-20261206-100000.zip', 'reverb-backup-20261205-100000.zip']);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('restore: check, then replace all data; a safety backup first; everyone signs in again; AI keys stay', async () => {
  const dataDir = tempDir();
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir });
  const handle = openDatabase(cfg.dbPath);
  try {
    await seed(handle, dataDir);
    const app = createApp(cfg, handle);
    const admin = await createSession(handle.db, cfg, 'u1');
    const member = await createSession(handle.db, cfg, 'u2');
    const as = (s: { rawToken: string }, init: RequestInit = {}) => ({
      ...init,
      headers: { ...(init.headers as Record<string, string>), cookie: `${SESSION_COOKIE_NAME}=${s.rawToken}` },
    });

    assert.equal((await app.request('/api/backups', as(member))).status, 403, 'members cannot see backups');

    await handle.db.update(users).set({ preferencesJson: '{"speechVoice":"Puck"}' }).where(eq(users.id, 'u2'));
    const permissions = { revision: 4, rights: { ...defaultPolicy.rights, create: 'off' } };
    await put(handle.db, 'policy', 'u2', permissions, 'u2');
    const made = (await (await app.request('/api/backups', as(admin, { method: 'POST' }))).json()) as { name: string };
    const download = await app.request(`/api/backups/${made.name}`, as(admin));
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/zip');
    const zipBytes = new Uint8Array(await download.arrayBuffer());

    // The data changes after the backup.
    await handle.db.update(users).set({ preferencesJson: '{}' }).where(eq(users.id, 'u2'));
    await put(handle.db, 'policy', 'u2', { ...defaultPolicy, revision: 5 }, 'u2');
    await handle.db.insert(stacks).values({ id: 's2', userId: 'u1', name: 'New', createdAt: 2, updatedAt: 2 });
    await handle.db.delete(cards).where(eq(cards.id, 'c1'));
    fs.writeFileSync(path.join(dataDir, 'media', 'med_new.png'), 'new');

    const inspect = await app.request('/api/backups/inspect', as(admin, { method: 'POST', body: Buffer.from(zipBytes) }));
    assert.equal(inspect.status, 200);
    const summary = (await inspect.json()) as { id: string; counts: { stacks: number; cards: number }; missingImages: number };
    assert.deepEqual([summary.counts.stacks, summary.counts.cards, summary.missingImages], [1, 50, 1]);
    // A check changes nothing.
    assert.equal((await handle.db.select().from(stacks)).length, 2);

    const restore = await app.request(`/api/backups/restore/${summary.id}`, as(admin, { method: 'POST' }));
    assert.equal(restore.status, 200);
    const { safetyBackup } = (await restore.json()) as { safetyBackup: string };
    assert.match(safetyBackup, /-before-restore\.zip$/);

    // The data is as it was, on the same handle (the server did not restart).
    assert.deepEqual(await accountPolicy(handle.db, 'u2'), permissions);
    const [restoredMember] = await handle.db.select().from(users).where(eq(users.id, 'u2'));
    assert.equal(JSON.parse(restoredMember.preferencesJson).speechVoice, 'Puck');
    assert.equal((await handle.db.select().from(stacks)).length, 1);
    assert.equal((await handle.db.select().from(cards)).length, 50);
    assert.equal(fs.existsSync(path.join(dataDir, 'media', 'med_a.png')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'media', 'med_new.png')), false);
    // Everyone signs in again; this server's AI keys (including speech model) are still there.
    assert.equal((await app.request('/api/stacks', as(admin))).status, 401);
    const keptKeys = await handle.db.select().from(aiKeys);
    assert.equal(keptKeys.length, 2);
    const ttsKey = keptKeys.find((k) => k.id === 'tts_openrouter');
    assert.equal(ttsKey?.model, 'google/gemini-3.8-flash-lite-tts');
    // The data from before the restore is in the safety backup.
    const safety = unzipSync(fs.readFileSync(path.join(cfg.backupDir, safetyBackup)));
    fs.writeFileSync(path.join(dataDir, 'safety.db'), safety['reverb.db']);
    const s = new DatabaseSync(path.join(dataDir, 'safety.db'), { readOnly: true });
    assert.equal((s.prepare('SELECT count(*) AS n FROM stacks').get() as { n: number }).n, 2);
    s.close();
    assert.equal(fs.readdirSync(path.join(dataDir, 'restore-staging')).length, 0, 'the staging folder is cleared');
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('restore refuses files that are not a sound reverb backup, and changes nothing', async () => {
  const dataDir = tempDir();
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir });
  const handle = openDatabase(cfg.dbPath);
  try {
    await seed(handle, dataDir);
    const app = createApp(cfg, handle);
    const admin = await createSession(handle.db, cfg, 'u1');
    const send = async (body: Uint8Array) => {
      const res = await app.request('/api/backups/inspect', {
        method: 'POST',
        body: Buffer.from(body),
        headers: { cookie: `${SESSION_COOKIE_NAME}=${admin.rawToken}` },
      });
      return { status: res.status, error: ((await res.json()) as { error?: string }).error ?? '' };
    };
    const manifest = (schemaVersion: number) =>
      strToU8(JSON.stringify({ format: 'reverb-backup', formatVersion: 1, appVersion: '9.9.9', schemaVersion, createdAt: '', counts: {} }));

    let r = await send(strToU8('not a zip at all'));
    assert.equal(r.status, 400);
    r = await send(zipSync({ '../escape.txt': strToU8('x'), 'manifest.json': manifest(SCHEMA_VERSION) }));
    assert.equal(r.status, 400);
    assert.match(r.error, /unknown file|damaged/);
    r = await send(zipSync({ 'notes/readme.txt': strToU8('x'), 'manifest.json': manifest(SCHEMA_VERSION) }));
    assert.match(r.error, /unknown file/);
    assert.equal(fs.existsSync(path.join(dataDir, '..', 'escape.txt')), false);
    r = await send(zipSync({ 'manifest.json': manifest(SCHEMA_VERSION + 1), 'reverb.db': strToU8('x') }));
    assert.match(r.error, /newer reverb/);
    r = await send(zipSync({ 'manifest.json': manifest(SCHEMA_VERSION), 'reverb.db': strToU8('this is not a database') }));
    assert.match(r.error, /damaged|not a reverb database/);
    assert.equal((await handle.db.select().from(cards)).length, 50, 'nothing changed');
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('automatic backups stay at 3 AM: daily, weekly, after a late start; never when off', () => {
  const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m, 0).getTime();
  const due = (frequency: 'daily' | 'weekly' | 'off', newest: number | null, now: number) =>
    backupDue({ frequency, keep: 7 }, newest, new Date(now));
  assert.equal(due('daily', null, at(5, 14)), true, 'no backup yet: make one now');
  // The server started at 2 PM: the next backups are at 3 AM, not one hour earlier each day.
  assert.equal(due('daily', at(5, 14, 1), at(5, 23)), false);
  assert.equal(due('daily', at(5, 14, 1), at(6, 2, 59)), false, 'before 3 AM');
  assert.equal(due('daily', at(5, 14, 1), at(6, 3)), true, 'at 3 AM');
  assert.equal(due('daily', at(6, 3, 5), at(6, 14)), false, 'made today');
  assert.equal(due('daily', at(6, 3, 5), at(7, 3)), true, 'next night');
  assert.equal(due('weekly', at(1, 3, 5), at(7, 4)), false, 'six days later');
  assert.equal(due('weekly', at(1, 3, 5), at(8, 2)), false);
  assert.equal(due('weekly', at(1, 3, 5), at(8, 3)), true, 'one week later at 3 AM');
  assert.equal(due('off', null, at(5, 4)), false);
});

test('a backup waits for an open write, and every file comes back whole', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    // An image with the bytes of a zip marker inside: a streaming reader cut such a file short.
    const img = Buffer.alloc(40_000, 7);
    img.write('PK\x07\x08', 1000, 'latin1');
    img.write('PK\x03\x04', 20_000, 'latin1');
    fs.writeFileSync(path.join(dataDir, 'media', 'med_a.png'), img);

    // A member's write is open across an await while the backup starts.
    let release!: () => void;
    const write = handle.transaction(async () => {
      await handle.db.insert(stacks).values({ id: 's_mid', userId: 'u1', name: 'Mid', createdAt: 1, updatedAt: 1 });
      await new Promise<void>((r) => (release = r));
    });
    await new Promise((r) => setTimeout(r, 10));
    const backup = createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    await new Promise((r) => setTimeout(r, 10));
    release();
    await write;
    const r = await backup;

    const staging = newStaging(dataDir);
    fs.copyFileSync(r.file, staging.upload);
    const checked = await inspectBackup(dataDir, staging.id);
    assert.equal(checked.counts.stacks, 2, 'the finished write is in the backup');
    assert.deepEqual(fs.readFileSync(path.join(staging.dir, 'data', 'media', 'med_a.png')), img);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Keep never removes the backups made before a restore; the newest few of those stay', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    const root = path.join(dataDir, 'backups');
    for (let d = 1; d <= KEEP_BEFORE_RESTORE + 1; d++) {
      await createBackup(handle, dataDir, root, { now: new Date(2026, 11, d, 12), kind: 'before-restore' });
    }
    for (let d = 10; d <= 14; d++) {
      await createBackup(handle, dataDir, root, { now: new Date(2026, 11, d, 3), kind: 'auto', keep: 3 });
    }
    await createBackup(handle, dataDir, root, { now: new Date(2026, 11, 14, 9), keep: 3 });
    const kinds = listBackups(root).map((b) => `${b.kind} ${new Date(b.createdAt).getDate()}`);
    assert.deepEqual(kinds, ['manual 14', 'auto 14', 'auto 13', 'before-restore 4', 'before-restore 3', 'before-restore 2']);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a restore whose database does not open puts the old files back', async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, 'reverb.db');
  const handle = openDatabase(dbPath);
  try {
    await seed(handle, dataDir);
    const aside = path.join(dataDir, 'aside.db');
    await assert.rejects(
      handle.replaceFiles(
        () => {
          fs.renameSync(dbPath, aside);
          for (const ext of ['-wal', '-shm']) fs.rmSync(dbPath + ext, { force: true });
          fs.writeFileSync(dbPath, 'this is not a database, it is longer than one hundred bytes so SQLite reads its header and fails at once.');
        },
        () => {
          fs.rmSync(dbPath, { force: true });
          fs.renameSync(aside, dbPath);
        },
      ),
    );
    assert.equal((await handle.db.select().from(cards)).length, 50, 'the old database is back and open');
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('one backup or restore at a time: the others wait their turn or get "busy"', async () => {
  const dataDir = tempDir();
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir });
  const handle = openDatabase(cfg.dbPath);
  try {
    await seed(handle, dataDir);
    const app = createApp(cfg, handle);
    const admin = await createSession(handle.db, cfg, 'u1');
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${admin.rawToken}` };
    let release!: () => void;
    const held = runAlone(() => new Promise<void>((r) => (release = r)));
    assert.equal((await app.request('/api/backups', { method: 'POST', headers })).status, 409);
    assert.equal((await app.request('/api/backups/inspect/00000000-0000-0000-0000-000000000000', { method: 'DELETE', headers })).status, 409);
    const sched = await runScheduledBackup(handle, cfg);
    assert.equal(sched, null, 'the automatic backup waits for the next check');
    release();
    await held;
    assert.equal((await app.request('/api/backups', { method: 'POST', headers })).status, 200);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Keep: manual backups never push out the newest automatic one; old folder backups count too', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    const root = path.join(dataDir, 'backups');
    // Two folders from an older reverb version.
    for (const n of ['reverb-backup-20261101-031500', 'reverb-backup-20261102-031500']) fs.mkdirSync(path.join(root, n, 'media'), { recursive: true });
    await createBackup(handle, dataDir, root, { now: new Date(2026, 11, 5, 3), kind: 'auto', keep: 3 });
    for (const h of [10, 11, 12]) await createBackup(handle, dataDir, root, { now: new Date(2026, 11, 5, h), keep: 3 });
    assert.deepEqual(
      listBackups(root).map((b) => `${b.kind} ${new Date(b.createdAt).getHours()}`),
      ['manual 12', 'manual 11', 'auto 3'],
    );
    assert.deepEqual(fs.readdirSync(root).filter((n) => !n.endsWith('.zip')), [], 'the old folders are gone');
    // --keep 1: the new backup stays, and so does the newest automatic one.
    await createBackup(handle, dataDir, root, { now: new Date(2026, 11, 5, 13), keep: 1 });
    assert.deepEqual(listBackups(root).map((b) => b.kind), ['manual', 'auto']);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a name that another process claimed is not used twice', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    const root = path.join(dataDir, 'backups');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'reverb-backup-20261205-100000.zip.partial'), 'the command writes this one');
    const r = await createBackup(handle, dataDir, root, { now: new Date(2026, 11, 5, 10) });
    assert.equal(r.name, 'reverb-backup-20261205-100000-2.zip');
    assert.equal(fs.readFileSync(path.join(root, 'reverb-backup-20261205-100000.zip.partial'), 'utf8'), 'the command writes this one');
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('restore mode: running requests finish first, new requests get 503, and a request that does not finish stops the restore', async () => {
  const app = new Hono();
  app.use('/api/*', restoreGate);
  let finish!: () => void;
  app.get('/api/slow', async (c) => {
    await new Promise<void>((r) => (finish = r));
    return c.json({ ok: true });
  });
  app.get('/api/fast', (c) => c.json({ ok: true }));

  const slow = app.request('/api/slow');
  await new Promise((r) => setTimeout(r, 5));
  const order: string[] = [];
  const restore = inRestoreMode(async () => {
    order.push('restore');
  });
  assert.equal((await app.request('/api/fast')).status, 503, 'a new request waits outside');
  order.push('slow ends');
  finish();
  assert.equal((await slow).status, 200);
  await restore;
  assert.deepEqual(order, ['slow ends', 'restore']);
  assert.equal((await app.request('/api/fast')).status, 200, 'restore mode ends');

  const stuck = app.request('/api/slow');
  await new Promise((r) => setTimeout(r, 5));
  await assert.rejects(inRestoreMode(async () => 'never', 30), RestoreBusyError);
  assert.equal(isRestoring(), false);
  finish();
  await stuck;
});

test('a failed restore whose old data does not open keeps the old files, and reverb then refuses to start', async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, 'reverb.db');
  const handle = openDatabase(dbPath);
  try {
    await seed(handle, dataDir);
    const backup = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    const staging = newStaging(dataDir);
    fs.copyFileSync(backup.file, staging.upload);
    await inspectBackup(dataDir, staging.id);
    // A swap after which nothing opens: the disk fails.
    let noteDuringSwap = false;
    const broken: DatabaseHandle = {
      get sqlite() {
        return handle.sqlite;
      },
      db: handle.db,
      transaction: handle.transaction,
      exclusive: handle.exclusive,
      close: handle.close,
      isOpen: () => false,
      replaceFiles: async (swap) => {
        handle.close();
        // The note is there before the first move: a stop now cannot start an empty database.
        noteDuringSwap = fs.existsSync(path.join(dataDir, 'RESTORE-FAILED.txt'));
        swap();
        throw new Error('disk failure');
      },
    };
    await assert.rejects(applyRestore(broken, dataDir, path.join(dataDir, 'backups'), staging.id), /disk failure/);
    assert.equal(noteDuringSwap, true);
    const kept = fs.readdirSync(dataDir).find((n) => n.startsWith('restore-old-'));
    assert.ok(kept, 'the old files have their own folder');
    assert.ok(fs.existsSync(path.join(dataDir, kept!, 'reverb.db')));
    const keptMedia = fs.readdirSync(path.join(dataDir, 'media')).find((n) => n.startsWith('.restore-old-'));
    assert.ok(keptMedia && fs.existsSync(path.join(dataDir, 'media', keptMedia, 'med_a.png')), 'the old images wait in the media folder');
    assert.ok(fs.existsSync(path.join(dataDir, 'RESTORE-FAILED.txt')));
    assert.throws(() => openDatabase(dbPath), /does not start/);
    assert.doesNotThrow(() => handle.close(), 'a second close does nothing');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an upload larger than the free disk space is refused before it is saved', async () => {
  const dataDir = tempDir();
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir });
  const handle = openDatabase(cfg.dbPath);
  try {
    await seed(handle, dataDir);
    const app = createApp(cfg, handle);
    const admin = await createSession(handle.db, cfg, 'u1');
    const huge = String(freeBytes(dataDir) + 1);
    const res = await app.request('/api/backups/inspect', {
      method: 'POST',
      body: Buffer.from('x'),
      headers: { cookie: `${SESSION_COOKIE_NAME}=${admin.rawToken}`, 'content-length': huge },
    });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /not enough free disk space/);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a restore whose undo put the old files back leaves no note and no extra folder', async () => {
  const dataDir = tempDir();
  const dbPath = path.join(dataDir, 'reverb.db');
  const handle = openDatabase(dbPath);
  try {
    await seed(handle, dataDir);
    const backup = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    const staging = newStaging(dataDir);
    fs.copyFileSync(backup.file, staging.upload);
    await inspectBackup(dataDir, staging.id);
    const undoing: DatabaseHandle = {
      get sqlite() {
        return handle.sqlite;
      },
      db: handle.db,
      transaction: handle.transaction,
      exclusive: handle.exclusive,
      close: handle.close,
      isOpen: () => false,
      replaceFiles: async (swap, undo) => {
        handle.close();
        swap();
        undo();
        throw new Error('the old database did not open at once');
      },
    };
    await assert.rejects(applyRestore(undoing, dataDir, path.join(dataDir, 'backups'), staging.id));
    assert.equal(fs.existsSync(path.join(dataDir, 'RESTORE-FAILED.txt')), false);
    assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.startsWith('restore-old-')), []);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'media')).filter((n) => n.startsWith('.restore-')), [], 'no folders left in media');
    const again = openDatabase(dbPath);
    assert.equal((await again.db.select().from(cards)).length, 50, 'the old data is in place and opens');
    assert.ok(fs.existsSync(path.join(dataDir, 'media', 'med_a.png')), 'the old images are back in place');
    again.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an image deleted while the zip is written does not stop the backup or the server', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  const realLink = fs.linkSync;
  try {
    await seed(handle, dataDir);
    // A member deletes the card the moment after its image is linked, before the zip reads it.
    fs.linkSync = ((src: fs.PathLike, dst: fs.PathLike) => {
      realLink(src, dst);
      fs.unlinkSync(src);
    }) as typeof fs.linkSync;
    const r = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    fs.linkSync = realLink;
    const staging = newStaging(dataDir);
    fs.copyFileSync(r.file, staging.upload);
    const checked = await inspectBackup(dataDir, staging.id);
    assert.equal(checked.missingImages, 1, 'only med_gone, which was never there');
    assert.equal(fs.readFileSync(path.join(staging.dir, 'data', 'media', 'med_a.png'), 'utf8'), 'png');
    assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.startsWith('.backup-work-')), [], 'the work folder is gone');
  } finally {
    fs.linkSync = realLink;
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a restore stops the AI runs first, so it does not wait long for a request that asks the AI model', async () => {
  const app = new Hono();
  app.use('/api/*', restoreGate);
  let stopRun!: () => void;
  app.post('/api/ai/rewrite', async (c) => {
    await new Promise<void>((r) => (stopRun = r));
    return c.json({ ok: true });
  });
  const ai = app.request('/api/ai/rewrite', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 5));
  const stop = async () => {
    stopRun();
    return true;
  };
  assert.equal(await inRestoreMode(async () => 'restored', 50, stop), 'restored');
  assert.equal((await ai).status, 200);
});

test('a backup with an image name that points outside the media folder is refused', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    await handle.db
      .insert(media)
      .values({ id: 'med_x', userId: 'u1', mimeType: 'text/plain', ext: 'x/../../../etc/passwd', sizeBytes: 1, createdAt: 1 });
    // The backup itself works: it only skips the bad name.
    const backup = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    const staging = newStaging(dataDir);
    fs.copyFileSync(backup.file, staging.upload);
    await assert.rejects(inspectBackup(dataDir, staging.id), /an image that reverb did not make/);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the health check says "restoring" during a restore, not a database error', async () => {
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
  const handle = openDatabase(':memory:');
  try {
    const app = createApp(cfg, handle);
    const during = await inRestoreMode(async () => {
      // As in the swap: the database is closed for a moment.
      handle.close();
      const res = await app.request('/api/health');
      return { status: res.status, body: await res.json() };
    });
    assert.equal(during.status, 200);
    assert.deepEqual(during.body, { status: 'restoring', db: 'restoring' });
  } finally {
    handle.close();
  }
});

test('a restore moves only image files: other entries of the media folder stay, and no temporary folder is left', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    const backup = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    // As on a disk of its own: lost+found, and a file that is not an image.
    fs.mkdirSync(path.join(dataDir, 'media', 'lost+found'));
    fs.writeFileSync(path.join(dataDir, 'media', 'notes.txt'), 'keep');
    // A folder that a restore stopped long ago left behind.
    fs.mkdirSync(path.join(dataDir, 'media', '.restore-new-1'));
    const staging = newStaging(dataDir);
    fs.copyFileSync(backup.file, staging.upload);
    await inspectBackup(dataDir, staging.id);
    await applyRestore(handle, dataDir, path.join(dataDir, 'backups'), staging.id);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'media')).sort(), ['lost+found', 'med_a.png', 'notes.txt']);
    assert.equal(fs.readFileSync(path.join(dataDir, 'media', 'notes.txt'), 'utf8'), 'keep');
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('if the note cannot be written, nothing moves, and the checked backup still restores with its images', async () => {
  const dataDir = tempDir();
  const handle = openDatabase(path.join(dataDir, 'reverb.db'));
  try {
    await seed(handle, dataDir);
    const backup = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    const staging = newStaging(dataDir);
    fs.copyFileSync(backup.file, staging.upload);
    await inspectBackup(dataDir, staging.id);
    fs.rmSync(path.join(dataDir, 'media', 'med_a.png'));
    // A folder in the note's place: the note cannot be written.
    const note = path.join(dataDir, 'RESTORE-FAILED.txt');
    fs.mkdirSync(note);
    await assert.rejects(applyRestore(handle, dataDir, path.join(dataDir, 'backups'), staging.id));
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'media')).filter((n) => n.startsWith('.restore-')), []);
    fs.rmdirSync(note);
    await applyRestore(handle, dataDir, path.join(dataDir, 'backups'), staging.id);
    assert.ok(fs.existsSync(path.join(dataDir, 'media', 'med_a.png')), 'the image came back with the restore');
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a failed automatic backup is reported until one works again', async () => {
  const dataDir = tempDir();
  // A file where the backup folder must be: no backup can be written.
  const blocked = path.join(dataDir, 'blocked');
  fs.writeFileSync(blocked, 'x');
  const env = { REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir };
  const cfg = loadConfig(env);
  const handle = openDatabase(cfg.dbPath);
  try {
    await seed(handle, dataDir);
    const app = createApp(cfg, handle);
    const admin = await createSession(handle.db, cfg, 'u1');
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${admin.rawToken}` };
    assert.equal((await createApp({ ...cfg, backupDir: blocked }, handle).request('/api/backups', { headers })).status, 200);
    const failure = async () => {
      const res = await app.request('/api/backups', { headers });
      return ((await res.json()) as { failure: { at: number; reason: string } | null }).failure;
    };
    assert.equal(await failure(), null);
    const at = new Date('2026-12-05T04:00:00');
    await assert.rejects(runScheduledBackup(handle, { ...cfg, backupDir: blocked }, at));
    assert.equal((await failure())?.at, at.getTime());
    assert.ok(await runScheduledBackup(handle, cfg, at));
    assert.equal(await failure(), null);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
