import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { activityBuckets } from './stats.js';
import { eq } from 'drizzle-orm';
import { cards, reviewLogs, stacks as stacksTable, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';

const testConfig = loadConfig({
  REVERB_SECRET: '0123456789abcdef0123456789abcdef',
  APP_URL: 'http://localhost:3000',
});

test('Stats API computes retention, streak, forecast, heatmap, maturity, and stack health', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_s',
      displayName: 'Sam',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const ses = await createSession(handle.db, testConfig, 'usr_s');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}`,
    };
    const app = createApp(testConfig, handle);

    const stk = (await (
      await app.request('/api/stacks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Networking' }),
      })
    ).json()) as { id: string };

    const c1 = (await (
      await app.request('/api/cards', {
        method: 'POST',
        headers,
        body: JSON.stringify({ stackId: stk.id, front: 'TCP port for HTTPS?', back: '443' }),
      })
    ).json()) as { id: string };

    await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cardId: c1.id, rating: 3, mode: 'fsrs', recallMode: 'flip', elapsedMs: 60000 }),
    });

    const statsRes = await app.request('/api/stats?tzOffsetMinutes=0', { headers });
    assert.equal(statsRes.status, 200);
    const stats = (await statsRes.json()) as {
      retentionRate: number;
      todayCount: number;
      streakDays: number;
      forecast: unknown[];
      heatmap: unknown[];
      maturity: { total: number };
      stackHealth: { name: string; retentionRate: number }[];
    };

    assert.equal(stats.retentionRate, 100);
    assert.equal(stats.todayCount, 1);
    assert.equal(stats.streakDays, 1);
    assert.equal(stats.forecast.length, 7);
    assert.equal(stats.heatmap.length, 28);
    assert.equal(stats.maturity.total, 1);
    assert.equal(stats.stackHealth[0].name, 'Networking');
    assert.equal(stats.stackHealth[0].retentionRate, 100);
  } finally {
    handle.close();
  }
});

test('JSON and CSV transfer adapters round-trip cards with commas and quotes', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_t',
      displayName: 'Taylor',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const ses = await createSession(handle.db, testConfig, 'usr_t');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}`,
    };
    const app = createApp(testConfig, handle);

    const src = (await (
      await app.request('/api/stacks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Source' }),
      })
    ).json()) as { id: string };

    const dst = (await (
      await app.request('/api/stacks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Dest' }),
      })
    ).json()) as { id: string };

    await app.request('/api/cards', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        stackId: src.id,
        front: 'What is "WAL", and why use it?',
        back: 'Write-Ahead Logging, for concurrent reads.',
        hint: 'SQLite journal mode',
      }),
    });

    // Export CSV -> Import CSV
    const csvRes = await app.request(`/api/transfer/stacks/${src.id}/export?format=csv`, { headers });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();

    const impCsv = await app.request(`/api/transfer/stacks/${dst.id}/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ format: 'csv', content: csvText }),
    });
    assert.equal(impCsv.status, 201);
    assert.deepEqual(await impCsv.json(), { imported: 1, skipped: 0 });

    // Export JSON -> Import JSON
    const jsonRes = await app.request(`/api/transfer/stacks/${src.id}/export?format=json`, { headers });
    assert.equal(jsonRes.status, 200);
    const jsonText = await jsonRes.text();

    const impJson = await app.request(`/api/transfer/stacks/${dst.id}/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ format: 'json', content: jsonText }),
    });
    assert.equal(impJson.status, 201);

    // Refuse the whole file before writing any rows, even when the first row is valid.
    for (const [format, content] of [
      ['csv', 'front,back\nGood,Answer\nBroken,"Answer\nNext,Answer'],
      ['csv', 'front,back,hint\nGood,Answer,\nLong,Answer,' + 'x'.repeat(501)],
      ['json', JSON.stringify([{ front: 'Good' }, { front: 'x'.repeat(4000) + '{{lost}}' }])],
    ]) {
      const bad = await app.request(`/api/transfer/stacks/${dst.id}/import`, {
        method: 'POST', headers, body: JSON.stringify({ format, content }),
      });
      assert.equal(bad.status, 400);
      assert.match((await bad.json()).error, /closing quote|characters/);
    }

    const dstCards = (await (await app.request(`/api/cards?stackId=${dst.id}`, { headers })).json()) as {
      cards: { front: string; hint: string }[];
    };
    assert.equal(dstCards.cards.length, 2);
    assert.equal(dstCards.cards[0].front, 'What is "WAL", and why use it?');
    assert.equal(dstCards.cards[0].hint, 'SQLite journal mode');

    // Some programs put a space before a quoted field. Its comma is still part of the text.
    const spaced = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Spaced' }) })
    ).json()) as { id: string };
    const spacedImport = await app.request(`/api/transfer/stacks/${spaced.id}/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ format: 'csv', content: 'front,back\n"hello, there", "a, b"' }),
    });
    assert.equal(spacedImport.status, 201);
    const spacedRows = await handle.db.select().from(cards).where(eq(cards.stackId, spaced.id));
    assert.deepEqual(spacedRows.map((r) => [r.front, r.back]), [['hello, there', 'a, b']]);

    // Cards have no tags: an export has no tags field, and a file with tags still imports.
    const plain = JSON.parse(jsonText).cards[0];
    assert.equal('tags' in plain, false);
    const third = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Third' }) })
    ).json()) as { id: string };
    const withTags = JSON.stringify({ cards: [{ front: 'Tagged card', back: 'x', tags: 'sqlite db' }] });
    const imported = await app.request(`/api/transfer/stacks/${third.id}/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ format: 'json', content: withTags }),
    });
    assert.equal(imported.status, 201);
    const thirdRows = await handle.db.select().from(cards).where(eq(cards.stackId, third.id));
    assert.deepEqual(thirdRows.map((r) => r.front), ['Tagged card']);
  } finally {
    handle.close();
  }
});

test('stats count days from 4 AM in the user time zone, with a 21-day line for mature cards', async () => {
  const { stacks, cards, reviewLogs } = await import('../db/schema.js');
  const { createInitialFsrsFields } = await import('../services/fsrs.js');
  const { studyDayBounds } = await import('../services/studyPlan.js');
  const handle = openDatabase(':memory:');
  try {
    const zone = 'Europe/Istanbul';
    await handle.db.insert(users).values({
      id: 'usr_s',
      displayName: 'Stat',
      role: 'admin',
      preferencesJson: JSON.stringify({ ...DEFAULT_USER_PREFERENCES, timeZone: zone }),
      aiAccessMode: 'off',
      createdAt: 1,
    });
    const session = await createSession(handle.db, testConfig, 'usr_s');
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const app = createApp(testConfig, handle);

    const now = Date.now();
    const DAY = 86_400_000;
    const today = studyDayBounds(now, zone);
    for (const id of ['stk_a', 'stk_b']) {
      await handle.db.insert(stacks).values({ id, userId: 'usr_s', name: id, createdAt: 1, updatedAt: 1 });
    }
    const card = (id: string, stackId: string, extra: Record<string, unknown>) =>
      handle.db.insert(cards).values({
        id,
        stackId,
        userId: 'usr_s',
        front: id,
        ...createInitialFsrsFields(1),
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      });
    await card('new', 'stk_a', {});
    await card('mature', 'stk_a', { state: 2, scheduledDays: 30, reps: 5, due: today.start + 2 * DAY + 3_600_000 });
    await card('young', 'stk_a', { state: 2, scheduledDays: 5, reps: 3, due: now - DAY });
    await card('paused', 'stk_a', { state: 2, scheduledDays: 5, reps: 3, due: now - DAY, suspended: true });
    await card('learn', 'stk_b', { state: 1, reps: 1, due: now - 60_000 });

    let n = 0;
    const log = (at: number, stateBefore: number, rating: number, mode: 'fsrs' | 'free' = 'fsrs') =>
      handle.db.insert(reviewLogs).values({
        id: `log_${n++}`,
        cardId: 'young',
        userId: 'usr_s',
        rating,
        mode,
        elapsedMs: 60_000,
        stateBefore,
        stateAfter: 2,
        reviewedAt: at,
      });
    const todayAt = Math.min(now, today.start + 60_000);
    await log(todayAt, 2, 3);
    await log(todayAt, 2, 1);
    await log(todayAt, 2, 3, 'free');
    await log(today.start - 3_600_000, 0, 3); // 3 AM today: still yesterday's study day
    await log(today.start - DAY - 3_600_000, 2, 4); // two study days ago
    await log(today.start - 4 * DAY, 2, 3); // after a gap, so not part of the streak
    // An older run of four days (free practice: activity, but no retention).
    for (const d of [10, 11, 12, 13]) await log(today.start - d * DAY + 5 * 3_600_000, 2, 3, 'free');

    const stats = (await (await app.request('/api/stats', { headers })).json()) as {
      retentionRate: number;
      retentionAnswers: number;
      todayCount: number;
      todayMinutes: number;
      streakDays: number;
      bestStreakDays: number;
      forecast: { count: number }[];
      heatmap: { count: number }[];
      maturity: { mature: number; learning: number; newCards: number; total: number };
      stackHealth: { id: string; dueCount: number; totalCards: number; retentionRate: number | null }[];
    };

    assert.deepEqual([stats.todayCount, stats.todayMinutes], [3, 3]);
    assert.equal(stats.streakDays, 3);
    // The older run is longer than the current one.
    assert.equal(stats.bestStreakDays, 4);
    assert.deepEqual(stats.heatmap.slice(-3).map((h) => h.count), [1, 1, 3]);
    // Review-state answers only: 3 of 4 were not "Again".
    assert.equal(stats.retentionRate, 75);
    assert.equal(stats.retentionAnswers, 4);
    // Day 0: the overdue young card and the learning card. New and paused cards do not count.
    assert.equal(stats.forecast[0].count, 2);
    assert.equal(stats.forecast[2].count, 1);
    assert.deepEqual(stats.maturity, { mature: 1, learning: 3, newCards: 1, total: 5 });
    const a = stats.stackHealth.find((s) => s.id === 'stk_a')!;
    const b = stats.stackHealth.find((s) => s.id === 'stk_b')!;
    assert.deepEqual([a.totalCards, a.dueCount, b.dueCount], [4, 2, 1]);
  } finally {
    handle.close();
  }
});

test('the activity query groups reviews by 15 minutes (one row per group, not per review)', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
    });
    await handle.db.insert(stacksTable).values({ id: 's1', userId: 'u1', name: 'S', createdAt: 1, updatedAt: 1 });
    await handle.db.insert(cards).values({ id: 'c1', stackId: 's1', userId: 'u1', front: 'f', due: 1, createdAt: 1, updatedAt: 1 });
    const start = Date.UTC(2026, 11, 1, 10, 0);
    // 100 reviews in the first 15 minutes, 50 in the next 15 minutes.
    const times = [...Array.from({ length: 100 }, (_, i) => start + i * 8000), ...Array.from({ length: 50 }, (_, i) => start + 15 * 60_000 + i * 1000)];
    await handle.db.insert(reviewLogs).values(
      times.map((t, i) => ({ id: `r${i}`, cardId: 'c1', userId: 'u1', rating: 3, stateBefore: 2, stateAfter: 2, reviewedAt: t })),
    );
    const rows = (await activityBuckets(handle.db, 'u1')).sort((a, b) => a.bucket - b.bucket);
    assert.deepEqual(rows.map((r) => r.n), [100, 50]);
    assert.equal(rows[0].bucket * 15 * 60_000, start);
  } finally {
    handle.close();
  }
});

test('a card file with too many entries is refused before validation, quickly and with little memory', async () => {
  const { jsonTransferAdapter, MAX_IMPORT_CARDS, TooManyCardsError } = await import('../services/transfer/index.js');
  const before = process.memoryUsage().rss;
  const started = performance.now();
  // About 6 MB of wrong entries: Zod would create one error object for each of them.
  assert.throws(() => jsonTransferAdapter.parse(JSON.stringify({ cards: new Array(3_000_000).fill(1) })), TooManyCardsError);
  assert.throws(() => jsonTransferAdapter.parse(JSON.stringify(new Array(MAX_IMPORT_CARDS + 1).fill({ front: 'a' }))), TooManyCardsError);
  const grew = process.memoryUsage().rss - before;
  assert.ok(grew < 300 * 1024 * 1024, `memory grew by ${Math.round(grew / 1e6)} MB`);
  assert.ok(performance.now() - started < 2000);
  // The limit itself still works: 5000 cards are fine.
  assert.equal(jsonTransferAdapter.parse(JSON.stringify(new Array(MAX_IMPORT_CARDS).fill({ front: 'a' }))).cards.length, MAX_IMPORT_CARDS);
});

test('CSV uses the named columns and keeps quotes in unquoted text', async () => {
  const { csvTransferAdapter } = await import('../services/transfer/index.js');
  const { cards } = csvTransferAdapter.parse('front,back,paused\nSay "Hi",Hello,yes');
  assert.deepEqual(cards, [{ front: 'Say "Hi"', back: 'Hello', hint: '', cardType: 'basic', suspended: true }]);
});
