import http from 'node:http';
import { startServer } from '../../server/dist/index.js';

// Tiny valid 1-sample silent WAV for fake OpenRouter speech responses in browser tests.
const TINY_WAV = Buffer.from('UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQQAAAAAAAAA', 'base64');

const MODELS = {
  data: [
    {
      id: 'google/gemini-3.8-flash-lite-tts',
      output_modalities: [
        {
          supported_parameters: {
            voice: { values: ['Aoede', 'Kore', 'Puck'] },
            response_format: { values: ['mp3', 'pcm'] },
          },
        },
      ],
    },
    {
      id: 'elevenlabs/eleven-v4',
      output_modalities: [
        {
          supported_parameters: {
            voice: { values: ['en-US-Rachel', 'Alice'] },
            response_format: { values: ['mp3', 'pcm'] },
          },
        },
      ],
    },
    {
      id: 'fish-audio/s3-pro',
      output_modalities: [
        {
          supported_parameters: {
            response_format: { values: ['pcm'] },
          },
        },
      ],
    },
  ],
};

// Local fake OpenRouter server so E2E tests exercise the real speech routes without network access.
const failedOnce = new Set();
const fakeOpenRouter = http.createServer((req, res) => {
  const url = req.url ?? '/';
  if (req.method === 'GET' && url === '/api/v1/key') {
    const auth = req.headers.authorization ?? '';
    if (auth.includes('bad-key')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid key' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { label: 'e2e' } }));
    return;
  }

  if (req.method === 'GET' && url === '/api/v1/audio/speech/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(MODELS));
    return;
  }

  if (req.method === 'POST' && url === '/api/v1/audio/speech') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const input = String(body.input ?? '');
      // Trigger a one-time 402 failure for fallback-then-retry tests.
      if (input.includes('FAIL_ONCE') && !failedOnce.has(input)) {
        failedOnce.add(input);
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Out of credit' } }));
        return;
      }
      if (body.response_format === 'pcm') {
        res.writeHead(200, { 'Content-Type': 'audio/pcm; rate=24000' });
        res.end(Buffer.alloc(16));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(TINY_WAV);
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => fakeOpenRouter.listen(0, '127.0.0.1', resolve));
const { port } = fakeOpenRouter.address();

// Replace only the external HTTPS responses. Exercise the real metadata and speech checks.
startServer(
  async (url) => {
    if (url.href !== 'https://assistant.example/client.json') throw new Error('Unexpected client');
    return {
      maxAge: 0,
      body: {
        client_id: url.href,
        client_name: 'Test assistant',
        redirect_uris: ['http://127.0.0.1:51345/return'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
      },
    };
  },
  { openRouterUrl: `http://127.0.0.1:${port}/api/v1` },
);
