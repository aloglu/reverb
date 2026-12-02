import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { users } from '../db/schema.js';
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

test('JSON and CSV transfer adapters round-trip cards with commas, quotes, and tags', async () => {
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
        tags: ['sqlite', 'db'],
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
    assert.deepEqual(await impCsv.json(), { imported: 1 });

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

    const dstCards = (await (await app.request(`/api/cards?stackId=${dst.id}`, { headers })).json()) as {
      cards: { front: string; tags: string[] }[];
    };
    assert.equal(dstCards.cards.length, 2);
    assert.equal(dstCards.cards[0].front, 'What is "WAL", and why use it?');
    assert.deepEqual(dstCards.cards[0].tags.sort(), ['db', 'sqlite']);
  } finally {
    handle.close();
  }
});
