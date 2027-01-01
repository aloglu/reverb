import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { userPreferencesSchema } from '@reverb/shared/schemas';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { allocateStudyCards } from '../services/studyPlan.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
const MIN = 60_000;
const LIMITS = { newPerDay: 20, reviewsPerDay: 200 };

async function setup() {
  const handle = openDatabase(':memory:');
  await handle.db.insert(users).values({
    id: 'usr_1',
    displayName: 'Alex',
    role: 'admin',
    preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
    aiAccessMode: 'off',
    createdAt: Date.now(),
  });
  const session = await createSession(handle.db, config, 'usr_1');
  const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
  const app = createApp(config, handle);
  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await app.request(path, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const stack = await call('/api/stacks', { method: 'POST', body: { name: 'Requeue' } });
  return { handle, call, stackId: stack.json.id as string };
}

test('learn ahead: learning cards due within the limit come last; later ones do not', () => {
  const now = 1_000_000_000_000;
  const dayEnd = now + 12 * 60 * MIN;
  const candidates = [
    { id: 'soon', stackId: 's', state: 1, due: now + 5 * MIN, createdAt: 1 },
    { id: 'later', stackId: 's', state: 3, due: now + 30 * MIN, createdAt: 2 },
    { id: 'learning-now', stackId: 's', state: 1, due: now - MIN, createdAt: 3 },
    { id: 'review', stackId: 's', state: 2, due: now - MIN, createdAt: 4 },
    { id: 'new', stackId: 's', state: 0, due: now, createdAt: 5 },
  ];
  const plan = (aheadMs: number) =>
    allocateStudyCards(candidates, new Map(), () => LIMITS, null, now, dayEnd, aheadMs);
  assert.deepEqual(plan(20 * MIN), ['learning-now', 'review', 'new', 'soon']);
  assert.deepEqual(plan(40 * MIN), ['learning-now', 'review', 'new', 'soon', 'later']);
  assert.deepEqual(plan(0), ['learning-now', 'review', 'new']);
});

test('the learn ahead limit is a preference: default 20 minutes, 0 to 1440 allowed', async () => {
  // Old saved preferences without the field get the default.
  const { timeZone } = DEFAULT_USER_PREFERENCES;
  assert.equal(userPreferencesSchema.parse({ timeZone }).learnAheadMinutes, 20);

  const { handle, call } = await setup();
  try {
    assert.equal((await call('/api/me/preferences', { method: 'PATCH', body: { learnAheadMinutes: 0 } })).status, 200);
    const ok = await call('/api/me/preferences', { method: 'PATCH', body: { learnAheadMinutes: 45 } });
    assert.equal(ok.json.preferences.learnAheadMinutes, 45);
    for (const bad of [-1, 1441, 2.5, '20']) {
      assert.equal((await call('/api/me/preferences', { method: 'PATCH', body: { learnAheadMinutes: bad } })).status, 400, String(bad));
    }
  } finally {
    handle.close();
  }
});

test('an answer that leaves a card in a learning step tells the app when it comes back', async () => {
  const { handle, call, stackId } = await setup();
  try {
    const card = await call('/api/cards', { method: 'POST', body: { stackId, front: 'Q', back: 'A' } });
    const id = card.json.id as string;

    // New card, Again: the first learning step (1 minute).
    const before = Date.now();
    const again = await call('/api/study/review', { method: 'POST', body: { cardId: id, rating: 1 } });
    assert.equal(again.status, 200);
    assert.ok(again.json.requeue, 'requeue expected');
    assert.ok(Math.abs(again.json.requeue.due - (before + MIN)) < 5_000, 'due in about 1 minute');
    assert.equal(again.json.requeue.due, again.json.nextDue);
    assert.deepEqual(Object.keys(again.json.requeue.intervals).sort(), ['1', '2', '3', '4']);

    // The card is in learning and due in 1 minute: the queue shows it now (learn ahead), and the
    // stack list counts it.
    const queue = await call(`/api/study/queue?stackId=${stackId}`);
    assert.deepEqual(queue.json.queue.map((c: { id: string }) => c.id), [id]);
    const list = await call('/api/stacks');
    assert.equal(list.json.stacks[0].dueCount, 1);
    assert.equal(list.json.totalDue, 1);

    // With the limit at 0, the card waits for its due time.
    await call('/api/me/preferences', { method: 'PATCH', body: { learnAheadMinutes: 0 } });
    assert.deepEqual((await call(`/api/study/queue?stackId=${stackId}`)).json.queue, []);
    assert.equal((await call('/api/stacks')).json.totalDue, 0);

    // Easy graduates the card: it does not come back today.
    const easy = await call('/api/study/review', { method: 'POST', body: { cardId: id, rating: 4 } });
    assert.equal(easy.json.requeue, null);

    // Free Practice does not change the schedule, so nothing comes back.
    const free = await call('/api/study/review', { method: 'POST', body: { cardId: id, rating: 1, mode: 'free' } });
    assert.equal(free.json.requeue, undefined);
  } finally {
    handle.close();
  }
});
