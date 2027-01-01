import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import * as schema from './schema.js';

export type ReverbDb = ReturnType<typeof drizzle<typeof schema>>;

/**
 * Run `fn` in one SQLite transaction. All writes in `fn` are saved together,
 * or none are saved if `fn` throws.
 */
export type TransactionRunner = <T>(fn: () => Promise<T>) => Promise<T>;

export interface DatabaseHandle {
  /** The open connection. It changes after `replaceFiles` (a restore): read it each time, do not keep it. */
  readonly sqlite: DatabaseSync;
  db: ReverbDb;
  transaction: TransactionRunner;
  close: () => void;
  /**
   * Run `fn` when no transaction is open, and hold every other statement
   * until it ends. For work on the raw connection, such as `VACUUM INTO`,
   * which SQLite refuses inside a transaction.
   */
  exclusive: <T>(fn: () => T | Promise<T>) => Promise<T>;
  /**
   * Close the database, run `swap` (which replaces the database file on disk),
   * and open it again. Meanwhile every other statement waits, so no request
   * sees a closed or half-replaced database. If the new file does not open,
   * `undo` puts the old files back and the old database opens again. If even
   * that fails, the connection stays closed: requests fail and the health
   * check reports an error, but no empty database takes the data's place.
   */
  replaceFiles: (swap: () => void, undo: () => void) => Promise<void>;
  /** False only when a failed restore could not open the old database again. */
  isOpen: () => boolean;
}

/**
 * All requests share one SQLite connection, and route code uses `await`
 * between statements. Without a guard, two requests can run their steps in
 * turn, so a second BEGIN fails, or one request's writes land inside (and roll
 * back with) another request's transaction. This guard:
 * - runs one transaction at a time, in order of arrival;
 * - makes statements from outside the open transaction wait until it ends.
 */
function createTransactionGuard(conn: () => DatabaseSync) {
  const owner = new AsyncLocalStorage<symbol>();
  let open: { id: symbol; ended: Promise<void> } | null = null;
  let queue: Promise<void> = Promise.resolve();

  async function waitOutsideTransaction(): Promise<void> {
    while (open && owner.getStore() !== open.id) await open.ended;
  }

  /** Run `fn` alone: other transactions and statements wait until it ends. */
  async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = queue;
    let release!: () => void;
    queue = new Promise((resolve) => (release = resolve));
    await previous;

    const id = Symbol('exclusive');
    let ended!: () => void;
    open = { id, ended: new Promise((resolve) => (ended = resolve)) };
    try {
      return await owner.run(id, fn);
    } finally {
      open = null;
      ended();
      release();
    }
  }

  const transaction: TransactionRunner = async (fn) => {
    // Nested call from inside the open transaction: it is already covered.
    if (open && owner.getStore() === open.id) return fn();

    const previous = queue;
    let release!: () => void;
    queue = new Promise((resolve) => (release = resolve));
    await previous;

    const id = Symbol('transaction');
    let ended!: () => void;
    open = { id, ended: new Promise((resolve) => (ended = resolve)) };
    const sqlite = conn();
    try {
      sqlite.exec('BEGIN IMMEDIATE');
      const result = await owner.run(id, fn);
      sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      if (sqlite.isTransaction) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // The original error is more useful.
        }
      }
      throw err;
    } finally {
      open = null;
      ended();
      release();
    }
  };

  return { transaction, waitOutsideTransaction, exclusive };
}

/** The columns of review_logs. Migration 10 makes the same table again with them. */
const REVIEW_LOGS_COLUMNS = `
  id TEXT PRIMARY KEY NOT NULL,
  card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
  stack_id TEXT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_review_id TEXT,
  rating INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'fsrs',
  recall_mode TEXT NOT NULL DEFAULT 'flip',
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  state_before INTEGER NOT NULL,
  state_after INTEGER NOT NULL,
  previous_state_json TEXT,
  reviewed_at INTEGER NOT NULL
`;

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  preferences_json TEXT NOT NULL,
  ai_access_mode TEXT NOT NULL DEFAULT 'off',
  ai_shared_allowed INTEGER NOT NULL DEFAULT 0,
  monthly_budget_cents INTEGER NOT NULL DEFAULT 200,
  monthly_token_cap INTEGER NOT NULL DEFAULT 250000,
  created_at INTEGER NOT NULL,
  cleared_today_json TEXT
);

CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  device_label TEXT NOT NULL DEFAULT 'Passkey Device',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user_id ON passkeys(user_id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL,
  type TEXT NOT NULL,
  target_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_tokens_hash ON auth_tokens(token_hash);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS stacks (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL DEFAULT '',
  tab_color TEXT NOT NULL DEFAULT 'accent',
  sort_order INTEGER NOT NULL DEFAULT 0,
  preset_id TEXT REFERENCES study_presets(id) ON DELETE SET NULL,
  new_limit INTEGER,
  review_limit INTEGER,
  new_limit_today INTEGER,
  review_limit_today INTEGER,
  limits_today_day TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stacks_user_id ON stacks(user_id);

CREATE TABLE IF NOT EXISTS study_presets (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  new_per_day INTEGER NOT NULL DEFAULT 20,
  reviews_per_day INTEGER NOT NULL DEFAULT 200,
  desired_retention REAL NOT NULL DEFAULT 0.9,
  maximum_interval_days INTEGER NOT NULL DEFAULT 36500,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_study_presets_user_id ON study_presets(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_study_presets_one_default ON study_presets(user_id) WHERE is_default = 1;

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY NOT NULL,
  stack_id TEXT NOT NULL REFERENCES stacks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_type TEXT NOT NULL DEFAULT 'basic',
  front TEXT NOT NULL,
  back TEXT NOT NULL DEFAULT '',
  hint TEXT NOT NULL DEFAULT '',
  front_image_id TEXT,
  back_image_id TEXT,
  suspended INTEGER NOT NULL DEFAULT 0,
  due INTEGER NOT NULL,
  stability REAL NOT NULL DEFAULT 0,
  difficulty REAL NOT NULL DEFAULT 0,
  elapsed_days INTEGER NOT NULL DEFAULT 0,
  scheduled_days INTEGER NOT NULL DEFAULT 0,
  learning_steps INTEGER NOT NULL DEFAULT 0,
  reps INTEGER NOT NULL DEFAULT 0,
  lapses INTEGER NOT NULL DEFAULT 0,
  state INTEGER NOT NULL DEFAULT 0,
  last_review INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_user_due ON cards(user_id, suspended, due);
CREATE INDEX IF NOT EXISTS idx_cards_stack_id ON cards(stack_id);

CREATE TABLE IF NOT EXISTS review_logs (${REVIEW_LOGS_COLUMNS});
CREATE INDEX IF NOT EXISTS idx_review_logs_user_date ON review_logs(user_id, reviewed_at);

CREATE TABLE IF NOT EXISTS ai_keys (
  id TEXT PRIMARY KEY NOT NULL,
  scope TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  encrypted_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_keys_scope_user ON ai_keys(scope, user_id);

CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'server',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  estimated INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_date ON ai_usage_logs(user_id, created_at);

CREATE TABLE IF NOT EXISTS ai_boards (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notes TEXT NOT NULL DEFAULT '',
  style TEXT NOT NULL DEFAULT 'mixed',
  stack_id TEXT,
  new_stack_name TEXT,
  task TEXT,
  task_draft_id TEXT,
  note TEXT,
  note_tone TEXT NOT NULL DEFAULT 'info',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  front TEXT NOT NULL DEFAULT '',
  back TEXT NOT NULL DEFAULT '',
  hint TEXT NOT NULL DEFAULT '',
  hint_on INTEGER NOT NULL DEFAULT 0,
  front_image_id TEXT,
  back_image_id TEXT,
  off INTEGER NOT NULL DEFAULT 0,
  known_in TEXT,
  before TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_drafts_user ON ai_drafts(user_id, position);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_user_id ON media(user_id);
`;

export function slugifyStackName(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return ascii || 'stack';
}

export function pickUniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

interface Migration {
  version: number;
  up: (sqlite: DatabaseSync) => void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(sqlite) {
      const cardCols = sqlite.prepare('PRAGMA table_info(cards)').all() as { name: string }[];
      const colNames = new Set(cardCols.map((c) => c.name));
      if (!colNames.has('front_image_id')) {
        sqlite.exec('ALTER TABLE cards ADD COLUMN front_image_id TEXT;');
      }
      if (!colNames.has('back_image_id')) {
        sqlite.exec('ALTER TABLE cards ADD COLUMN back_image_id TEXT;');
      }
      if (!colNames.has('learning_steps')) {
        sqlite.exec('ALTER TABLE cards ADD COLUMN learning_steps INTEGER NOT NULL DEFAULT 0;');
      }

      const aiUsageCols = sqlite.prepare('PRAGMA table_info(ai_usage_logs)').all() as { name: string }[];
      const aiUsageColNames = new Set(aiUsageCols.map((c) => c.name));
      if (!aiUsageColNames.has('scope')) {
        sqlite.exec("ALTER TABLE ai_usage_logs ADD COLUMN scope TEXT NOT NULL DEFAULT 'server';");
      }

      const stackCols = sqlite.prepare('PRAGMA table_info(stacks)').all() as { name: string }[];
      const stackColNames = new Set(stackCols.map((c) => c.name));
      if (!stackColNames.has('slug')) {
        sqlite.exec("ALTER TABLE stacks ADD COLUMN slug TEXT NOT NULL DEFAULT '';");
      }

      // Backfill readable slugs for any existing stacks with empty slugs
      const allStacks = sqlite
        .prepare('SELECT id, user_id, name, slug FROM stacks ORDER BY created_at ASC')
        .all() as { id: string; user_id: string; name: string; slug: string }[];
      const takenByUser = new Map<string, Set<string>>();
      for (const st of allStacks) {
        if (st.slug) {
          const set = takenByUser.get(st.user_id) ?? new Set<string>();
          set.add(st.slug);
          takenByUser.set(st.user_id, set);
        }
      }
      const updateStmt = sqlite.prepare('UPDATE stacks SET slug = ? WHERE id = ?');
      for (const st of allStacks) {
        if (st.slug) continue;
        const set = takenByUser.get(st.user_id) ?? new Set<string>();
        const slug = pickUniqueSlug(slugifyStackName(st.name), set);
        set.add(slug);
        takenByUser.set(st.user_id, set);
        updateStmt.run(slug, st.id);
      }
    },
  },
  {
    version: 2,
    up(sqlite) {
      const reviewCols = sqlite.prepare('PRAGMA table_info(review_logs)').all() as { name: string }[];
      const reviewColNames = new Set(reviewCols.map((c) => c.name));
      if (!reviewColNames.has('client_review_id')) {
        sqlite.exec('ALTER TABLE review_logs ADD COLUMN client_review_id TEXT;');
      }
      sqlite.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_review_logs_user_client_id ON review_logs(user_id, client_review_id);',
      );
    },
  },
  {
    version: 3,
    up(sqlite) {
      const reviewCols = sqlite.prepare('PRAGMA table_info(review_logs)').all() as { name: string }[];
      const reviewColNames = new Set(reviewCols.map((c) => c.name));
      if (!reviewColNames.has('previous_state_json')) {
        sqlite.exec('ALTER TABLE review_logs ADD COLUMN previous_state_json TEXT;');
      }
    },
  },
  {
    version: 4,
    up(sqlite) {
      sqlite.exec('DROP TABLE IF EXISTS card_tags;');
      sqlite.exec('DROP TABLE IF EXISTS tags;');
    },
  },
  {
    version: 5,
    up(sqlite) {
      // Separate the admin's shared-key grant from the user's chosen AI source.
      const userCols = sqlite.prepare('PRAGMA table_info(users)').all() as { name: string }[];
      if (!userCols.some((c) => c.name === 'ai_shared_allowed')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN ai_shared_allowed INTEGER NOT NULL DEFAULT 0;');
      }
      // Keep access for everyone who has it today: admins and users now on the shared key.
      sqlite.exec("UPDATE users SET ai_shared_allowed = 1 WHERE role = 'admin' OR ai_access_mode = 'shared';");
    },
  },
  {
    version: 6,
    up(sqlite) {
      // Study options presets, and limits for one stack.
      const stackCols = new Set((sqlite.prepare('PRAGMA table_info(stacks)').all() as { name: string }[]).map((c) => c.name));
      const add: [string, string][] = [
        ['preset_id', 'TEXT REFERENCES study_presets(id) ON DELETE SET NULL'],
        ['new_limit', 'INTEGER'],
        ['review_limit', 'INTEGER'],
        ['new_limit_today', 'INTEGER'],
        ['review_limit_today', 'INTEGER'],
        ['limits_today_day', 'TEXT'],
      ];
      for (const [name, type] of add) {
        if (!stackCols.has(name)) sqlite.exec(`ALTER TABLE stacks ADD COLUMN ${name} ${type};`);
      }
      // Each user gets a Default preset with the values from their old study settings.
      const now = Date.now();
      const rows = sqlite.prepare('SELECT id, preferences_json FROM users').all() as { id: string; preferences_json: string }[];
      const insert = sqlite.prepare(
        `INSERT OR IGNORE INTO study_presets
          (id, user_id, name, is_default, new_per_day, reviews_per_day, desired_retention, maximum_interval_days, created_at, updated_at)
         VALUES (?, ?, 'Default', 1, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        let prefs: Record<string, unknown> = {};
        try {
          prefs = JSON.parse(row.preferences_json) as Record<string, unknown>;
        } catch {
          prefs = {};
        }
        const num = (key: string, fallback: number, min: number, max: number) => {
          const v = Number(prefs[key]);
          return Number.isFinite(v) && v >= min && v <= max ? v : fallback;
        };
        insert.run(
          `prs_${crypto.randomUUID()}`,
          row.id,
          Math.round(num('newCardsPerDay', 20, 0, 9999)),
          Math.round(num('reviewsPerDay', 200, 0, 9999)),
          num('desiredRetention', 0.9, 0.7, 0.99),
          Math.round(num('maximumIntervalDays', 36500, 1, 36500)),
          now,
          now,
        );
      }
    },
  },
  {
    // Version 7 once added fields for an import that reverb no longer has. It is gone;
    // databases made with it are at version 7, so new migrations start at 8.
    version: 8,
    up(sqlite) {
      // Remove the fields that version 7 added, where they exist.
      const has = (table: string) =>
        new Set((sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      sqlite.exec('DROP INDEX IF EXISTS idx_cards_user_source_key;');
      const cardCols = has('cards');
      if (cardCols.has('source_key')) sqlite.exec('ALTER TABLE cards DROP COLUMN source_key;');
      if (cardCols.has('tags')) sqlite.exec('ALTER TABLE cards DROP COLUMN tags;');
      if (has('study_presets').has('fsrs_weights')) sqlite.exec('ALTER TABLE study_presets DROP COLUMN fsrs_weights;');
    },
  },
  {
    // Passkeys are now named by the browser and system that added them. Older
    // ones all had the same name; they are called "Passkey" until renamed.
    version: 9,
    up(sqlite) {
      sqlite.exec("UPDATE passkeys SET device_label = 'Passkey' WHERE device_label = 'Passkey Device';");
    },
  },
  {
    // Study history stays when a card or stack is deleted. SQLite cannot change
    // a foreign key in place, so the table is made again and the rows are copied.
    version: 10,
    up(sqlite) {
      const cols = sqlite.prepare('PRAGMA table_info(review_logs)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'stack_id')) {
        sqlite.exec(`
          CREATE TABLE review_logs_new (${REVIEW_LOGS_COLUMNS});
          INSERT INTO review_logs_new
            (id, card_id, stack_id, user_id, client_review_id, rating, mode, recall_mode, elapsed_ms, state_before, state_after, previous_state_json, reviewed_at)
            SELECT l.id, c.id, c.stack_id, l.user_id, l.client_review_id, l.rating, l.mode, l.recall_mode, l.elapsed_ms, l.state_before, l.state_after, l.previous_state_json, l.reviewed_at
            FROM review_logs l
            JOIN users u ON u.id = l.user_id
            LEFT JOIN cards c ON c.id = l.card_id
            ORDER BY l.rowid;
          DROP TABLE review_logs;
          ALTER TABLE review_logs_new RENAME TO review_logs;
          CREATE INDEX idx_review_logs_user_date ON review_logs(user_id, reviewed_at);
          CREATE UNIQUE INDEX idx_review_logs_user_client_id ON review_logs(user_id, client_review_id);
        `);
      }
      // Without it, deleting a card reads the whole table to find the card's answers.
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_review_logs_card_id ON review_logs(card_id);');
    },
  },
  {
    // AI instructions for each stack. (The tables for AI drafts are new: INIT_SQL makes them.)
    version: 11,
    up(sqlite) {
      const cols = sqlite.prepare('PRAGMA table_info(stacks)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'ai_instructions')) {
        sqlite.exec("ALTER TABLE stacks ADD COLUMN ai_instructions TEXT NOT NULL DEFAULT '';");
      }
    },
  },
  {
    // Today's answers per stack, kept for the daily limits when the user clears the history.
    version: 12,
    up(sqlite) {
      const cols = sqlite.prepare('PRAGMA table_info(users)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'cleared_today_json')) {
        sqlite.exec('ALTER TABLE users ADD COLUMN cleared_today_json TEXT;');
      }
    },
  },
  {
    version: 13,
    up(db) {
      // INIT_SQL creates the original layout on a fresh install.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('ai_boards') WHERE name='batch_id'").get()) {
        const oldCount=db.prepare('SELECT count(*) n FROM ai_drafts').get()!.n;
        db.exec(`
          ALTER TABLE ai_boards RENAME TO single_board;
          CREATE TABLE IF NOT EXISTS ai_boards (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notes TEXT NOT NULL DEFAULT '',
  style TEXT NOT NULL DEFAULT 'mixed',
  stack_id TEXT,
  new_stack_name TEXT,
  task TEXT,
  task_draft_id TEXT,
  note TEXT,
  note_tone TEXT NOT NULL DEFAULT 'info',
  updated_at INTEGER NOT NULL,
  batch_id TEXT NOT NULL DEFAULT 'main',
  source TEXT NOT NULL DEFAULT 'ai',
  label TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(user_id,batch_id)
);


          INSERT INTO ai_boards(user_id,notes,style,stack_id,new_stack_name,task,task_draft_id,note,note_tone,updated_at)
            SELECT user_id,notes,style,stack_id,new_stack_name,task,task_draft_id,note,note_tone,updated_at FROM single_board;
          UPDATE ai_boards SET task=NULL,task_draft_id=NULL,note='reverb restarted while it was drafting. The cards that were ready are here.',note_tone='info' WHERE task IS NOT NULL;
          ALTER TABLE ai_drafts ADD COLUMN batch_id TEXT NOT NULL DEFAULT 'main';
          ALTER TABLE ai_drafts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE ai_drafts ADD COLUMN unfinished INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE ai_drafts ADD COLUMN later INTEGER NOT NULL DEFAULT 0;
          INSERT OR IGNORE INTO ai_boards(user_id,updated_at) SELECT user_id,max(created_at) FROM ai_drafts GROUP BY user_id;
          CREATE INDEX idx_batch_items ON ai_drafts(user_id,batch_id,position);
          CREATE INDEX idx_batch_recent ON ai_boards(user_id,updated_at);
          CREATE INDEX idx_batch_stack ON ai_boards(user_id,stack_id);
        `);
        const linked=db.prepare("SELECT count(*) n FROM ai_drafts JOIN ai_boards USING (user_id,batch_id)").get()!.n;
        if(linked!==oldCount || db.prepare("SELECT user_id FROM single_board EXCEPT SELECT user_id FROM ai_boards").get()){
          throw new Error('Failed to migrate the draft boards. No changes were saved.');
        }
        db.exec('DROP TABLE single_board;');
      }
    },
  },
  {
    version: 14,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS library_settings(
          id INTEGER PRIMARY KEY, retention INTEGER NOT NULL DEFAULT 30, max_batches INTEGER NOT NULL DEFAULT 100, mcp INTEGER NOT NULL DEFAULT 0);
        INSERT OR IGNORE INTO library_settings(id) VALUES(1);
        CREATE TABLE IF NOT EXISTS trash(
          id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, label TEXT NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_trash_user ON trash(user_id,created_at);
        CREATE INDEX IF NOT EXISTS idx_trash_expiry ON trash(expires_at);
        CREATE TABLE IF NOT EXISTS retained_media(
          event_id TEXT NOT NULL, media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE, PRIMARY KEY(event_id,media_id));
        CREATE INDEX IF NOT EXISTS idx_retained_media ON retained_media(media_id);
        CREATE TABLE IF NOT EXISTS receipts(
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, result TEXT NOT NULL, expires_at INTEGER NOT NULL,
          PRIMARY KEY(user_id,id));
      `);
    },
  },
  {
    version:15,
    up(db){
      db.exec(`CREATE TABLE IF NOT EXISTS mcp_records(
        kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        connection_id TEXT, value TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(kind,id));
        CREATE INDEX IF NOT EXISTS idx_mcp_owner ON mcp_records(user_id,kind);
        CREATE INDEX IF NOT EXISTS idx_mcp_connection ON mcp_records(connection_id);
        CREATE INDEX IF NOT EXISTS idx_mcp_expiry ON mcp_records(expires_at);`);
    }
  },
  {
    version:16,
    up(db){
      // Require fresh consent under the metadata-only OAuth model. Retain
      // account settings, member restrictions, library updates and history.
      db.exec(`DELETE FROM mcp_records WHERE kind NOT IN ('policy','blocked','activity','libraryRevision')`);
    }
  },
  {
    version: 17,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS push_devices (
          id TEXT PRIMARY KEY NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          subscription TEXT NOT NULL, settings TEXT NOT NULL, last_day TEXT
        );
        CREATE TABLE IF NOT EXISTS push_queue (
          device_id TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, target TEXT NOT NULL, expires_at INTEGER NOT NULL,
          next_attempt INTEGER NOT NULL, PRIMARY KEY(device_id,kind,target)
        );
        UPDATE mcp_records SET value=json_set(value,'$.rights.create','off')
          WHERE kind='policy' AND json_extract(value,'$.rights.create')='ask';
        DELETE FROM mcp_records WHERE kind='pending' AND json_extract(value,'$.tool')='create_cards';
      `);
    },
  },
  {
    version: 18,
    up(db) {
      // Keys that were saved for writing cards with AI (removed in 0.4.0). Text to Speech took one of
      // them for its own, with a model that cannot speak. A key is used only for what it was given for.
      db.exec("DELETE FROM ai_keys WHERE id <> 'tts_openrouter'");
    },
  },
  {
    version: 19,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS read_only_links (
          id TEXT PRIMARY KEY NOT NULL,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          is_on INTEGER NOT NULL DEFAULT 1,
          all_stacks INTEGER NOT NULL DEFAULT 0,
          stack_ids TEXT NOT NULL DEFAULT '[]',
          code_hash TEXT NOT NULL, code TEXT NOT NULL, iv TEXT NOT NULL, auth_tag TEXT NOT NULL,
          last_used_at INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_read_only_links_code ON read_only_links(code_hash);
        CREATE INDEX IF NOT EXISTS idx_read_only_links_user ON read_only_links(user_id);
      `);
    },
  },
  {
    version: 20,
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_cards_front_image_id ON cards(front_image_id) WHERE front_image_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_cards_back_image_id ON cards(back_image_id) WHERE back_image_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_review_logs_card_latest ON review_logs(user_id, card_id, reviewed_at);
      `);
    },
  },
];

/** The schema version a database has after all migrations run. */
export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

function runMigrations(sqlite: DatabaseSync): void {
  const row = sqlite.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const currentVersion = row?.user_version ?? 0;

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) continue;
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      migration.up(sqlite);
      sqlite.exec(`PRAGMA user_version = ${migration.version};`);
      sqlite.exec('COMMIT');
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }
}

/** Open a database file, make its tables and bring it to the current schema version. */
function connect(dbPath: string): DatabaseSync {
  const sqlite = new DatabaseSync(dbPath);
  try {
    if ((sqlite.prepare('PRAGMA user_version').get() as { user_version: number }).user_version > SCHEMA_VERSION)
      throw new Error('This database needs a newer version of reverb.');
    sqlite.exec('PRAGMA journal_mode = WAL;');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    sqlite.exec('PRAGMA busy_timeout = 5000;');
    sqlite.exec(INIT_SQL);
    runMigrations(sqlite);
  } catch (err) {
    sqlite.close();
    throw err;
  }
  return sqlite;
}

/** A note that a failed restore leaves in the data folder (services/restore.ts). */
export const RESTORE_FAILED_NOTE = 'RESTORE-FAILED.txt';

export function openDatabase(dbPath: string): DatabaseHandle {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    // Never start with a new, empty database in place of data that a failed restore moved away.
    const note = path.join(path.dirname(dbPath), RESTORE_FAILED_NOTE);
    if (fs.existsSync(note)) throw new Error(`reverb does not start: ${note} says what to do.\n\n${fs.readFileSync(note, 'utf8')}`);
  }

  let sqlite = connect(dbPath);

  const guard = createTransactionGuard(() => sqlite);
  const db = drizzle(
    async (sql, params, method) => {
      await guard.waitOutsideTransaction();
      const stmt = sqlite.prepare(sql);
      const bindParams = params as SQLInputValue[];
      if (method === 'run') {
        stmt.run(...bindParams);
        return { rows: [] };
      }
      stmt.setReturnArrays(true);
      if (method === 'get') {
        const row = stmt.get(...bindParams) as unknown as unknown[] | undefined;
        return { rows: row ?? (undefined as unknown as unknown[]) };
      }
      const rows = stmt.all(...bindParams) as unknown as unknown[][];
      return { rows };
    },
    { schema },
  );

  let open = true;
  const replaceFiles = (swap: () => void, undo: () => void) =>
    guard.exclusive(async () => {
      if (dbPath === ':memory:') throw new Error('An in-memory database has no files to replace.');
      sqlite.close();
      open = false;
      try {
        swap();
        sqlite = connect(dbPath);
        open = true;
      } catch (err) {
        try {
          undo();
          sqlite = connect(dbPath);
          open = true;
        } catch (undoErr) {
          console.error('The old database could not be opened again after a failed restore. Restart reverb after you check the data folder.', undoErr);
        }
        throw err;
      }
    });

  return {
    get sqlite() {
      return sqlite;
    },
    db,
    transaction: guard.transaction,
    close: () => {
      if (open) sqlite.close();
      open = false;
    },
    exclusive: (fn) => guard.exclusive(async () => fn()),
    replaceFiles,
    isOpen: () => open,
  };
}
