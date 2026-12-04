import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { cards, stacks, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });

type Preset = { id: string; name: string; isDefault: boolean; newPerDay: number; desiredRetention: number; stackCount: number };
type Stack = { id: string; dueCount: number; study: { presetId: string; effective: { newPerDay: number; reviewsPerDay: number } } };

async function setup() {
  const handle = openDatabase(':memory:');
  await handle.db.insert(users).values({
    id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
  });
  const s = await createSession(handle.db, config, 'u1');
  const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${s.rawToken}` };
  const app = createApp(config, handle);
  const call = async <T>(method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };
  const makeStack = async (name: string, n: number) => {
    const { body } = await call<{ id: string }>('POST', '/api/stacks', { name });
    for (let i = 0; i < n; i++) await call('POST', '/api/cards', { stackId: body.id, front: `${name}${i}`, back: 'x' });
    return body.id;
  };
  const presets = async () => (await call<{ presets: Preset[] }>('GET', '/api/presets')).body.presets;
  const stackList = async () => (await call<{ stacks: Stack[]; totalDue: number }>('GET', '/api/stacks')).body;
  return { handle, call, makeStack, presets, stackList };
}

test('presets work as in Anki: shared options, Add, Clone, Rename, Delete', async () => {
  const { handle, call, makeStack, presets, stackList } = await setup();
  try {
    const a = await makeStack('A', 30);
    const b = await makeStack('B', 30);
    const [def] = await presets();
    assert.deepEqual([def.name, def.isDefault, def.newPerDay, def.stackCount], ['Default', true, 20, 2]);

    // A new preset has the default options; a clone copies its source.
    await call('PATCH', `/api/presets/${def.id}`, { newPerDay: 12 });
    const added = (await call<{ preset: Preset }>('POST', '/api/presets', { name: 'Languages' })).body.preset;
    const cloned = (await call<{ preset: Preset }>('POST', '/api/presets', { name: 'Copy', cloneFrom: def.id })).body.preset;
    assert.deepEqual([added.newPerDay, cloned.newPerDay], [20, 12]);
    assert.equal((await call('PATCH', `/api/presets/${added.id}`, { name: 'Words', newPerDay: 7 })).status, 200);

    // Changing a preset changes every stack that uses it.
    await call('PATCH', `/api/stacks/${a}`, { presetId: added.id });
    let list = await stackList();
    const due = (id: string) => list.stacks.find((s) => s.id === id)!.dueCount;
    assert.deepEqual([due(a), due(b)], [7, 12]);
    // "All stacks" is capped by the Default preset: 12 new cards in total.
    assert.equal(list.totalDue, 12);
    assert.equal((await presets()).find((p) => p.id === added.id)!.stackCount, 1);

    // The Default preset cannot be deleted. Deleting another one moves its stacks to Default.
    assert.equal((await call('DELETE', `/api/presets/${def.id}`)).status, 400);
    assert.equal((await call('DELETE', `/api/presets/${added.id}`)).status, 200);
    list = await stackList();
    assert.equal(list.stacks.find((s) => s.id === a)!.study.presetId, def.id);
    assert.equal(due(a), 12);

    // Another user's preset cannot be used.
    assert.equal((await call('PATCH', `/api/stacks/${a}`, { presetId: 'prs_not_mine' })).status, 404);
  } finally {
    handle.close();
  }
});

test('"Today only" beats "This stack", which beats the preset', async () => {
  const { handle, call, makeStack, stackList } = await setup();
  try {
    const a = await makeStack('A', 30);
    const effective = async () => (await stackList()).stacks[0].study.effective.newPerDay;
    assert.equal(await effective(), 20);
    await call('PATCH', `/api/stacks/${a}`, { newLimit: 8 });
    assert.equal(await effective(), 8);
    await call('PATCH', `/api/stacks/${a}`, { newLimitToday: 3 });
    assert.equal(await effective(), 3);
    assert.equal((await stackList()).stacks[0].dueCount, 3);
    const todayDay = async () => (await handle.db.select().from(stacks).where(eq(stacks.id, a)))[0].limitsTodayDay;
    assert.notEqual(await todayDay(), null);
    // Clearing the levels goes back down to the preset, and no "Today only" date stays behind.
    await call('PATCH', `/api/stacks/${a}`, { newLimitToday: null, reviewLimitToday: null });
    assert.equal(await effective(), 8);
    assert.equal(await todayDay(), null);
    // A save from the stack editor with empty "Today only" fields sets no date.
    await call('PATCH', `/api/stacks/${a}`, { name: 'A2', newLimitToday: null, reviewLimitToday: null });
    assert.equal(await todayDay(), null);
    await call('PATCH', `/api/stacks/${a}`, { newLimit: null });
    assert.equal(await effective(), 20);
  } finally {
    handle.close();
  }
});

test('reviews use the FSRS options of the card’s stack preset', async () => {
  const { handle, call, makeStack, presets } = await setup();
  try {
    const low = await makeStack('Low', 1);
    const high = await makeStack('High', 1);
    const [def] = await presets();
    await call('PATCH', `/api/presets/${def.id}`, { maximumIntervalDays: 3 });
    const capped = (await call<{ preset: Preset }>('POST', '/api/presets', { name: 'Long' })).body.preset;
    await call('PATCH', `/api/stacks/${high}`, { presetId: capped.id });

    // Make both cards mature review cards, then answer Easy.
    const now = Date.now();
    await handle.db
      .update(cards)
      .set({ state: 2, reps: 8, stability: 100, difficulty: 5, scheduledDays: 90, due: now - 1000, lastReview: now - 90 * 86_400_000 });
    const days = async (stackId: string) => {
      const [card] = await handle.db.select().from(cards).where(eq(cards.stackId, stackId));
      await call('POST', '/api/study/review', { cardId: card.id, rating: 4, mode: 'fsrs' });
      return (await handle.db.select().from(cards).where(eq(cards.id, card.id)))[0].scheduledDays;
    };
    assert.equal(await days(low), 3);
    assert.ok((await days(high)) > 3);
  } finally {
    handle.close();
  }
});

test('migration 6 moves the old study settings into a Default preset', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-presets-'));
  const dbPath = path.join(tmp, 'v5.db');
  try {
    const first = openDatabase(dbPath);
    first.sqlite.exec('DELETE FROM study_presets; PRAGMA user_version = 5;');
    first.sqlite
      .prepare("INSERT INTO users (id, display_name, role, preferences_json, ai_access_mode, created_at) VALUES ('u1', 'U', 'admin', ?, 'off', 1)")
      .run(JSON.stringify({ newCardsPerDay: 35, reviewsPerDay: 300, desiredRetention: 0.85, maximumIntervalDays: 400 }));
    first.close();

    const upgraded = openDatabase(dbPath);
    const rows = upgraded.sqlite.prepare('SELECT name, is_default, new_per_day, reviews_per_day, desired_retention, maximum_interval_days FROM study_presets').all();
    assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
      { name: 'Default', is_default: 1, new_per_day: 35, reviews_per_day: 300, desired_retention: 0.85, maximum_interval_days: 400 },
    ]);
    upgraded.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
