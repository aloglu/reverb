import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { studyDayBounds } from '../services/studyPlan.js';

interface StacksBody {
  totalDue: number;
  stacks: { id: string; lastReviewAt: number | null; nextDueAt: number | null }[];
  today: { reviewed: number; msPerCard: number | null; nextDueAt: number | null; limitReached: boolean };
}

test('the home screen data: last review per stack, answers today, time per card, next due, limit', async () => {
  const handle = openDatabase(':memory:');
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
  try {
    const now = Date.now();
    await handle.db.insert(users).values({
      id: 'usr_t',
      displayName: 'Today',
      role: 'admin',
      preferencesJson: JSON.stringify({ ...DEFAULT_USER_PREFERENCES, timeZone: 'UTC' }),
      aiAccessMode: 'off',
      createdAt: now,
    });
    const sess = await createSession(handle.db, cfg, 'usr_t');
    const app = createApp(cfg, handle);
    const get = async () =>
      (await (await app.request('/api/stacks', { headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` } })).json()) as StacksBody;

    // No answers yet: no estimate, no last review.
    handle.sqlite.exec(`
      INSERT INTO stacks (id, user_id, name, created_at, updated_at) VALUES ('stk_a', 'usr_t', 'A', 1, 1), ('stk_b', 'usr_t', 'B', 2, 2);
      INSERT INTO cards (id, stack_id, user_id, front, due, state, scheduled_days, created_at, updated_at) VALUES
        ('crd_soon', 'stk_a', 'usr_t', 'soon', ${now + 3 * 86_400_000}, 2, 3, 1, 1),
        ('crd_late', 'stk_a', 'usr_t', 'late', ${now + 5 * 86_400_000}, 2, 9, 1, 1);
    `);
    let body = await get();
    assert.equal(body.totalDue, 0);
    // A review card shows from the start of the study day it falls in (4 AM), not at its exact time.
    const reviewFrom = studyDayBounds(now + 3 * 86_400_000, 'UTC').start;
    assert.deepEqual(body.today, { reviewed: 0, msPerCard: null, nextDueAt: reviewFrom, limitReached: false });
    assert.equal(body.stacks.find((s) => s.id === 'stk_a')!.nextDueAt, reviewFrom);
    assert.equal(body.stacks.find((s) => s.id === 'stk_b')!.nextDueAt, null);

    // A learning card shows when it is within the learn ahead limit (20 minutes by default).
    handle.sqlite.exec(`
      INSERT INTO cards (id, stack_id, user_id, front, due, state, scheduled_days, created_at, updated_at) VALUES
        ('crd_learn', 'stk_a', 'usr_t', 'learn', ${now + 2 * 3600_000}, 1, 0, 1, 1);
    `);
    body = await get();
    const aheadMs = DEFAULT_USER_PREFERENCES.learnAheadMinutes * 60_000;
    assert.equal(body.today.nextDueAt, now + 2 * 3600_000 - aheadMs);
    assert.equal(body.stacks.find((s) => s.id === 'stk_a')!.lastReviewAt, null);

    // Twelve answers in the last minutes: ten fast, two very slow. The median ignores the slow ones.
    const rows = Array.from({ length: 12 }, (_, i) => {
      const ms = i < 10 ? 6000 : 600_000;
      return `('rl_${i}', 'crd_soon', 'usr_t', 3, 'fsrs', ${ms}, 2, 2, ${now - 60_000 + i})`;
    });
    handle.sqlite.exec(
      `INSERT INTO review_logs (id, card_id, user_id, rating, mode, elapsed_ms, state_before, state_after, reviewed_at) VALUES ${rows.join(',')};`,
    );
    body = await get();
    assert.equal(body.today.reviewed, 12);
    assert.equal(body.today.msPerCard, 6000);
    assert.equal(body.stacks.find((s) => s.id === 'stk_a')!.lastReviewAt, now - 60_000 + 11);
    assert.equal(body.stacks.find((s) => s.id === 'stk_b')!.lastReviewAt, null);

    // A learned card that is due, but today's review limit for its stack is 0: nothing shows, and the limit says why.
    handle.sqlite.exec(`
      INSERT INTO cards (id, stack_id, user_id, front, due, state, scheduled_days, created_at, updated_at) VALUES
        ('crd_now', 'stk_b', 'usr_t', 'now', ${now - 3600_000}, 2, 4, 1, 1);
    `);
    body = await get();
    assert.equal(body.totalDue, 1);
    assert.equal(body.today.limitReached, false);
    const limit = await app.request('/api/stacks/stk_b', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` },
      body: JSON.stringify({ reviewLimitToday: 0 }),
    });
    assert.equal(limit.status, 200);
    body = await get();
    assert.equal(body.totalDue, 0);
    assert.equal(body.today.limitReached, true);
    // The limit was for today only: the card comes back with the next study day.
    assert.equal(body.stacks.find((s) => s.id === 'stk_b')!.nextDueAt, studyDayBounds(now, 'UTC').end);
  } finally {
    handle.close();
  }
});
