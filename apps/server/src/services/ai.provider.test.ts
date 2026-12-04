import test from 'node:test';
import assert from 'node:assert/strict';
import { DraftGenerationError, generateFlashcards } from './ai.js';

// These tests run the real AI SDK and the real OpenRouter adapter. Only the
// network is replaced: globalThis.fetch returns OpenRouter-shaped responses.
function fakeOpenRouter(content: string, usage: Record<string, unknown>) {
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
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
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
      assert.ok((err.usage?.costMicroUsd ?? 0) > 0);
      return true;
    });
  } finally {
    fake.restore();
  }
});
