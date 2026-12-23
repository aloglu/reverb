import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { aiKeys, aiUsageLogs, cards, stacks, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import {
  buildDraftPrompts,
  DraftGenerationError,
  DraftTimeoutError,
  filterDuplicateDrafts,
  normalizeCardKey,
  selectExistingCardFronts,
  toDraftUsage,
  type DraftGeneratorFn,
} from '../services/ai.js';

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

test('normalizeCardKey handles Turkish letters, cloze markers, and punctuation', () => {
  assert.equal(normalizeCardKey('İstanbul'), normalizeCardKey('istanbul'));
  assert.equal(normalizeCardKey('{{mitokondri}}de enerji üretilir.'), normalizeCardKey('mitokondride enerji üretilir'));
  assert.notEqual(normalizeCardKey('ol'), normalizeCardKey('öl'));
  assert.notEqual(normalizeCardKey('şeker'), normalizeCardKey('seker'));
});

test('selectExistingCardFronts returns all cards for small stacks and balances keyword, oldest, and newest for large stacks', () => {
  const small = [
    { front: 'What is a resistor?', createdAt: 10 },
    { front: '   ', createdAt: 15 },
    { front: 'What is a resistor?', createdAt: 20 },
    { front: 'What is PWM?', createdAt: 30 },
  ];
  assert.deepEqual(selectExistingCardFronts(small, 'electronics', 500), [
    'What is a resistor?',
    'What is PWM?',
  ]);

  const large = Array.from({ length: 60 }, (_, i) => ({
    front: i === 30 ? 'Dirençler devrede akımı sınırlar' : `Card number ${String(i).padStart(2, '0')} about basic circuits`,
    createdAt: 1000 + i,
  }));
  const picked = selectExistingCardFronts(large, 'direnç hakkında pratik kartlar', 320);
  const totalChars = picked.reduce((sum, line) => sum + line.length + 1, 0);
  assert.ok(totalChars <= 320);
  // Keyword prefix match ("direnç" -> "dirençler"), oldest card (00), and newest card (59) all appear.
  assert.ok(picked.some((line) => line.includes('Dirençler')));
  assert.ok(picked.some((line) => line.includes('Card number 00')));
  assert.ok(picked.some((line) => line.includes('Card number 59')));
});

test('filterDuplicateDrafts drops stack duplicates, rephrased same-answer duplicates, and within-batch duplicates', () => {
  const res = filterDuplicateDrafts(
    [
      { front: 'İstanbul hangi kıtadadır?', back: 'Avrupa ve Asya' },
      { front: '{{Arduino}} nedir?', back: '' },
      { front: 'Arduino nedir', back: '' },
      { front: 'ESP32 nedir?', back: 'Wi-Fi ve Bluetooth destekli mikrodenetleyici' },
      { front: 'Sivas Kongresi hangi tarihte toplandı?', back: '4–11 Eylül 1919' },
      { front: 'Amasya Genelgesi hangi tarihte yayımlandı?', back: '22 Haziran 1919' },
      { front: 'Amasya Genelgesi hangi tarihte yayımlandı', back: '22 Haziran 1919' },
    ],
    [
      { front: 'istanbul hangi kıtadadır', back: 'Avrupa ve Asya' },
      { front: 'Sivas Kongresi hangi tarihler arasında toplandı?', back: '4–11 Eylül 1919' },
    ],
  );
  assert.equal(res.skippedDuplicates, 4);
  assert.deepEqual(
    res.cards.map((c) => c.front),
    ['{{Arduino}} nedir?', 'ESP32 nedir?', 'Amasya Genelgesi hangi tarihte yayımlandı?'],
  );
});

test('buildDraftPrompts separates instructions from user cards and includes language and stack rules', () => {
  const { system, prompt } = buildDraftPrompts({
    provider: 'openrouter',
    apiKey: 'sk-test',
    model: 'anthropic/claude-haiku-5.5',
    notes: 'Elektronik hakkında 5 kart yap, yeni deste adı Pratik Elektronik olsun',
    style: 'mixed',
    count: 5,
    existingStackNames: ['Elektronik'],
    selectedStackName: 'Elektronik',
    existingCardFronts: ['LED nedir?'],
    excludeFronts: ['Ohm kanunu nedir?'],
  });
  assert.match(system, /same language/i);
  assert.match(system, /deste/i);
  assert.ok(!system.includes('LED nedir?'));
  assert.match(prompt, /<existing_cards>\nLED nedir\?\n<\/existing_cards>/);
  assert.match(prompt, /<previous_drafts>\nOhm kanunu nedir\?\n<\/previous_drafts>/);
  assert.match(prompt, /<notes>/);
});

test('POST /api/ai/draft sends selected stack cards, enforces ownership, and filters slipped duplicates', async () => {
  const handle = openDatabase(':memory:');
  try {
    const now = Date.now();
    await handle.db.insert(users).values([
      memberRow('usr_a', 'admin', { aiAccessMode: 'shared' }),
      memberRow('usr_b', 'member', { aiAccessMode: 'off' }),
    ]);
    await handle.db.insert(stacks).values([
      { id: 'stk_a', userId: 'usr_a', name: 'Electronics', slug: 'electronics', tabColor: 'accent', createdAt: now, updatedAt: now },
      { id: 'stk_b', userId: 'usr_b', name: 'Secret Stack', slug: 'secret-stack', tabColor: 'accent', createdAt: now, updatedAt: now },
    ]);
    await handle.db.insert(cards).values([
      { id: 'crd_a1', stackId: 'stk_a', userId: 'usr_a', cardType: 'basic', front: 'What is a resistor?', back: 'Limits current.', hint: '', due: now, createdAt: now, updatedAt: now },
      { id: 'crd_b1', stackId: 'stk_b', userId: 'usr_b', cardType: 'basic', front: 'Private card', back: 'Secret', hint: '', due: now, createdAt: now, updatedAt: now },
    ]);

    const sesA = await createSession(handle.db, testConfig, 'usr_a');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${sesA.rawToken}` };

    let seenParams: Parameters<DraftGeneratorFn>[0] | null = null;
    let nextResponse: { suggestedStackName?: string; cards: { cardType: 'basic' | 'cloze'; front: string; back: string; hint: string }[] } = {
      cards: [
        { cardType: 'basic', front: 'what is a resistor', back: 'Limits current', hint: '' },
        { cardType: 'basic', front: 'What is a breadboard?', back: 'Solderless prototyping board.', hint: '' },
      ],
    };
    const generator: DraftGeneratorFn = async (params) => {
      seenParams = params;
      return {
        ...nextResponse,
        inputTokens: 300,
        outputTokens: 200,
        costMicroUsd: 100,
        estimated: true,
      };
    };

    const app = createApp(testConfig, handle, { aiGenerator: generator });
    await app.request('/api/admin/ai-key', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'openrouter', apiKey: 'sk-secret-provider-key-999' }),
    });

    // 1. Passes selected stack cards and excludeFronts, and filters slipped duplicate
    const res1 = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        notes: 'More beginner electronics cards',
        stackId: 'stk_a',
        excludeFronts: ['What is an LED?'],
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { cards: { front: string }[]; skippedDuplicates: number };
    assert.deepEqual(seenParams!.existingCardFronts, ['What is a resistor? — Limits current.']);
    assert.deepEqual(seenParams!.excludeFronts, ['What is an LED?']);
    assert.equal(seenParams!.maxCards, 25);
    assert.equal(body1.skippedDuplicates, 1);
    assert.deepEqual(body1.cards.map((c) => c.front), ['What is a breadboard?']);

    // 1b. Updating aiMaxDraftCards preference raises the maxCards limit passed to the generator
    const prefRes = await app.request('/api/me/preferences', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ aiMaxDraftCards: 75 }),
    });
    assert.equal(prefRes.status, 200);
    const resMax = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'Make 60 electronics cards', stackId: 'stk_a', count: 60 }),
    });
    assert.equal(resMax.status, 200);
    assert.equal(seenParams!.maxCards, 75);
    assert.equal(seenParams!.count, 60);

    // 2. Another user's stackId is ignored so their cards never leak
    const res2 = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'More electronics', stackId: 'stk_b' }),
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(seenParams!.existingCardFronts, []);

    // 3. Suggesting a brand-new stack does not filter against the old stack
    nextResponse = {
      suggestedStackName: 'Brand New Stack',
      cards: [{ cardType: 'basic', front: 'What is a resistor?', back: 'Limits current.', hint: '' }],
    };
    const res3 = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'Make a new stack called Brand New Stack', stackId: 'stk_a' }),
    });
    assert.equal(res3.status, 200);
    const body3 = (await res3.json()) as { suggestedStackName: string; cards: { front: string }[]; skippedDuplicates: number };
    assert.equal(body3.suggestedStackName, 'Brand New Stack');
    assert.equal(body3.skippedDuplicates, 0);
    assert.equal(body3.cards.length, 1);

    // 4. All duplicates returns empty cards list cleanly
    nextResponse = {
      cards: [{ cardType: 'basic', front: 'What is a resistor?', back: 'Limits current.', hint: '' }],
    };
    const res4 = await app.request('/api/ai/draft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ notes: 'More electronics', stackId: 'stk_a' }),
    });
    assert.equal(res4.status, 200);
    const body4 = (await res4.json()) as { cards: { front: string }[]; skippedDuplicates: number };
    assert.equal(body4.cards.length, 0);
    assert.equal(body4.skippedDuplicates, 1);
  } finally {
    handle.close();
  }
});

test('eight drafts sent together on the shared key make one model call; own-key drafts are not limited', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'shared', createdAt: 1,
    });
    const ses = await createSession(handle.db, testConfig, 'u1');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` };
    let calls = 0;
    const app = createApp(testConfig, handle, {
      aiGenerator: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return { cards: [{ cardType: 'basic', front: 'q', back: 'a', hint: '' }], inputTokens: 1, outputTokens: 1, costMicroUsd: 1, estimated: true };
      },
    });
    const put = (url: string, body: object) => app.request(url, { method: 'PUT', headers, body: JSON.stringify(body) });
    const draft = () => app.request('/api/ai/draft', { method: 'POST', headers, body: JSON.stringify({ notes: 'Capitals' }) });
    await put('/api/admin/ai-key', { provider: 'openrouter', model: 'm1', apiKey: 'sk-12345678' });
    const statuses = (await Promise.all(Array.from({ length: 8 }, draft))).map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 429, 429, 429, 429, 429, 429, 429]);
    assert.equal(calls, 1);
    assert.equal((await draft()).status, 200, 'the place is free again');

    // Another model with the saved key; another provider needs its own key.
    assert.equal((await put('/api/admin/ai-key', { provider: 'openrouter', model: 'm2' })).status, 200);
    assert.equal((await put('/api/admin/ai-key', { provider: 'openai', model: 'm3' })).status, 400);
    assert.equal((await handle.db.select().from(aiKeys))[0].model, 'm2');
    const byok = (body: object) => put('/api/ai/config', { aiAccessMode: 'byok', ...body });
    assert.equal((await byok({ provider: 'openai', model: 'x' })).status, 400);
    assert.equal((await handle.db.select().from(users))[0].aiAccessMode, 'shared', 'a refused change changes nothing');
    assert.equal((await byok({ provider: 'openai', model: 'x', apiKey: 'sk-12345678' })).status, 200);
    assert.equal((await byok({ provider: 'openai', model: 'y' })).status, 200);
    assert.deepEqual((await handle.db.select().from(aiKeys)).map((k) => k.model).sort(), ['m2', 'y']);
    assert.deepEqual((await Promise.all([draft(), draft()])).map((r) => r.status), [200, 200]);
  } finally {
    handle.close();
  }
});

test('a draft that takes too long ends with a clear message and is not tried again', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'shared', createdAt: 1,
    });
    const ses = await createSession(handle.db, testConfig, 'u1');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` };
    let calls = 0;
    const app = createApp(testConfig, handle, {
      aiGenerator: async () => {
        calls++;
        throw new DraftTimeoutError('late');
      },
    });
    await app.request('/api/admin/ai-key', { method: 'PUT', headers, body: JSON.stringify({ provider: 'openrouter', apiKey: 'sk-12345678' }) });
    const res = await app.request('/api/ai/draft', { method: 'POST', headers, body: JSON.stringify({ notes: 'Capitals' }) });
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as { error: string }).error, /took too long/);
    assert.equal(calls, 1);
  } finally {
    handle.close();
  }
});
