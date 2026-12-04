import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { aiKeys, aiUsageLogs, cards, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { DraftGenerationError, toDraftUsage, type DraftGeneratorFn } from '../services/ai.js';

const testConfig = loadConfig({
  REVERB_SECRET: '0123456789abcdef0123456789abcdef',
  APP_URL: 'http://localhost:3000',
});

test('AI keys are encrypted at rest, drafts land in staging without saving cards, and budget caps enforce 429', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_ai',
      displayName: 'Admin',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'shared',
      monthlyBudgetCents: 1, // $0.01 cap to trigger budget limit on second call
      monthlyTokenCap: 50000,
      createdAt: Date.now(),
    });

    const ses = await createSession(handle.db, testConfig, 'usr_ai');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}`,
    };

    const mockGenerator: DraftGeneratorFn = async (params) => {
      assert.equal(params.apiKey, 'sk-secret-provider-key-999');
      return {
        suggestedStackName: 'Economics',
        cards: [
          {
            cardType: 'basic',
            front: 'iron out',
            back: 'Resolve small remaining details.',
            hint: 'Before shipping',
          },
        ],
        inputTokens: 1000,
        outputTokens: 500,
        costMicroUsd: 15_000, // $0.015 (exceeds $0.01 cap for next request)
        estimated: true,
      };
    };

    const app = createApp(testConfig, handle, { aiGenerator: mockGenerator });

    // 1. Admin saves server AI key
    const putKey = await app.request('/api/admin/ai-key', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        provider: 'openrouter',
        model: 'anthropic/claude-3.5-haiku',
        apiKey: 'sk-secret-provider-key-999',
      }),
    });
    assert.equal(putKey.status, 200);

    // Raw key must NEVER appear in DB
    const storedKeys = await handle.db.select().from(aiKeys);
    assert.equal(storedKeys.length, 1);
    assert.notEqual(storedKeys[0].encryptedKey, 'sk-secret-provider-key-999');

    // 2. First draft succeeds and returns staged cards WITHOUT inserting into cards table
    const draft1 = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'English phrasal verbs', style: 'mixed', count: 3 }),
    });
    assert.equal(draft1.status, 200);
    const body1 = (await draft1.json()) as { suggestedStackName: string | null; cards: { front: string }[] };
    assert.equal(body1.suggestedStackName, 'Economics');
    assert.equal(body1.cards.length, 1);
    assert.equal(body1.cards[0].front, 'iron out');

    const savedCards = await handle.db.select().from(cards);
    assert.equal(savedCards.length, 0);

    // 3. Second draft is blocked with 429 because monthly budget ($0.01) was exceeded
    const draft2 = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'More phrasal verbs', style: 'mixed', count: 3 }),
    });
    assert.equal(draft2.status, 429);
  } finally {
    handle.close();
  }
});

function memberRow(id: string, role: 'admin' | 'member', extra: Partial<typeof users.$inferInsert> = {}) {
  return {
    id,
    displayName: id,
    role,
    preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
    aiAccessMode: 'off' as const,
    createdAt: Date.now(),
    ...extra,
  };
}

test('shared-key grant is separate from the member choice, so a member can switch sources and back', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values([memberRow('usr_admin', 'admin'), memberRow('usr_member', 'member')]);
    const adminSes = await createSession(handle.db, testConfig, 'usr_admin');
    const memberSes = await createSession(handle.db, testConfig, 'usr_member');
    const as = (raw: string) => ({ 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${raw}` });
    const app = createApp(testConfig, handle);
    const setMode = (mode: string) =>
      app.request('/api/ai/config', { method: 'PUT', headers: as(memberSes.rawToken), body: JSON.stringify({ aiAccessMode: mode }) });
    const grant = (sharedAllowed: boolean) =>
      app.request('/api/admin/users/usr_member/ai', {
        method: 'PATCH',
        headers: as(adminSes.rawToken),
        body: JSON.stringify({ sharedAllowed }),
      });

    // Without a grant the member cannot pick the shared key.
    assert.equal((await setMode('shared')).status, 403);

    // A grant turns AI on for a member who had it off.
    const granted = await grant(true);
    assert.equal(granted.status, 200);
    assert.deepEqual(await granted.json(), { ok: true, aiAccessMode: 'shared', sharedAllowed: true });

    // The member switches to their own key and to off, then back to shared: the grant stays.
    assert.equal((await setMode('byok')).status, 200);
    assert.equal((await setMode('off')).status, 200);
    assert.equal((await setMode('shared')).status, 200);

    const cfg = (await (await app.request('/api/ai/config', { headers: as(memberSes.rawToken) })).json()) as {
      aiAccessMode: string;
      sharedAllowed: boolean;
    };
    assert.equal(cfg.aiAccessMode, 'shared');
    assert.equal(cfg.sharedAllowed, true);

    // Revoking turns the shared source off and blocks it again.
    const revoked = await grant(false);
    assert.deepEqual(await revoked.json(), { ok: true, aiAccessMode: 'off', sharedAllowed: false });
    assert.equal((await setMode('shared')).status, 403);
  } finally {
    handle.close();
  }
});

test('a failed draft attempt that used tokens is logged, so retries count toward the budget', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values(memberRow('usr_admin', 'admin', { aiAccessMode: 'shared' }));
    const ses = await createSession(handle.db, testConfig, 'usr_admin');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` };

    let calls = 0;
    const flakyGenerator: DraftGeneratorFn = async () => {
      calls += 1;
      if (calls === 1) {
        throw new DraftGenerationError(new Error('No object generated: response did not match schema.'), {
          inputTokens: 400,
          outputTokens: 300,
          costMicroUsd: 200,
          estimated: true,
        });
      }
      return {
        cards: [{ cardType: 'basic', front: 'Q', back: 'A', hint: '' }],
        inputTokens: 400,
        outputTokens: 300,
        costMicroUsd: 210,
        estimated: false,
      };
    };
    const app = createApp(testConfig, handle, { aiGenerator: flakyGenerator });

    await app.request('/api/admin/ai-key', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'openrouter', apiKey: 'sk-secret-provider-key-999' }),
    });

    const res = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'Photosynthesis basics' }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls, 2);

    const logs = await handle.db.select().from(aiUsageLogs);
    assert.equal(logs.length, 2);
    assert.equal(logs.reduce((sum, l) => sum + l.costMicroUsd, 0), 410);
    assert.deepEqual(logs.map((l) => l.estimated).sort(), [false, true]);
  } finally {
    handle.close();
  }
});

test('toDraftUsage uses the OpenRouter cost when present and a per-model estimate otherwise', () => {
  const exact = toDraftUsage('anthropic/claude-haiku-5.5', { inputTokens: 1000, outputTokens: 500 }, {
    openrouter: { usage: { cost: 0.00035 } },
  });
  assert.deepEqual(exact, { inputTokens: 1000, outputTokens: 500, costMicroUsd: 350, estimated: false });

  // Known model: $0.10 / $0.50 per 1M tokens -> 100 + 250 micro-USD.
  const known = toDraftUsage('claude-haiku-5-5', { inputTokens: 1000, outputTokens: 500 }, undefined);
  assert.deepEqual(known, { inputTokens: 1000, outputTokens: 500, costMicroUsd: 350, estimated: true });

  // Unknown model: the high fallback rate ($3 / $15) applies.
  const unknown = toDraftUsage('some-new-model', { inputTokens: 1000, outputTokens: 500 }, undefined);
  assert.equal(unknown.costMicroUsd, 3000 + 7500);
  assert.equal(unknown.estimated, true);
});

test('the token cap counts only estimated spend, and the 429 message names the limit', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db
      .insert(users)
      .values(memberRow('usr_admin', 'admin', { aiAccessMode: 'shared', monthlyBudgetCents: 0, monthlyTokenCap: 1000 }));
    const ses = await createSession(handle.db, testConfig, 'usr_admin');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` };

    let estimated = false;
    const generator: DraftGeneratorFn = async () => ({
      cards: [{ cardType: 'basic', front: 'Q', back: 'A', hint: '' }],
      inputTokens: 900,
      outputTokens: 600,
      costMicroUsd: 300,
      estimated,
    });
    const app = createApp(testConfig, handle, { aiGenerator: generator });
    await app.request('/api/admin/ai-key', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'openrouter', apiKey: 'sk-secret-provider-key-999' }),
    });
    const draft = () =>
      app.request('/api/ai/draft', { method: 'POST', headers, body: JSON.stringify({ notes: 'Cell biology' }) });

    // Exact-cost drafts (1,500 tokens each) pass a 1,000-token cap.
    assert.equal((await draft()).status, 200);
    assert.equal((await draft()).status, 200);

    // One estimated draft reaches the cap; the next one is refused.
    estimated = true;
    assert.equal((await draft()).status, 200);
    const blocked = await draft();
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /token cap/);
  } finally {
    handle.close();
  }
});

test('a model that stops before any answer is logged once and not retried', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values(memberRow('usr_admin', 'admin', { aiAccessMode: 'shared' }));
    const ses = await createSession(handle.db, testConfig, 'usr_admin');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` };
    let calls = 0;
    const generator: DraftGeneratorFn = async () => {
      calls += 1;
      throw new DraftGenerationError(new Error('No output generated.'), {
        inputTokens: 700, outputTokens: 4000, costMicroUsd: 2070, estimated: true,
      });
    };
    const app = createApp(testConfig, handle, { aiGenerator: generator });
    await app.request('/api/admin/ai-key', {
      method: 'PUT', headers, body: JSON.stringify({ provider: 'openrouter', apiKey: 'sk-secret-provider-key-999' }),
    });
    const res = await app.request('/api/ai/draft', { method: 'POST', headers, body: JSON.stringify({ notes: 'Long notes' }) });
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as { error: string }).error, /stopped before it wrote the cards/);
    assert.equal(calls, 1);
    const logs = await handle.db.select().from(aiUsageLogs);
    assert.deepEqual(logs.map((l) => l.costMicroUsd), [2070]);
  } finally {
    handle.close();
  }
});
