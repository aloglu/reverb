import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { openDatabase } from './client.js';
import * as schema from './schema.js';

type ColumnInfo = { name: string; type: string; notnull: number; pk: number };

const tables = (Object.values(schema) as unknown[]).filter((v): v is SQLiteTable => v instanceof SQLiteTable);

function describeDb(sqlite: DatabaseSync) {
  const out: Record<string, { columns: string[]; indexes: string[] }> = {};
  for (const table of tables) {
    const { name } = getTableConfig(table);
    const cols = sqlite.prepare(`PRAGMA table_info(${name})`).all() as ColumnInfo[];
    const idx = sqlite.prepare(`PRAGMA index_list(${name})`).all() as { name: string }[];
    out[name] = {
      columns: cols.map((c) => `${c.name} ${c.type.toLowerCase()}${c.notnull || c.pk ? ' not null' : ''}`).sort(),
      indexes: idx.map((i) => i.name).filter((n) => !n.startsWith('sqlite_autoindex')).sort(),
    };
  }
  return out;
}

test('the Drizzle schema matches the database that openDatabase creates', () => {
  const handle = openDatabase(':memory:');
  try {
    const actual = describeDb(handle.sqlite);
    for (const table of tables) {
      const cfg = getTableConfig(table);
      const expectedCols = cfg.columns
        .map((c) => `${c.name} ${c.getSQLType().toLowerCase()}${c.notNull || c.primary ? ' not null' : ''}`)
        .sort();
      assert.deepEqual(actual[cfg.name]?.columns, expectedCols, `columns of ${cfg.name}`);
      for (const index of cfg.indexes) {
        assert.ok(actual[cfg.name].indexes.includes(index.config.name), `index ${index.config.name} on ${cfg.name}`);
      }
    }
  } finally {
    handle.close();
  }
});

test('an old database upgraded by migrations matches a new database', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-drift-'));
  const dbPath = path.join(tmpDir, 'v0.db');
  try {
    // The oldest table shapes that migrations support (see client.test.ts).
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, display_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
        preferences_json TEXT NOT NULL, ai_access_mode TEXT NOT NULL DEFAULT 'off',
        monthly_budget_cents INTEGER NOT NULL DEFAULT 200, monthly_token_cap INTEGER NOT NULL DEFAULT 250000,
        created_at INTEGER NOT NULL);
      CREATE TABLE stacks (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL,
        tab_color TEXT NOT NULL DEFAULT 'accent', sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE cards (id TEXT PRIMARY KEY NOT NULL, stack_id TEXT NOT NULL, user_id TEXT NOT NULL,
        card_type TEXT NOT NULL DEFAULT 'basic', front TEXT NOT NULL, back TEXT NOT NULL DEFAULT '',
        hint TEXT NOT NULL DEFAULT '', suspended INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
        stability REAL NOT NULL DEFAULT 0, difficulty REAL NOT NULL DEFAULT 0, elapsed_days INTEGER NOT NULL DEFAULT 0,
        scheduled_days INTEGER NOT NULL DEFAULT 0, reps INTEGER NOT NULL DEFAULT 0, lapses INTEGER NOT NULL DEFAULT 0,
        state INTEGER NOT NULL DEFAULT 0, last_review INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE review_logs (id TEXT PRIMARY KEY NOT NULL, card_id TEXT NOT NULL, user_id TEXT NOT NULL,
        rating INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'fsrs', recall_mode TEXT NOT NULL DEFAULT 'flip',
        elapsed_ms INTEGER NOT NULL DEFAULT 0, state_before INTEGER NOT NULL, state_after INTEGER NOT NULL,
        reviewed_at INTEGER NOT NULL);
    `);
    legacy.close();

    const upgraded = openDatabase(dbPath);
    const fresh = openDatabase(':memory:');
    try {
      const a = describeDb(upgraded.sqlite);
      const b = describeDb(fresh.sqlite);
      for (const name of Object.keys(b)) {
        assert.deepEqual(a[name]?.columns, b[name].columns, `columns of ${name} after upgrade`);
        assert.deepEqual(a[name]?.indexes, b[name].indexes, `indexes of ${name} after upgrade`);
      }
    } finally {
      upgraded.close();
      fresh.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
