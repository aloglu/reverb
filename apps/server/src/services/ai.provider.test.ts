import test from 'node:test';
import assert from 'node:assert/strict';
import { DraftGenerationError, DraftTimeoutError, generateFlashcards } from './ai.js';

// These tests run the real AI SDK and the real OpenRouter adapter. Only the
// network is replaced: globalThis.fetch returns OpenRouter-shaped responses.
function fakeOpenRouter(content: string, usage: Record<string, unknown>, finishReason = 'stop') {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(
      JSON.stringify({
        id: 'gen-test',
        object: 'chat.completion',
        created: 1,
        model: 'anthropic/claude-haiku-5.5',
        choices: [{ index: 0, finish_reason: finishReason, message: { role: 'assistant', content } }],
        usage,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { requests, restore: () => (globalThis.fetch = original) };
}

const params = {
  provider: 'openrouter' as const,
  apiKey: 'sk-or-test',
  model: 'anthropic/claude-haiku-5.5',
  notes: 'Capitals of Europe',
  style: 'basic' as const,
  count: 2,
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
