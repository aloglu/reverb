// Loaded into the test server (playwright.config.ts): it answers in place of OpenRouter, so the
// tests run the real drafting code without a key, a cost or the internet. A test says what the
// "model" writes next through e2e/ai.ts.
import http from 'node:http';

const state = { cards: [], remove: [], suggestedStackName: null, gapMs: 40, status: 200, error: '', stopAfter: null };
let last = null;

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST') Object.assign(state, { gapMs: 40, status: 200, error: '', stopAfter: null, suggestedStackName: null, remove: [] }, JSON.parse(body));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ last }));
    });
  })
  .listen(Number(process.env.PORT) + 1000, '127.0.0.1');

const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('https://openrouter.ai/')) return real(input, init);
  const sent = JSON.parse(String(init.body));
  last = sent.messages.find((m) => m.role === 'user').content;
  if (typeof last !== 'string') last = last.map((p) => p.text).join('');
  const { cards, remove, suggestedStackName, gapMs, status, error, stopAfter } = structuredClone(state);
  if (status !== 200) return new Response(JSON.stringify({ error: { message: error, code: status } }), { status, headers: { 'content-type': 'application/json' } });
  // Not a draft: Settings tests the key.
  if (!sent.stream) {
    const answer = { id: 'x', object: 'chat.completion', created: 1, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } };
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const encode = new TextEncoder();
  const chunk = (delta, finish = null, more = {}) =>
    encode.encode(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`);
  const stream = new ReadableStream({
    async start(out) {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const say = (content) => out.enqueue(chunk({ role: 'assistant', content }));
      let stopped = false;
      init.signal?.addEventListener('abort', () => {
        stopped = true;
        try {
          out.error(init.signal.reason);
        } catch {
          // Closed already.
        }
      });
      say(`{"suggestedStackName":${JSON.stringify(suggestedStackName)},"cards":[`);
      for (let i = 0; i < cards.length; i++) {
        await wait(gapMs);
        if (stopped) return;
        if (i === stopAfter) {
          say(',{"cardType":"basic","front":"Half a ques');
          out.enqueue(chunk({}, 'length'));
          out.enqueue(encode.encode('data: [DONE]\n\n'));
          return out.close();
        }
        say(`${i ? ',' : ''}${JSON.stringify({ hint: '', ...cards[i] })}`);
      }
      await wait(gapMs);
      if (stopped) return;
      say(`],"remove":${JSON.stringify(remove)}}`);
      out.enqueue(chunk({}, 'stop'));
      out.enqueue(chunk({}, null, { usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.00001 } }));
      out.enqueue(encode.encode('data: [DONE]\n\n'));
      out.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
