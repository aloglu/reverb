import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { openDatabase, type DatabaseHandle } from '../db/client.js';
import { users } from '../db/schema.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import { csvTransferAdapter, jsonTransferAdapter } from '../services/transfer/index.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });

async function setup(handle: DatabaseHandle) {
  await handle.db.insert(users).values({
    id: 'u1',
    displayName: 'U',
    role: 'admin',
    preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
    aiAccessMode: 'off',
    createdAt: 1,
  });
  const session = await createSession(handle.db, config, 'u1');
  const app = createApp(config, handle);
  const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const stack = async (name: string, n: number) => {
    const { id } = (await call('POST', '/api/stacks', { name })).body as { id: string };
    const cards = Array.from({ length: n }, (_, i) => ({ front: `${name} ${i}`, back: 'b' }));
    const { ids } = (await call('POST', '/api/cards/bulk', { stackId: id, cards })).body as { ids: string[] };
    return { id, ids };
  };
  return { app, headers, call, stack };
}

test('deleting a card or a stack keeps the study history, the streak and today’s limits', async () => {
  const handle = openDatabase(':memory:');
  try {
    const { call, stack } = await setup(handle);
    const a = await stack('A', 30);
    const b = await stack('B', 30);
    for (const cardId of [...a.ids.slice(0, 12), ...b.ids.slice(0, 5)]) await call('POST', '/api/study/review', { cardId, rating: 4 });
    const stats = async () => {
      const { body } = await call('GET', '/api/stats');
      return { today: body.todayCount, streak: body.streakDays, best: body.bestStreakDays, retention: body.retentionRate, answers: body.retentionAnswers };
    };
    const before = await stats();
    assert.deepEqual(before, { today: 17, streak: 1, best: 1, retention: 100, answers: 17 });
    // Default limit: 20 new cards a day in all, 17 are used.
    assert.equal((await call('GET', '/api/stacks')).body.totalDue, 3);

    // One card: the stack's own limit still counts its answer.
    await call('DELETE', `/api/cards/${b.ids[0]}`);
    const stackB = (await call('GET', '/api/stacks')).body.stacks.find((s: { id: string }) => s.id === b.id);
    assert.equal(stackB.dueCount, 15);
    // A whole stack.
    await call('DELETE', `/api/stacks/${a.id}`);
    assert.deepEqual(await stats(), before);
    const home = (await call('GET', '/api/stacks')).body;
    assert.equal(home.totalDue, 3, 'the limit for today does not open again');
    assert.equal(home.today.reviewed, 17);
    const left = handle.sqlite.prepare('SELECT count(*) n, sum(card_id IS NULL) gone FROM review_logs').get() as { n: number; gone: number };
    assert.deepEqual({ ...left }, { n: 17, gone: 13 });
  } finally {
    handle.close();
  }
});

test('clearing the history empties Stats, and keeps the schedule, today’s limits and other members’ answers', async () => {
  const handle = openDatabase(':memory:');
  try {
    const { app, call, stack } = await setup(handle);
    const a = await stack('A', 30);
    const b = await stack('B', 30);
    for (const cardId of [...a.ids.slice(0, 12), ...b.ids.slice(0, 5)]) await call('POST', '/api/study/review', { cardId, rating: 4 });
    // Another member's answer.
    handle.sqlite.exec(`
      INSERT INTO users (id, display_name, preferences_json, created_at) VALUES ('u2', 'V', '{}', 1);
      INSERT INTO review_logs (id, user_id, rating, state_before, state_after, reviewed_at) VALUES ('other', 'u2', 3, 0, 1, 1);
    `);
    const cardRows = () => handle.sqlite.prepare('SELECT * FROM cards ORDER BY id').all();
    const due = async () => {
      const { body } = await call('GET', '/api/stacks');
      return { total: body.totalDue, stacks: body.stacks.map((s: { dueCount: number; lastReviewAt: number }) => [s.dueCount, s.lastReviewAt]) };
    };
    const [cardsBefore, dueBefore] = [cardRows(), await due()];
    assert.equal(dueBefore.total, 3);

    assert.equal((await app.request('/api/stats/history', { method: 'DELETE' })).status, 401);
    assert.equal((await call('DELETE', '/api/stats/history')).status, 200);

    const stats = (await call('GET', '/api/stats')).body;
    assert.deepEqual(
      [stats.todayCount, stats.todayMinutes, stats.streakDays, stats.bestStreakDays, stats.retentionRate, stats.retentionAnswers],
      [0, 0, 0, 0, null, 0],
    );
    assert.ok(stats.heatmap.every((h: { count: number }) => h.count === 0));
    assert.deepEqual(cardRows(), cardsBefore, 'the cards did not change');
    assert.deepEqual(await due(), dueBefore, 'the limits for today do not open again');
    assert.deepEqual(handle.sqlite.prepare('SELECT id FROM review_logs').all().map((r) => r.id), ['other']);

    // New answers count from zero in Stats, and on top of the cleared ones in the limits.
    await call('POST', '/api/study/review', { cardId: a.ids[12], rating: 4 });
    assert.equal((await call('GET', '/api/stats')).body.todayCount, 1);
    assert.equal((await due()).total, 2);
    // Cleared twice on one day: both counts stay.
    await call('DELETE', '/api/stats/history');
    assert.equal((await due()).total, 2);
    assert.equal((await call('GET', `/api/study/queue?stackId=${b.id}`)).body.queue.length, 15);

    // The kept counts are for their own day only.
    handle.sqlite.exec("UPDATE users SET cleared_today_json = json_set(cleared_today_json, '$.day', '2020-01-01') WHERE id = 'u1'");
    assert.equal((await due()).total, 20);
  } finally {
    handle.close();
  }
});

test('an answer sent twice, or undone, after its card was deleted does not fail', async () => {
  const handle = openDatabase(':memory:');
  try {
    const { call, stack } = await setup(handle);
    const { ids } = await stack('A', 1);
    const answer = { cardId: ids[0], rating: 3, clientReviewId: 'crev_1' };
    assert.equal((await call('POST', '/api/study/review', answer)).status, 200);
    await call('DELETE', `/api/cards/${ids[0]}`);
    const again = await call('POST', '/api/study/review', answer);
    assert.equal(again.status, 200);
    assert.equal(again.body.nextDue, null);
    assert.equal((await call('POST', '/api/study/undo', { clientReviewId: 'crev_1' })).status, 404);
  } finally {
    handle.close();
  }
});

test('migration 10 keeps every answer, gives it a stack, and stops the cascade', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-m10-'));
  const file = path.join(dir, 'reverb.db');
  try {
    openDatabase(file).close();
    const old = new DatabaseSync(file);
    old.exec(`
      DROP TABLE review_logs;
      CREATE TABLE review_logs (id TEXT PRIMARY KEY NOT NULL, card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, client_review_id TEXT, rating INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'fsrs', recall_mode TEXT NOT NULL DEFAULT 'flip', elapsed_ms INTEGER NOT NULL DEFAULT 0,
        state_before INTEGER NOT NULL, state_after INTEGER NOT NULL, previous_state_json TEXT, reviewed_at INTEGER NOT NULL);
      CREATE UNIQUE INDEX idx_review_logs_user_client_id ON review_logs(user_id, client_review_id);
      INSERT INTO users (id, display_name, role, preferences_json, created_at) VALUES ('u1', 'U', 'admin', '{}', 1);
      INSERT INTO stacks (id, user_id, name, created_at, updated_at) VALUES ('s1', 'u1', 'S', 1, 1);
      INSERT INTO cards (id, stack_id, user_id, front, due, created_at, updated_at) VALUES ('c1', 's1', 'u1', 'Q', 1, 1, 1);
      INSERT INTO review_logs VALUES ('r1','c1','u1','x1',3,'fsrs','type',1234,0,1,'{"a":1}',1000), ('r2','c1','u1',NULL,1,'free','flip',5,1,1,NULL,2000);
      PRAGMA user_version = 9;
    `);
    const before = old.prepare('SELECT * FROM review_logs ORDER BY rowid').all();
    old.close();

    const handle = openDatabase(file);
    try {
      const after = handle.sqlite.prepare('SELECT * FROM review_logs ORDER BY rowid').all() as Record<string, unknown>[];
      assert.deepEqual(after.map(({ stack_id: _s, ...r }) => r), before.map((r) => ({ ...r })));
      assert.deepEqual(after.map((r) => r.stack_id), ['s1', 's1']);
      handle.sqlite.exec("DELETE FROM stacks WHERE id = 's1'");
      const logs = handle.sqlite.prepare('SELECT card_id, stack_id FROM review_logs').all();
      assert.deepEqual(logs.map((r) => ({ ...r })), [{ card_id: null, stack_id: 's1' }, { card_id: null, stack_id: 's1' }]);
      // A deleted account still takes its history with it.
      handle.sqlite.exec("DELETE FROM users WHERE id = 'u1'");
      assert.equal((handle.sqlite.prepare('SELECT count(*) n FROM review_logs').get() as { n: number }).n, 0);
    } finally {
      handle.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a batch action takes a whole large stack', async () => {
  const handle = openDatabase(':memory:');
  try {
    const { call, stack } = await setup(handle);
    const { id } = await stack('Big', 1);
    const content = `front,back\n${Array.from({ length: 5000 }, (_, i) => `q${i},a`).join('\n')}`;
    assert.equal((await call('POST', `/api/transfer/stacks/${id}/import`, { format: 'csv', content })).status, 201);
    const all = (await call('GET', `/api/cards?stackId=${id}`)).body.cards.map((c: { id: string }) => c.id);
    assert.equal(all.length, 5001);
    assert.deepEqual(await call('POST', '/api/cards/batch', { cardIds: all, action: 'suspend' }), { status: 200, body: { updated: 5001 } });
    assert.deepEqual(await call('POST', '/api/cards/batch', { cardIds: all, action: 'delete' }), { status: 200, body: { updated: 5001 } });
    // As many drafts as can wait in AI Assist are added in one request.
    const drafts = (n: number) => ({ stackId: id, cards: Array.from({ length: n }, (_, i) => ({ front: `d${i}` })) });
    assert.equal((await call('POST', '/api/cards/bulk', drafts(300))).status, 201);
    assert.equal((await call('POST', '/api/cards/bulk', drafts(301))).status, 400);
  } finally {
    handle.close();
  }
});

test('exports come back the same: list marks, formulas, apostrophes and paused cards; image cards are counted', () => {
  const fronts = ['- one\n- two', '-5 + 3?', '=x', "'-ing form", "''=y", "it's", '@home', 'a, "b"'];
  const cards = fronts.map((front, i) => ({ front, back: front, hint: '', cardType: 'basic' as const, suspended: i % 2 === 0 }));
  const imageOnly = { front: '', back: 'x', hint: '', cardType: 'basic' as const, suspended: false };
  for (const adapter of [csvTransferAdapter, jsonTransferAdapter]) {
    const parsed = adapter.parse(adapter.serialize('S', [...cards, imageOnly]));
    assert.deepEqual(parsed, { cards, skipped: 1 }, adapter.format);
  }
  // A spreadsheet still never sees a formula.
  for (const line of csvTransferAdapter.serialize('S', cards.slice(2, 3)).split('\n').slice(1)) assert.match(line, /^'=/);
  // A file that reverb did not make keeps its apostrophes.
  assert.equal(csvTransferAdapter.parse("front,back\n'-ing form,x").cards[0].front, "'-ing form");
});
