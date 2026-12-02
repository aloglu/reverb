import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { aiKeys, cards, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import type { DraftGeneratorFn } from '../services/ai.js';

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
            tags: ['english'],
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
