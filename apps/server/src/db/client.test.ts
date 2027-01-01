import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, SCHEMA_VERSION } from './client.js';
import { users } from './schema.js';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';

test('openDatabase initializes schema and supports Drizzle CRUD', async () => {
  const handle = openDatabase(':memory:');
  try {
    const now = Date.now();
    await handle.db.insert(users).values({
      id: 'u_admin',
      displayName: 'Admin',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: now,
    });

    const rows = await handle.db.select().from(users);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayName, 'Admin');
    assert.equal(rows[0].role, 'admin');
  } finally {
    handle.close();
  }
});

test('openDatabase upgrades a legacy database missing client_review_id cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-mig-'));
  const dbPath = path.join(tmpDir, 'legacy.db');
  try {
    // Seed a legacy v0 review_logs table without client_review_id
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        preferences_json TEXT NOT NULL,
        ai_access_mode TEXT NOT NULL DEFAULT 'off',
        monthly_budget_cents INTEGER NOT NULL DEFAULT 200,
        monthly_token_cap INTEGER NOT NULL DEFAULT 250000,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE stacks (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tab_color TEXT NOT NULL DEFAULT 'accent',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE cards (
        id TEXT PRIMARY KEY NOT NULL,
        stack_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        card_type TEXT NOT NULL DEFAULT 'basic',
        front TEXT NOT NULL,
        back TEXT NOT NULL DEFAULT '',
        hint TEXT NOT NULL DEFAULT '',
        suspended INTEGER NOT NULL DEFAULT 0,
        due INTEGER NOT NULL,
        stability REAL NOT NULL DEFAULT 0,
        difficulty REAL NOT NULL DEFAULT 0,
        elapsed_days INTEGER NOT NULL DEFAULT 0,
        scheduled_days INTEGER NOT NULL DEFAULT 0,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        state INTEGER NOT NULL DEFAULT 0,
        last_review INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE review_logs (
        id TEXT PRIMARY KEY NOT NULL,
        card_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        rating INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'fsrs',
        recall_mode TEXT NOT NULL DEFAULT 'flip',
        elapsed_ms INTEGER NOT NULL DEFAULT 0,
        state_before INTEGER NOT NULL,
        state_after INTEGER NOT NULL,
        reviewed_at INTEGER NOT NULL
      );
      INSERT INTO users (id, display_name, role, preferences_json, ai_access_mode, created_at) VALUES
        ('usr_admin', 'Admin', 'admin', '{}', 'off', 1),
        ('usr_shared', 'Shared', 'member', '{}', 'shared', 1),
        ('usr_off', 'Off', 'member', '{}', 'off', 1);
    `);
    legacy.close();

    const upgraded = openDatabase(dbPath);
    try {
      const ver = upgraded.sqlite.prepare('PRAGMA user_version').get() as { user_version: number };
      assert.equal(ver.user_version, SCHEMA_VERSION);

      // Migration 5 keeps shared-key access for admins and current shared users only.
      const grants = upgraded.sqlite
        .prepare('SELECT id, ai_shared_allowed AS allowed FROM users ORDER BY id')
        .all() as { id: string; allowed: number }[];
      assert.deepEqual(
        grants.map((g) => [g.id, g.allowed]),
        [['usr_admin', 1], ['usr_off', 0], ['usr_shared', 1]],
      );

      const cols = upgraded.sqlite.prepare('PRAGMA table_info(review_logs)').all() as { name: string }[];
      assert.ok(cols.some((c) => c.name === 'client_review_id'));
      assert.ok(cols.some((c) => c.name === 'previous_state_json'));

      const indexes = upgraded.sqlite.prepare('PRAGMA index_list(review_logs)').all() as { name: string }[];
      assert.ok(indexes.some((i) => i.name === 'idx_review_logs_user_client_id'));
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a failed transaction does not remove writes made by other requests', async () => {
  const handle = openDatabase(':memory:');
  try {
    const user = (id: string) => ({
      id,
      displayName: id,
      role: 'member' as const,
      preferencesJson: '{}',
      aiAccessMode: 'off' as const,
      createdAt: 1,
    });

    // Another request: it starts outside the transaction, and writes while the transaction is open.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    const outsideWrite = gate.then(() => handle.db.insert(users).values(user('u_outside')));

    const failedTx = handle
      .transaction(async () => {
        await handle.db.insert(users).values(user('u_in_tx'));
        openGate();
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error('fail on purpose');
      })
      .catch((err: Error) => err.message);

    assert.equal(await failedTx, 'fail on purpose');
    await outsideWrite;
    const ids = (await handle.db.select({ id: users.id }).from(users)).map((r) => r.id);
    assert.deepEqual(ids, ['u_outside']);
  } finally {
    handle.close();
  }
});

test('migration 8 removes the fields of the old import and keeps the cards', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-m8-'));
  const dbPath = path.join(dir, 'reverb.db');
  try {
    openDatabase(dbPath).close();
    // A database at version 7, as the removed import left it.
    const old = new DatabaseSync(dbPath);
    old.exec(`
      ALTER TABLE cards ADD COLUMN tags TEXT NOT NULL DEFAULT '';
      ALTER TABLE cards ADD COLUMN source_key TEXT;
      ALTER TABLE study_presets ADD COLUMN fsrs_weights TEXT;
      CREATE UNIQUE INDEX idx_cards_user_source_key ON cards(user_id, source_key) WHERE source_key IS NOT NULL;
      INSERT INTO users (id, display_name, role, preferences_json, ai_access_mode, created_at) VALUES ('u1', 'U', 'admin', '{}', 'off', 1);
      INSERT INTO stacks (id, user_id, name, created_at, updated_at) VALUES ('s1', 'u1', 'S', 1, 1);
      INSERT INTO cards (id, stack_id, user_id, front, due, tags, source_key, created_at, updated_at)
        VALUES ('c1', 's1', 'u1', 'Kept card', 1, 'a b', 'anki:x:0', 1, 1);
      PRAGMA user_version = 7;
    `);
    old.close();

    const upgraded = openDatabase(dbPath);
    try {
      const cols = (table: string) =>
        (upgraded.sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
      assert.equal(cols('cards').includes('tags'), false);
      assert.equal(cols('cards').includes('source_key'), false);
      assert.equal(cols('study_presets').includes('fsrs_weights'), false);
      const index = upgraded.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_cards_user_source_key'").get();
      assert.equal(index, undefined);
      const card = upgraded.sqlite.prepare("SELECT front FROM cards WHERE id = 'c1'").get() as { front: string };
      assert.equal(card.front, 'Kept card');
      const ver = upgraded.sqlite.prepare('PRAGMA user_version').get() as { user_version: number };
      assert.equal(ver.user_version, SCHEMA_VERSION);
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 9 renames the old "Passkey Device" passkeys to "Passkey" and keeps renamed ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-m9-'));
  const dbPath = path.join(dir, 'reverb.db');
  try {
    openDatabase(dbPath).close();
    const old = new DatabaseSync(dbPath);
    old.exec(`
      INSERT INTO users (id, display_name, role, preferences_json, ai_access_mode, created_at) VALUES ('u1', 'U', 'admin', '{}', 'off', 1);
      INSERT INTO passkeys (id, user_id, public_key, device_label, created_at) VALUES ('p1', 'u1', 'k', 'Passkey Device', 1);
      INSERT INTO passkeys (id, user_id, public_key, device_label, created_at) VALUES ('p2', 'u1', 'k', 'Work laptop', 1);
      PRAGMA user_version = 8;
    `);
    old.close();
    const upgraded = openDatabase(dbPath);
    try {
      const names = upgraded.sqlite.prepare('SELECT id, device_label AS name FROM passkeys ORDER BY id').all();
      assert.deepEqual(names.map((r) => ({ ...r })), [
        { id: 'p1', name: 'Passkey' },
        { id: 'p2', name: 'Work laptop' },
      ]);
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('version 12 draft upgrade preserves work and repairs an orphan batch, with rollback on failure', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'v12.db');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA user_version=12;
    CREATE TABLE users(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES ('a'),('b');
    CREATE TABLE ai_boards(user_id TEXT PRIMARY KEY,notes TEXT,style TEXT,stack_id TEXT,new_stack_name TEXT,task TEXT,task_draft_id TEXT,note TEXT,note_tone TEXT,updated_at INTEGER);
    INSERT INTO ai_boards VALUES('a','notes','mixed',NULL,'My stack','draft',NULL,NULL,'info',1);
    CREATE TABLE ai_drafts(id TEXT PRIMARY KEY,user_id TEXT,position INTEGER,front TEXT,back TEXT,hint TEXT,hint_on INTEGER,front_image_id TEXT,back_image_id TEXT,off INTEGER,known_in TEXT,before TEXT,created_at INTEGER);
    INSERT INTO ai_drafts VALUES('first','a',5,'Q','A','hint',1,'med_1',NULL,1,NULL,'new',2),('second','b',3,'B','','',0,NULL,NULL,0,NULL,NULL,3);
    CREATE INDEX idx_batch_items ON ai_drafts(user_id);
  `);
  db.close();
  assert.throws(() => openDatabase(file), /idx_batch_items/);
  const retry = new DatabaseSync(file);
  assert.equal(retry.prepare('PRAGMA user_version').get()!.user_version, 12);
  assert.equal(retry.prepare('SELECT notes FROM ai_boards').get()!.notes, 'notes');
  retry.exec('DROP INDEX idx_batch_items');
  retry.close();
  const upgraded = openDatabase(file);
  try {
    const rows = upgraded.sqlite.prepare('SELECT * FROM ai_boards ORDER BY user_id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].new_stack_name, 'My stack');
    assert.equal(rows[0].notes, 'notes');
    assert.equal(rows[1].user_id, 'b');
    assert.ok(rows.every((r) => r.batch_id === 'main'));
    const drafts = upgraded.sqlite.prepare('SELECT * FROM ai_drafts ORDER BY id').all();
    assert.equal(drafts.length, 2);
    assert.deepEqual(
      ['id', 'position', 'hint', 'off', 'front_image_id', 'before', 'revision'].map((k) => drafts[0][k]),
      ['first', 5, 'hint', 1, 'med_1', 'new', 1],
    );
    assert.deepEqual(upgraded.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    upgraded.close();
  }
});

test('migration 16 disconnects old clients once and preserves MCP policy and activity', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reverb.db');
  const before = openDatabase(file);
  const keep = ['activity', 'blocked', 'libraryRevision', 'policy'];
  const insert = "INSERT INTO mcp_records(kind,id,value,expires_at) VALUES (?, 'id', '{}', 9999999999999)";
  for (const kind of [...keep, 'access', 'client', 'connection', 'consent', 'refresh', 'code', 'pending', 'temporary'])
    before.sqlite.prepare(insert).run(kind);
  before.sqlite.exec('PRAGMA user_version=15');
  before.close();
  const after = openDatabase(file);
  assert.deepEqual(after.sqlite.prepare('SELECT kind FROM mcp_records ORDER BY kind').all().map(row => row.kind), keep);
  after.sqlite.prepare(insert).run('connection');
  after.close();
  const restart = openDatabase(file);
  assert.ok(restart.sqlite.prepare("SELECT id FROM mcp_records WHERE kind='connection'").get());
  restart.close();
});

test('migration 17 switches one-time creation to drafts and preserves explicit choices', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-notifications-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reverb.db');
  const before = openDatabase(file);
  before.sqlite.exec('DROP TABLE push_queue; DROP TABLE push_devices; PRAGMA user_version=16;');
  const insert = before.sqlite.prepare(
    'INSERT INTO mcp_records(kind,id,value,expires_at) VALUES (?,?,?,9999999999999)',
  );
  for (const create of ['off', 'ask', 'allow'])
    insert.run('policy', create, JSON.stringify({ revision: 2, rights: { create, submit: 'off' } }));
  for (const tool of ['edit_cards', 'create_cards']) insert.run('pending', tool, JSON.stringify({ tool }));
  before.close();
  const after = openDatabase(file);
  t.after(() => after.close());
  for (const row of after.sqlite.prepare("SELECT id,value FROM mcp_records WHERE kind='policy'").all()) {
    assert.deepEqual(JSON.parse(String(row.value)), {
      revision: 2,
      rights: { create: row.id === 'allow' ? 'allow' : 'off', submit: 'off' },
    });
  }
  assert.deepEqual(
    after.sqlite
      .prepare("SELECT id FROM mcp_records WHERE kind='pending'")
      .all()
      .map((row) => row.id),
    ['edit_cards'],
  );
});

test('migration 18 deletes the keys of the old AI drafting and keeps the speech key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-old-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reverb.db');
  const before = openDatabase(file);
  before.sqlite.exec("INSERT INTO users(id,display_name,role,preferences_json,created_at) VALUES ('u','A','admin','{}',1); PRAGMA user_version=17;");
  const insert = before.sqlite.prepare(
    "INSERT INTO ai_keys(id,scope,user_id,provider,model,encrypted_key,iv,auth_tag,updated_at) VALUES (?,?,?,?,'m','k','i','t',1)",
  );
  insert.run('aik_1', 'server', null, 'openrouter');
  insert.run('aik_2', 'user', 'u', 'openrouter');
  insert.run('aik_3', 'server', null, 'openai');
  insert.run('tts_openrouter', 'server', null, 'openrouter');
  before.close();
  const after = openDatabase(file);
  t.after(() => after.close());
  assert.deepEqual(after.sqlite.prepare('SELECT id FROM ai_keys').all().map((r) => r.id), ['tts_openrouter']);
});

test('migration 20 adds image and review indexes used by the real queries', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-m20-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'reverb.db');
  const before = openDatabase(file);
  before.sqlite.exec(`
    DROP INDEX IF EXISTS idx_cards_front_image_id;
    DROP INDEX IF EXISTS idx_cards_back_image_id;
    DROP INDEX IF EXISTS idx_review_logs_card_latest;
    PRAGMA user_version = 19;
  `);
  before.close();

  const after = openDatabase(file);
  t.after(() => after.close());
  const ver = after.sqlite.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(ver.user_version, SCHEMA_VERSION);

  const ddl = (name: string) =>
    (after.sqlite.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get('index', name) as { sql: string } | undefined)?.sql ?? '';
  assert.match(ddl('idx_cards_front_image_id'), /WHERE front_image_id IS NOT NULL/i);
  assert.match(ddl('idx_cards_back_image_id'), /WHERE back_image_id IS NOT NULL/i);
  assert.match(ddl('idx_review_logs_card_latest'), /review_logs\(user_id, card_id, reviewed_at\)/i);

  const plan = (sql: string, ...params: (string | number)[]) =>
    (after.sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params) as { detail: string }[]).map((r) => r.detail).join(' | ');

  const feedPlan = plan('SELECT stack_id, user_id, suspended FROM cards WHERE front_image_id = ? OR back_image_id = ?', 'm1', 'm1');
  assert.match(feedPlan, /idx_cards_front_image_id/);
  assert.match(feedPlan, /idx_cards_back_image_id/);

  const mediaDeletePlan = plan(
    'DELETE FROM media WHERE id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM cards WHERE front_image_id = ?) AND NOT EXISTS (SELECT 1 FROM cards WHERE back_image_id = ?)',
    'm1', 'u1', 'm1', 'm1',
  );
  assert.match(mediaDeletePlan, /idx_cards_front_image_id/);
  assert.match(mediaDeletePlan, /idx_cards_back_image_id/);

  const cleanupPlan = plan(
    'SELECT id, ext FROM media WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM cards WHERE front_image_id = media.id) AND NOT EXISTS (SELECT 1 FROM cards WHERE back_image_id = media.id)',
    1000,
  );
  assert.match(cleanupPlan, /idx_cards_front_image_id/);
  assert.match(cleanupPlan, /idx_cards_back_image_id/);

  const undoPlan = plan(
    'SELECT id FROM review_logs WHERE user_id = ? AND card_id = ? ORDER BY reviewed_at DESC, rowid DESC LIMIT 1',
    'u1', 'c1',
  );
  assert.match(undoPlan, /idx_review_logs_card_latest/);
});
