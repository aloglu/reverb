import test from 'node:test';
import assert from 'node:assert/strict';
import { APICallError } from 'ai';
import { buildDraftPrompts, cleanCard, DraftGenerationError, DraftTimeoutError, explainAiError, generateFlashcards, testAiKey } from './ai.js';

// These tests run the real AI SDK and the real OpenRouter adapter. Only the
// network is replaced: globalThis.fetch returns OpenRouter-shaped responses.
function fakeOpenRouter(content: string, usage: Record<string, unknown>, finishReason = 'stop') {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
    const chunk = (delta: object, more: object = {}, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: 'gen-test', object: 'chat.completion.chunk', created: 1, model: 'anthropic/claude-haiku-5.5', choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`;
    // In small pieces, as a model sends it.
    const pieces = content.match(/[\s\S]{1,20}/g) ?? [];
    const body = [...pieces.map((c) => chunk({ role: 'assistant', content: c })), chunk({}, {}, finishReason), chunk({}, { usage }), 'data: [DONE]\n\n'].join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  return { requests, restore: () => (globalThis.fetch = original) };
}

const params = {
  provider: 'openrouter' as const,
  apiKey: 'sk-or-test',
  model: 'anthropic/claude-haiku-5.5',
  notes: 'Capitals of Europe',
  style: 'basic' as const,
  maxCards: 25,
};

test('OpenRouter drafts record the cost that OpenRouter reports', async () => {
  const fake = fakeOpenRouter(
    JSON.stringify({ cards: [{ cardType: 'basic', front: 'Capital of France?', back: 'Paris', hint: '' }] }),
    { prompt_tokens: 812, completion_tokens: 96, total_tokens: 908, cost: 0.000129 },
  );
  try {
    const draft = await generateFlashcards(params);
    assert.equal(draft.cards[0].back, 'Paris');
    assert.equal(draft.inputTokens, 812);
    assert.equal(draft.outputTokens, 96);
    assert.equal(draft.costMicroUsd, 129);
    assert.equal(draft.estimated, false);
    // The request asks OpenRouter to include the cost.
    assert.deepEqual(fake.requests[0].body.usage, { include: true });
  } finally {
    fake.restore();
  }
});

test('a wrong-format answer throws DraftGenerationError that carries the token usage', async () => {
  const fake = fakeOpenRouter('this is not JSON', { prompt_tokens: 700, completion_tokens: 40, total_tokens: 740 });
  try {
    await assert.rejects(generateFlashcards(params), (err: unknown) => {
      assert.ok(err instanceof DraftGenerationError);
      assert.equal(err.usage?.inputTokens, 700);
      assert.equal(err.usage?.outputTokens, 40);
      // Estimated at the model's list price ($0.10 / $0.50 per million), not the high "unknown model" rate.
      assert.equal(err.usage?.costMicroUsd, 90);
      return true;
    });
  } finally {
    fake.restore();
  }
});

test('an answer cut off before any text (finish reason "length") still records its token usage', async () => {
  const fake = fakeOpenRouter('', { prompt_tokens: 700, completion_tokens: 4000, total_tokens: 4700 }, 'length');
  try {
    await assert.rejects(generateFlashcards(params), (err: unknown) => {
      assert.ok(err instanceof DraftGenerationError, String(err));
      assert.equal(err.usage?.outputTokens, 4000);
      assert.equal(err.usage?.costMicroUsd, 2070);
      return true;
    });
  } finally {
    fake.restore();
  }
});

test('OpenRouter model names find the list price of the same model', async () => {
  const { estimateCostMicroUsd } = await import('./ai.js');
  const million = 1_000_000;
  assert.equal(estimateCostMicroUsd('anthropic/claude-haiku-5.5', million, 0), estimateCostMicroUsd('claude-haiku-5-5', million, 0));
  assert.equal(estimateCostMicroUsd('openai/gpt-6-luna', 0, million), estimateCostMicroUsd('gpt-6-luna', 0, million));
  assert.equal(estimateCostMicroUsd('google/gemini-3.5-flash-lite', million, 0), 300_000);
  // An unknown model keeps the high rate.
  assert.equal(estimateCostMicroUsd('vendor/unknown-model', million, 0), 3_000_000);
});

test('a model that never answers is stopped at the time limit', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      // AbortSignal.timeout alone does not keep Node running.
      const keep = setTimeout(() => reject(new Error('not stopped')), 5000);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(keep);
        reject(init.signal!.reason);
      });
    })) as typeof fetch;
  try {
    await assert.rejects(generateFlashcards({ ...params, timeoutMs: 50 }), DraftTimeoutError);
  } finally {
    globalThis.fetch = original;
  }
});

const card = (n: number) => ({ cardType: 'basic', front: `Question ${n}?`, back: `Answer ${n}`, hint: '' });
const used = { prompt_tokens: 700, completion_tokens: 40, total_tokens: 740 };

test('one bad card, a blank stack name or a card too many never costs the other cards', async () => {
  const fake = fakeOpenRouter(
    JSON.stringify({ suggestedStackName: '', cards: [card(1), { ...card(2), front: ' ' }, { cardType: 'cloze', front: 'No blank here', back: '', hint: '' }, card(4), card(5), card(6)] }),
    used,
  );
  try {
    const seen: string[] = [];
    const draft = await generateFlashcards({ ...params, maxCards: 3, onCard: (c) => seen.push(c.front) });
    assert.deepEqual(draft.cards.map((c) => c.front), ['Question 1?', 'Question 4?', 'Question 5?']);
    assert.deepEqual(seen, ['Question 1?', 'Question 4?', 'Question 5?'], 'each card is handed over once, as it comes');
    assert.equal(draft.suggestedStackName, undefined);
    assert.equal(draft.unusable, 2);
  } finally {
    fake.restore();
  }
});

test('an answer that breaks off keeps the cards that were complete', async () => {
  const whole = JSON.stringify({ suggestedStackName: null, cards: [card(1), card(2), card(3)] });
  const fake = fakeOpenRouter(whole.slice(0, whole.indexOf('Answer 3') + 3), used, 'length');
  try {
    const draft = await generateFlashcards(params);
    assert.deepEqual(draft.cards.map((c) => c.back), ['Answer 1', 'Answer 2']);
    assert.equal(draft.cutShort, 'length');
  } finally {
    fake.restore();
  }
});

test('a change says which drafts go, unless the answer broke off', async () => {
  const answer = JSON.stringify({ cards: [{ ...card(1), replaces: 1 }, { ...card(2), replaces: null }], remove: [2, 'x'] });
  const change = { ...params, task: { kind: 'change' as const, drafts: [{ front: 'a', back: 'b' }, { front: 'c', back: 'd' }], request: 'Merge' } };
  for (const [finish, remove] of [['stop', [2]], ['length', undefined]] as const) {
    const fake = fakeOpenRouter(answer, used, finish);
    try {
      assert.deepEqual((await generateFlashcards(change)).remove, remove);
    } finally {
      fake.restore();
    }
  }
});

test('a stack name counts only if the notes say it', async () => {
  const answer = JSON.stringify({ suggestedStackName: 'Electronics', cards: [card(1)] });
  const fake = fakeOpenRouter(answer, used);
  try {
    assert.equal((await generateFlashcards({ ...params, notes: 'How a resistor works' })).suggestedStackName, undefined);
    assert.equal((await generateFlashcards({ ...params, notes: 'Add to my electronics stack: resistors' })).suggestedStackName, 'Electronics');
  } finally {
    fake.restore();
  }
});

test('every field of the answer is required, because OpenAI refuses a schema with optional ones', async () => {
  const fake = fakeOpenRouter(JSON.stringify({ suggestedStackName: null, cards: [card(1)] }), used);
  try {
    await generateFlashcards(params);
    await generateFlashcards({ ...params, task: { kind: 'change', drafts: [{ front: 'a', back: 'b' }], request: 'Shorter' } });
    const check = (schema: unknown): void => {
      if (!schema || typeof schema !== 'object') return;
      const s = schema as { properties?: Record<string, unknown>; required?: string[] };
      if (s.properties) assert.deepEqual([...(s.required ?? [])].sort(), Object.keys(s.properties).sort());
      Object.values(schema).forEach(check);
    };
    for (const { body } of fake.requests) {
      assert.match(JSON.stringify(body), /"required"/);
      check(body);
    }
  } finally {
    fake.restore();
  }
});

test('cleanCard drops what cannot be studied and keeps to the chosen type', () => {
  const make = (front: string, back = '', style?: 'basic' | 'cloze', hint = '') => cleanCard({ front, back, hint }, style);
  assert.equal(make('Capital of France?'), null, 'no answer and no blank');
  assert.equal(make('{{Paris}}'), null, 'nothing around the blank');
  assert.equal(make('The {{}} is empty.'), null);
  assert.equal(make('{{c1::Paris}} is the capital of France.')?.front, '{{Paris}} is the capital of France.');
  assert.equal(make('{{Paris}} is the capital.')?.cardType, 'cloze', 'the text decides, not what the model calls it');
  assert.equal(make('Capital?', 'Paris', 'cloze'), null);
  assert.equal(make('{{Paris}} is the capital.', '', 'basic'), null);
  assert.equal(cleanCard(null), null);
});

test('provider errors say what to do', () => {
  const say = (statusCode: number, message: string) =>
    explainAiError(new DraftGenerationError(new APICallError({ message, url: 'https://x', requestBodyValues: {}, statusCode }), null), 'my-model');
  assert.match(say(401, 'nope').message, /refused the API key/);
  assert.match(say(402, 'Insufficient credits').message, /no credit left/);
  assert.match(say(404, 'No endpoints found').message, /does not know the model "my-model"/);
  assert.match(say(429, 'slow down').message, /limiting requests/);
  assert.match(say(400, 'max_tokens is too large').message, /max_tokens is too large/);
  assert.equal(say(401, 'nope').retry, false);
  assert.equal(say(503, 'down').retry, true);
});

test('the key test tells a wrong key and a wrong model from a problem that passes, for every provider', async () => {
  const original = globalThis.fetch;
  let urls: string[] = [];
  /** What the provider answers to the shortest request. */
  const says = (status: number, body: object | Error) => {
    urls = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input instanceof Request ? input.url : input));
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  };
  try {
    const badKey = { refused: 'The provider refused this API key, so it was not saved.' };
    says(401, { error: { message: 'User not found.', code: 401 } });
    assert.deepEqual(await testAiKey('openrouter', 'k', 'm'), badKey);
    says(401, { error: { message: 'Incorrect API key provided: sk-12**.', type: 'invalid_request_error', code: 'invalid_api_key' } });
    assert.deepEqual(await testAiKey('openai', 'k', 'm'), badKey);
    says(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    assert.deepEqual(await testAiKey('anthropic', 'k', 'm'), badKey);
    says(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } });
    assert.deepEqual(await testAiKey('google', 'k', 'm'), badKey);

    const badModel = { refused: 'The provider does not know the model "typo", so it was not saved.' };
    says(400, { error: { message: 'typo is not a valid model ID', code: 400 } });
    assert.deepEqual(await testAiKey('openrouter', 'k', 'typo'), badModel);
    says(404, { type: 'error', error: { type: 'not_found_error', message: 'model: typo' } });
    assert.deepEqual(await testAiKey('anthropic', 'k', 'typo'), badModel);

    // Not the fault of the key: it is saved, and the user hears about it.
    says(402, { error: { message: 'Insufficient credits', code: 402 } });
    assert.match((await testAiKey('openrouter', 'k', 'm')).warning ?? '', /^Saved, but the test failed\. .*no credit left/);
    says(500, new TypeError('fetch failed'));
    assert.match((await testAiKey('openrouter', 'k', 'm')).warning ?? '', /could not reach the AI provider/);
    assert.equal(urls.length, 1, 'one try: the person waits');

    // An answer that is cut off, or has no words in it, is still an answer.
    says(200, { id: 'x', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 9, completion_tokens: 64, total_tokens: 73 } });
    assert.deepEqual(await testAiKey('openrouter', 'k', 'm'), {});
  } finally {
    globalThis.fetch = original;
  }
});

test('a rewrite sends the card, how often it was forgotten, and the suggestions that were refused', async () => {
  const { prompt } = buildDraftPrompts({
    task: { kind: 'rewrite', card: { front: 'What does the liver do?', back: 'Makes bile' }, lapses: 8, refused: [{ front: 'Old idea?', back: 'Yes' }] },
    notes: '',
    style: 'mixed',
    maxCards: 4,
    existingCardFronts: ['Largest organ? — The skin'],
  });
  assert.match(prompt, /<card>\nFront: What does the liver do\?\nBack: Makes bile\n<\/card>/);
  assert.match(prompt, /forgotten this card 8 times/);
  assert.match(prompt, /<refused_suggestions>\nFront: Old idea\?/);
  assert.match(prompt, /<existing_cards>/);
  assert.doesNotMatch(prompt, /<notes>/);
});

test('the request ends with what small models forget: the size of a long text, the layout and the card type', () => {
  const ask = (more: Partial<Parameters<typeof buildDraftPrompts>[0]>) => buildDraftPrompts({ notes: 'Planets', style: 'mixed', maxCards: 25, ...more }).prompt;
  assert.doesNotMatch(ask({}), /words\. If they are material/);
  assert.match(ask({ notes: 'word '.repeat(220) }), /about 10 cards/);
  assert.match(ask({ notes: 'word '.repeat(5000) }), /about 25 cards/, 'never more than the maximum');
  assert.doesNotMatch(ask({ notes: 'word '.repeat(5000), excludeFronts: ['One'] }), /about 25 cards/, 'Draft More takes only what is left');

  const twoParts = [{ front: 'bleak', back: 'kasvetli\n\n*A bleak day.*' }];
  assert.match(ask({ exampleCards: twoParts }), /more than one part/);
  assert.doesNotMatch(ask({ exampleCards: [...twoParts, { front: 'a', back: 'b' }] }), /more than one part/);
  assert.match(ask({ style: 'cloze' }), /Every front is a full sentence with a \{\{blank\}\} in it, not a question\.$/);
});
