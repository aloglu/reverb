import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase, SCHEMA_VERSION } from '../db/client.js';
import { createApp } from '../index.js';
import { cards, reviewLogs, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { eq } from 'drizzle-orm';

const testConfig = loadConfig({
  REVERB_SECRET: '0123456789abcdef0123456789abcdef',
  APP_URL: 'http://localhost:3000',
});

test('stacks, cards, FSRS review, Free Practice, and batch actions work end-to-end', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_1',
      displayName: 'Alex',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_1');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`,
    };
    const app = createApp(testConfig, handle);

    // 1. Create stack
    const stkRes = await app.request('/api/stacks', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Phrasal Verbs', tabColor: 'accent' }),
    });
    assert.equal(stkRes.status, 201);
    const { id: stackId } = (await stkRes.json()) as { id: string };

    // 2. Create Cloze card (auto-detected from {{...}})
    const cardRes = await app.request('/api/cards', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        stackId,
        front: 'We had to {{gloss over}} the details.',
        back: 'Treat briefly.',
        hint: 'Skip over tricky parts',
      }),
    });
    assert.equal(cardRes.status, 201);
    const { id: cardId, cardType } = (await cardRes.json()) as { id: string; cardType: string };
    assert.equal(cardType, 'cloze');

    // 3. Free Practice review must NOT change FSRS state
    const beforeCard = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];
    const freeRes = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cardId, rating: 4, mode: 'free', recallMode: 'flip', elapsedMs: 1200 }),
    });
    assert.equal(freeRes.status, 200);
    const afterFreeCard = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];
    assert.equal(afterFreeCard.reps, beforeCard.reps);
    assert.equal(afterFreeCard.due, beforeCard.due);

    // 4. FSRS review MUST advance reps and due date and append review_logs
    const fsrsRes = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cardId, rating: 4, mode: 'fsrs', recallMode: 'type', elapsedMs: 2400 }),
    });
    assert.equal(fsrsRes.status, 200);
    const afterFsrsCard = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];
    assert.equal(afterFsrsCard.reps, 1);
    assert.ok(afterFsrsCard.due > beforeCard.due);

    const logs = await handle.db.select().from(reviewLogs);
    assert.equal(logs.length, 2);

    // 5. Batch suspend
    const batchRes = await app.request('/api/cards/batch', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cardIds: [cardId], action: 'suspend' }),
    });
    assert.equal(batchRes.status, 200);
    const suspendedCard = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];
    assert.equal(suspendedCard.suspended, true);

    // 6. PATCH card with non-owned stackId must return 404
    const badMove = await app.request(`/api/cards/${cardId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ stackId: 'stk_not_owned' }),
    });
    assert.equal(badMove.status, 404);

    // 7. Unknown /api/* path must return JSON 404 (not SPA HTML)
    const missingApi = await app.request('/api/does-not-exist', { headers });
    assert.equal(missingApi.status, 404);
    assert.deepEqual(await missingApi.json(), { error: 'Not found' });
  } finally {
    handle.close();
  }
});

test('duplicate review with same clientReviewId is idempotent and migrations set user_version', async () => {
  const handle = openDatabase(':memory:');
  try {
    const versionRow = handle.sqlite.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(versionRow.user_version, SCHEMA_VERSION);

    await handle.db.insert(users).values({
      id: 'usr_dup',
      displayName: 'Sam',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_dup');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`,
    };
    const app = createApp(testConfig, handle);

    // Health endpoint returns status only (no rpId/origin)
    const healthRes = await app.request('/api/health');
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok', db: 'ok' });

    const stkRes = await app.request('/api/stacks', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Idempotency', tabColor: 'accent' }),
    });
    const { id: stackId } = (await stkRes.json()) as { id: string };

    const cardRes = await app.request('/api/cards', {
      method: 'POST',
      headers,
      body: JSON.stringify({ stackId, front: 'Q', back: 'A' }),
    });
    const { id: cardId } = (await cardRes.json()) as { id: string };

    const reviewPayload = {
      cardId,
      rating: 3,
      mode: 'fsrs',
      recallMode: 'flip',
      elapsedMs: 1500,
      clientReviewedAt: Date.now(),
      clientReviewId: 'crev_test_retry_1',
    };

    const first = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify(reviewPayload),
    });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { ok: boolean; nextDue: number };
    const afterFirst = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];

    // Simulate lost server reply: client retries exact same review payload
    const second = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify(reviewPayload),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { ok: boolean; nextDue: number };
    const afterSecond = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];

    assert.equal(secondBody.ok, true);
    assert.equal(secondBody.nextDue, firstBody.nextDue);
    assert.equal(afterSecond.reps, afterFirst.reps);
    assert.equal(afterSecond.due, afterFirst.due);

    const logs = await handle.db.select().from(reviewLogs).where(eq(reviewLogs.cardId, cardId));
    assert.equal(logs.length, 1);
  } finally {
    handle.close();
  }
});

test('POST /api/study/undo restores previous FSRS state, removes log, and rejects out-of-order undo', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_undo',
      displayName: 'Undo User',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_undo');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`,
    };
    const app = createApp(testConfig, handle);

    const stkRes = await app.request('/api/stacks', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Undo Deck' }),
    });
    const { id: stackId } = (await stkRes.json()) as { id: string };

    const cardRes = await app.request('/api/cards', {
      method: 'POST',
      headers,
      body: JSON.stringify({ stackId, front: 'Hello', back: 'World' }),
    });
    const { id: cardId } = (await cardRes.json()) as { id: string };
    const initial = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];

    // 1. First FSRS review
    const rev1 = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cardId,
        rating: 4,
        mode: 'fsrs',
        recallMode: 'flip',
        elapsedMs: 1000,
        clientReviewId: 'crev_undo_1',
      }),
    });
    assert.equal(rev1.status, 200);
    const rev1Body = (await rev1.json()) as { ok: boolean; reviewLogId: string };
    assert.ok(rev1Body.reviewLogId);

    // 2. Second review (Free Practice) on same card
    const rev2 = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cardId,
        rating: 2,
        mode: 'free',
        recallMode: 'flip',
        elapsedMs: 500,
        clientReviewId: 'crev_undo_2',
      }),
    });
    assert.equal(rev2.status, 200);

    // 3. Attempting to undo the older review (rev1) out of order must fail with 409
    const outOfOrder = await app.request('/api/study/undo', {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientReviewId: 'crev_undo_1' }),
    });
    assert.equal(outOfOrder.status, 409);

    // 4. Undo latest review (Free Practice) succeeds and removes only its log
    const undo2 = await app.request('/api/study/undo', {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientReviewId: 'crev_undo_2' }),
    });
    assert.equal(undo2.status, 200);

    // 5. Now undoing rev1 succeeds and restores exact initial FSRS fields
    const undo1 = await app.request('/api/study/undo', {
      method: 'POST',
      headers,
      body: JSON.stringify({ reviewLogId: rev1Body.reviewLogId }),
    });
    assert.equal(undo1.status, 200);
    const undo1Body = (await undo1.json()) as { ok: boolean; cardId: string; intervals: Record<number, string> };
    assert.equal(undo1Body.cardId, cardId);
    assert.ok(undo1Body.intervals[3]);

    const restored = (await handle.db.select().from(cards).where(eq(cards.id, cardId)))[0];
    assert.equal(restored.reps, initial.reps);
    assert.equal(restored.due, initial.due);
    assert.equal(restored.stability, initial.stability);
    assert.equal(restored.difficulty, initial.difficulty);
    assert.equal(restored.state, initial.state);
    assert.equal(restored.lastReview, initial.lastReview);

    const remainingLogs = await handle.db.select().from(reviewLogs).where(eq(reviewLogs.cardId, cardId));
    assert.equal(remainingLogs.length, 0);
  } finally {
    handle.close();
  }
});

test('the study queue and the stack due counts follow the daily new-card limit', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_limits',
      displayName: 'Sam',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_limits');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const app = createApp(testConfig, handle);

    const stk = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Imported' }) })
    ).json()) as { id: string };
    for (let i = 0; i < 25; i++) {
      await app.request('/api/cards', {
        method: 'POST',
        headers,
        body: JSON.stringify({ stackId: stk.id, front: `Q${i}`, back: `A${i}` }),
      });
    }

    const counts = async () =>
      (await (await app.request('/api/stacks', { headers })).json()) as {
        stacks: { dueCount: number }[];
        totalDue: number;
      };
    const queue = async () =>
      (await (await app.request(`/api/study/queue?stackId=${stk.id}&limit=100`, { headers })).json()) as {
        queue: { id: string }[];
      };

    // 25 new cards, but only 20 are introduced today.
    assert.equal((await queue()).queue.length, 20);
    assert.deepEqual([(await counts()).stacks[0].dueCount, (await counts()).totalDue], [20, 20]);

    // Answer one new card: it leaves the new queue, and one fewer new card is left for today.
    const first = (await queue()).queue[0];
    const res = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cardId: first.id, rating: 3, mode: 'fsrs' }),
    });
    assert.equal(res.status, 200);
    // 19 new cards are left. The answered card is in its 10-minute learning step: within the
    // learn ahead limit (20 min), so it is still in the queue, last.
    const after = (await queue()).queue;
    assert.equal(after.length, 20);
    assert.equal(after.at(-1)!.id, first.id);
    assert.equal((await counts()).totalDue, 20);

    // Lowering the Default preset's limit applies at once: 4 new cards, and the card in learning.
    const { presets } = (await (await app.request('/api/presets', { headers })).json()) as { presets: { id: string }[] };
    await app.request(`/api/presets/${presets[0].id}`, { method: 'PATCH', headers, body: JSON.stringify({ newPerDay: 5 }) });
    assert.equal((await queue()).queue.length, 5);

    // With the limit at 0, the card in learning waits: only the new cards are left.
    await app.request('/api/me/preferences', { method: 'PATCH', headers, body: JSON.stringify({ learnAheadMinutes: 0 }) });
    assert.equal((await queue()).queue.length, 4);
    assert.equal((await counts()).totalDue, 4);
  } finally {
    handle.close();
  }
});

test('the 8th lapse marks a card as a leech', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_leech',
      displayName: 'Lee',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_leech');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const app = createApp(testConfig, handle);

    const stk = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Hard' }) })
    ).json()) as { id: string };
    const card = (await (
      await app.request('/api/cards', { method: 'POST', headers, body: JSON.stringify({ stackId: stk.id, front: 'Q', back: 'A' }) })
    ).json()) as { id: string };

    // Make it a review card that was already forgotten 7 times and is due now.
    const now = Date.now();
    await handle.db
      .update(cards)
      .set({ state: 2, lapses: 7, reps: 20, stability: 3, difficulty: 8, scheduledDays: 3, due: now - 1000, lastReview: now - 3 * 86_400_000 })
      .where(eq(cards.id, card.id));

    const res = await app.request('/api/study/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ cardId: card.id, rating: 1, mode: 'fsrs' }),
    });
    const body = (await res.json()) as { leech: boolean; lapses: number };
    assert.deepEqual([body.leech, body.lapses], [true, 8]);

    const list = (await (await app.request(`/api/cards?stackId=${stk.id}`, { headers })).json()) as {
      cards: { isLeech: boolean }[];
    };
    assert.equal(list.cards[0].isLeech, true);
  } finally {
    handle.close();
  }
});

test('reviews sent at the same time all succeed', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_burst',
      displayName: 'Pat',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_burst');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const app = createApp(testConfig, handle);
    const stk = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Burst' }) })
    ).json()) as { id: string };
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await app.request('/api/cards', {
        method: 'POST',
        headers,
        body: JSON.stringify({ stackId: stk.id, front: `Q${i}`, back: 'A' }),
      });
      ids.push(((await res.json()) as { id: string }).id);
    }

    // A phone that comes back online sends its queued reviews together.
    const results = await Promise.all(
      ids.map((cardId) =>
        app.request('/api/study/review', {
          method: 'POST',
          headers,
          body: JSON.stringify({ cardId, rating: 3, mode: 'fsrs' }),
        }),
      ),
    );
    assert.deepEqual(results.map((r) => r.status), new Array(10).fill(200));
    assert.equal((await handle.db.select().from(reviewLogs)).length, 10);
  } finally {
    handle.close();
  }
});

test('POST /api/cards/bulk creates all cards in one request and detects cloze type', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_bulk',
      displayName: 'Bulk',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_bulk');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const app = createApp(testConfig, handle);

    const stk = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Vocab' }) })
    ).json()) as { id: string };

    const res = await app.request('/api/cards/bulk', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        stackId: stk.id,
        cards: [
          { front: 'Acrimonious', back: 'Angry and bitter' },
          { front: 'The {{mitochondria}} power the cell', back: '' },
        ],
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { ids: string[]; count: number };
    assert.equal(body.count, 2);
    assert.equal(body.ids.length, 2);

    const saved = await handle.db.select().from(cards).where(eq(cards.stackId, stk.id));
    assert.equal(saved.length, 2);
    assert.equal(saved.find((c) => c.front === 'Acrimonious')?.cardType, 'basic');
    assert.equal(saved.find((c) => c.front.includes('{{mitochondria}}'))?.cardType, 'cloze');
  } finally {
    handle.close();
  }
});

test('Free Practice gives all the cards that are not paused, shuffled, with no daily limit', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_free',
      displayName: 'Free',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, testConfig, 'usr_free');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const app = createApp(testConfig, handle);
    const stk = (await (
      await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Large' }) })
    ).json()) as { id: string };
    const made = (await (
      await app.request('/api/cards/bulk', {
        method: 'POST',
        headers,
        body: JSON.stringify({ stackId: stk.id, cards: Array.from({ length: 80 }, (_, i) => ({ front: `Card ${i}`, back: 'x' })) }),
      })
    ).json()) as { ids: string[] };
    await handle.db.update(cards).set({ suspended: true }).where(eq(cards.id, made.ids[0]));

    const ids = async (mode: string) => {
      const res = await app.request(`/api/study/queue?mode=${mode}&stackId=${stk.id}`, { headers });
      return ((await res.json()) as { queue: { id: string }[] }).queue.map((c) => c.id);
    };
    const [one, two] = [await ids('free'), await ids('free')];
    assert.deepEqual([...one].sort(), made.ids.slice(1).sort());
    assert.notDeepEqual(one, two, 'a new order each time');
    assert.equal((await ids('fsrs')).length, 20, 'daily review keeps its limits');
  } finally {
    handle.close();
  }
});
