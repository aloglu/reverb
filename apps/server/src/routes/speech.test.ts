import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES, speechTextTag } from '@reverb/shared';
import { openDatabase } from '../db/client.js';
import { aiKeys, cards, stacks, users } from '../db/schema.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { createInitialFsrsFields } from '../services/fsrs.js';
import { RateLimiter } from '../services/rateLimit.js';
import { chooseFormat, parseSampleRate, pcmToWav, pickVoice } from '../services/speech.js';

interface RecordedSpeechRequest {
  auth: string | undefined;
  body: Record<string, unknown>;
}

async function startFakeOpenRouter() {
  const requests: RecordedSpeechRequest[] = [];
  let totalHttpRequests = 0;
  let validKey = 'sk-or-test-secret-9f2a';
  let nextSpeechResponse:
    | { status: number; contentType?: string; body?: Buffer | string; hang?: boolean }
    | null = null;
  let modelsPayload: unknown = {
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
        id: 'vendor/wav-model',
        output_modalities: [
          {
            supported_parameters: {
              voice: { values: ['fr-FR-Claire', 'en-US-Aria', 'en-GB-Arthur'] },
              response_format: { values: ['pcm', 'wav'] },
            },
          },
        ],
      },
      {
        id: 'vendor/pcm-only',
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

  let modelsDelayMs = 0;
  let modelsStatus = 200;

  const server = http.createServer((req, res) => {
    totalHttpRequests++;
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/api/v1/key') {
      if (req.headers.authorization === `Bearer ${validKey}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { label: 'test' } }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid key' } }));
      }
      return;
    }

    if (req.method === 'GET' && url === '/api/v1/audio/speech/models') {
      const send = () => {
        res.writeHead(modelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(modelsPayload));
      };
      if (modelsDelayMs > 0) setTimeout(send, modelsDelayMs).unref();
      else send();
      return;
    }

    if (req.method === 'POST' && url === '/api/v1/audio/speech') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        requests.push({ auth: req.headers.authorization, body: parsed });

        const override = nextSpeechResponse;
        nextSpeechResponse = null;
        if (override) {
          if (override.hang) return;
          res.writeHead(override.status, {
            'Content-Type': override.contentType ?? 'application/json',
          });
          res.end(override.body ?? '');
          return;
        }

        const fmt = parsed.response_format;
        if (fmt === 'pcm') {
          res.writeHead(200, { 'Content-Type': 'audio/pcm; rate=16000' });
          res.end(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]));
        } else if (fmt === 'wav') {
          res.writeHead(200, { 'Content-Type': 'audio/wav' });
          res.end(pcmToWav(Buffer.from([0x00, 0x00, 0x01, 0x00]), 24000));
        } else {
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          res.end(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  return {
    baseUrl,
    requests,
    getTotalHttpRequests() {
      return totalHttpRequests;
    },
    setNextSpeech(resp: typeof nextSpeechResponse) {
      nextSpeechResponse = resp;
    },
    setValidKey(k: string) {
      validKey = k;
    },
    setModels(m: unknown) {
      modelsPayload = m;
    },
    setModelsResponse(opts: { status?: number; delayMs?: number; payload?: unknown }) {
      if (opts.status !== undefined) modelsStatus = opts.status;
      if (opts.delayMs !== undefined) modelsDelayMs = opts.delayMs;
      if (opts.payload !== undefined) modelsPayload = opts.payload;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createTestFixture(openRouterUrl: string, speechLimit?: RateLimiter) {
  const cfg = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
  });
  const handle = openDatabase(':memory:');
  const now = Date.now();
  await handle.db.insert(users).values([
    {
      id: 'u_admin',
      displayName: 'Admin',
      role: 'admin',
      preferencesJson: JSON.stringify({ ...DEFAULT_USER_PREFERENCES, textToSpeech: true }),
      aiAccessMode: 'off',
      createdAt: now,
    },
    {
      id: 'u_member',
      displayName: 'Member',
      role: 'member',
      preferencesJson: JSON.stringify({ ...DEFAULT_USER_PREFERENCES, textToSpeech: true }),
      aiAccessMode: 'off',
      createdAt: now,
    },
    {
      id: 'u_member2',
      displayName: 'Member Two',
      role: 'member',
      preferencesJson: JSON.stringify({ ...DEFAULT_USER_PREFERENCES, textToSpeech: true }),
      aiAccessMode: 'off',
      createdAt: now,
    },
  ]);
  await handle.db.insert(stacks).values([
    { id: 'st_admin', userId: 'u_admin', name: 'Admin Stack', slug: 'admin-stack', createdAt: now, updatedAt: now },
    { id: 'st_member', userId: 'u_member', name: 'Member Stack', slug: 'member-stack', createdAt: now, updatedAt: now },
    { id: 'st_member2', userId: 'u_member2', name: 'Member2 Stack', slug: 'member2-stack', createdAt: now, updatedAt: now },
  ]);
  await handle.db.insert(cards).values([
    {
      id: 'c_basic',
      stackId: 'st_member',
      userId: 'u_member',
      cardType: 'basic',
      front: '**Hello** *world*',
      back: 'See [guide](https://example.com)',
      ...createInitialFsrsFields(now),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'c_cloze',
      stackId: 'st_member',
      userId: 'u_member',
      cardType: 'cloze',
      front: "I've been {{looking forward to}} this all week.",
      back: '',
      ...createInitialFsrsFields(now),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'c_img_only',
      stackId: 'st_member',
      userId: 'u_member',
      cardType: 'basic',
      front: '',
      back: '',
      frontImageId: 'med_1',
      ...createInitialFsrsFields(now),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'c_admin_only',
      stackId: 'st_admin',
      userId: 'u_admin',
      cardType: 'basic',
      front: 'Secret admin note',
      back: 'Back',
      ...createInitialFsrsFields(now),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'c_member2',
      stackId: 'st_member2',
      userId: 'u_member2',
      cardType: 'basic',
      front: 'Second member card',
      back: 'Back',
      ...createInitialFsrsFields(now),
      createdAt: now,
      updatedAt: now,
    },
  ]);
  // Legacy row of another provider must not interfere.
  await handle.db.insert(aiKeys).values({
    id: 'legacy_openai',
    scope: 'server',
    userId: null,
    provider: 'openai',
    model: 'gpt-4o-mini',
    encryptedKey: 'x',
    iv: 'y',
    authTag: 'z',
    updatedAt: now,
  });

  const admin = await createSession(handle.db, cfg, 'u_admin');
  const member = await createSession(handle.db, cfg, 'u_member');
  const member2 = await createSession(handle.db, cfg, 'u_member2');
  const app = createApp(cfg, handle, { openRouterUrl, speechLimit });

  const cookie = (rawToken: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${rawToken}` });
  return {
    handle,
    app,
    adminCookie: cookie(admin.rawToken),
    memberCookie: cookie(member.rawToken),
    member2Cookie: cookie(member2.rawToken),
  };
}

test('format choice, voice picking, sample rate parsing, and WAV header', () => {
  assert.equal(chooseFormat(['mp3', 'pcm']), 'mp3');
  assert.equal(chooseFormat(['pcm', 'wav']), 'wav');
  assert.equal(chooseFormat(['pcm']), 'pcm');
  assert.equal(chooseFormat([]), 'mp3');

  assert.equal(pickVoice(['Aoede', 'Kore', 'Puck'], ''), 'Kore');
  assert.equal(pickVoice(['Aoede', 'Kore', 'Puck'], 'Puck'), 'Puck');
  assert.equal(pickVoice(['fr-FR-A', 'en-US-Aria', 'en-GB-B'], 'Puck'), 'en-US-Aria');
  assert.equal(pickVoice(['de-DE-A', 'english-voice', 'ja-JP-A'], ''), 'english-voice');
  assert.equal(pickVoice(['de-DE-A', 'ja-JP-A'], ''), 'de-DE-A');
  assert.equal(pickVoice([], 'Kore'), '');

  assert.equal(parseSampleRate('audio/pcm; rate=16000'), 16000);
  assert.equal(parseSampleRate('audio/pcm; sample_rate=44100'), 44100);
  assert.equal(parseSampleRate('audio/pcm'), 24000);
  assert.equal(parseSampleRate(null), 24000);

  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  const wav = pcmToWav(pcm, 16000);
  assert.equal(wav.length, 44 + 6);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + 6);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 16000); // sample rate
  assert.equal(wav.readUInt32LE(28), 32000); // byte rate
  assert.equal(wav.readUInt16LE(32), 2); // block align
  assert.equal(wav.readUInt16LE(34), 16); // bits per sample
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 6);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('speech permissions, key secrecy, ownership, cloze hiding, formats, caching, and problem reporting', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());

  const secretKey = 'sk-or-test-secret-9f2a';

  // Unauthenticated access is refused everywhere.
  assert.equal((await app.request('/api/speech/status')).status, 401);
  assert.equal((await app.request('/api/speech/voices')).status, 401);
  assert.equal((await app.request('/api/speech/settings')).status, 401);
  assert.equal((await app.request('/api/speech/card/c_basic/front')).status, 401);
  assert.equal((await app.request('/api/speech/sample')).status, 401);

  // Member sees status (false) and empty voices, cannot access admin endpoints.
  const initStatus = await app.request('/api/speech/status', { headers: memberCookie });
  assert.equal(initStatus.status, 200);
  assert.deepEqual(await initStatus.json(), { configured: false, tag: '' });

  const initVoices = await app.request('/api/speech/voices', { headers: memberCookie });
  assert.equal(initVoices.status, 200);
  assert.deepEqual(await initVoices.json(), { configured: false, voice: '', voices: [], tag: '', sampleTag: '' });

  assert.equal((await app.request('/api/speech/settings', { headers: memberCookie })).status, 403);
  assert.equal(
    (
      await app.request('/api/speech/key', {
        method: 'PUT',
        headers: { ...memberCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: secretKey }),
      })
    ).status,
    403,
  );
  assert.equal((await app.request('/api/speech/sample', { headers: memberCookie })).status, 400);

  // Wrong key is rejected and not saved.
  const badKeyRes = await app.request('/api/speech/key', {
    method: 'PUT',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'sk-or-wrong-0000' }),
  });
  assert.equal(badKeyRes.status, 400);
  assert.equal((await (await app.request('/api/speech/status', { headers: memberCookie })).json()).configured, false);

  // Valid key is accepted; full key is never returned anywhere.
  const saveKeyRes = await app.request('/api/speech/key', {
    method: 'PUT',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: secretKey }),
  });
  assert.equal(saveKeyRes.status, 200);
  const saveBodyText = await saveKeyRes.text();
  assert.equal(saveBodyText.includes(secretKey), false, 'full key must never be returned');
  const saved = JSON.parse(saveBodyText) as {
    hasKey: boolean;
    keyTail: string;
    model: string;
    voice: string;
    voices: string[];
    problem: string | null;
    sampleTag: string;
  };
  assert.equal(saved.hasKey, true);
  assert.equal(saved.keyTail, '9f2a');
  assert.equal(saved.model, 'google/gemini-3.8-flash-lite-tts');
  assert.equal(saved.voice, 'Kore');
  assert.deepEqual(saved.voices, ['Aoede', 'Kore', 'Puck']);
  assert.equal(saved.problem, null);
  assert.ok(saved.sampleTag.length > 0);

  // Member sees configured: true and voices list, never keyTail, key, or problem.
  const memberStatusRes = await app.request('/api/speech/status', { headers: memberCookie });
  const memberStatusText = await memberStatusRes.text();
  assert.equal(memberStatusText.includes('9f2a'), false);
  assert.equal(memberStatusText.includes(secretKey), false);
  assert.equal(JSON.parse(memberStatusText).configured, true);

  const memberVoicesRes = await app.request('/api/speech/voices', { headers: memberCookie });
  assert.equal(memberVoicesRes.status, 200);
  const memberVoicesText = await memberVoicesRes.text();
  assert.equal(memberVoicesText.includes('9f2a'), false);
  assert.equal(memberVoicesText.includes(secretKey), false);
  assert.equal(memberVoicesText.includes('problem'), false);
  const memberVoices = JSON.parse(memberVoicesText) as {
    configured: boolean;
    voice: string;
    voices: string[];
    sampleTag: string;
  };
  assert.equal(memberVoices.configured, true);
  assert.equal(memberVoices.voice, 'Kore');
  assert.deepEqual(memberVoices.voices, ['Aoede', 'Kore', 'Puck']);
  assert.ok(memberVoices.sampleTag.length > 0);

  // Ownership: member cannot read admin's card.
  const otherCardRes = await app.request('/api/speech/card/c_admin_only/front', { headers: memberCookie });
  assert.equal(otherCardRes.status, 404);
  assert.equal(otherCardRes.headers.get('cache-control'), 'no-store');

  // Image-only card side returns 400 (no-store).
  const emptyRes = await app.request('/api/speech/card/c_img_only/front', { headers: memberCookie });
  assert.equal(emptyRes.status, 400);
  assert.equal(emptyRes.headers.get('cache-control'), 'no-store');

  // Cloze front NEVER sends the hidden word to OpenRouter.
  const clozeFrontRes = await app.request('/api/speech/card/c_cloze/front', { headers: memberCookie });
  assert.equal(clozeFrontRes.status, 200);
  assert.equal(clozeFrontRes.headers.get('content-type'), 'audio/mpeg');
  assert.equal(clozeFrontRes.headers.get('cache-control'), 'private, no-store');
  const lastReq = fake.requests.at(-1)!;
  assert.equal(lastReq.auth, `Bearer ${secretKey}`);
  assert.equal(String(lastReq.body.input).includes('looking forward to'), false, 'hidden word must never be sent');
  assert.equal(lastReq.body.input, "I've been, this all week.");
  assert.equal(lastReq.body.voice, 'Kore');
  assert.equal(lastReq.body.response_format, 'mp3');
  assert.equal('language' in lastReq.body, false);
  assert.equal('speed' in lastReq.body, false);
  assert.equal('instructions' in lastReq.body, false);

  // Cloze back reads full sentence; basic back reads only back text (Markdown stripped).
  const clozeBackRes = await app.request('/api/speech/card/c_cloze/back', { headers: memberCookie });
  assert.equal(clozeBackRes.status, 200);
  assert.equal(fake.requests.at(-1)!.body.input, "I've been looking forward to this all week.");

  const basicBackRes = await app.request('/api/speech/card/c_basic/back', { headers: memberCookie });
  assert.equal(basicBackRes.status, 200);
  assert.equal(fake.requests.at(-1)!.body.input, 'See guide');

  // Wrong model name is refused and keeps using last valid model.
  const badModelRes = await app.request('/api/speech/settings', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'google/nonexistent-tts' }),
  });
  assert.equal(badModelRes.status, 400);
  assert.match((await badModelRes.json()).error, /no speech model with this name/i);

  // Switch to wav model: picks first en-US voice automatically and asks for wav.
  const wavModelRes = await app.request('/api/speech/settings', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'vendor/wav-model' }),
  });
  assert.equal(wavModelRes.status, 200);
  const wavModel = await wavModelRes.json();
  assert.equal(wavModel.voice, 'en-US-Aria');
  assert.notEqual(wavModel.sampleTag, saved.sampleTag, 'sampleTag changes when model changes');
  const wavAudioRes = await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(wavAudioRes.status, 200);
  assert.equal(wavAudioRes.headers.get('content-type'), 'audio/wav');
  assert.equal(fake.requests.at(-1)!.body.response_format, 'wav');

  // Switch to pcm-only model without voices: sends no voice and wraps pcm in WAV header at 16000 Hz.
  const pcmModelRes = await app.request('/api/speech/settings', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'vendor/pcm-only' }),
  });
  assert.equal(pcmModelRes.status, 200);
  const pcmModel = await pcmModelRes.json();
  assert.deepEqual(pcmModel.voices, []);
  assert.equal(pcmModel.voice, '');

  const pcmAudioRes = await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(pcmAudioRes.status, 200);
  assert.equal(pcmAudioRes.headers.get('content-type'), 'audio/wav');
  assert.equal('voice' in fake.requests.at(-1)!.body, false, 'model with no voices must send no voice');
  const wavBuf = Buffer.from(await pcmAudioRes.arrayBuffer());
  assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wavBuf.readUInt32LE(24), 16000);
  assert.equal(wavBuf.readUInt32LE(40), 6);

  // Sample works for both admin and member with the fixed sample sentence.
  const adminSampleRes = await app.request('/api/speech/sample', { headers: adminCookie });
  assert.equal(adminSampleRes.status, 200);
  assert.equal(fake.requests.at(-1)!.body.input, 'Hi! Ready to learn?');

  const memberSampleRes = await app.request('/api/speech/sample', { headers: memberCookie });
  assert.equal(memberSampleRes.status, 200);
  assert.equal(fake.requests.at(-1)!.body.input, 'Hi! Ready to learn?');

  // Unknown voice on sample is refused.
  assert.equal(
    (await app.request('/api/speech/sample?voice=NoSuchVoice', { headers: memberCookie })).status,
    400,
  );

  // Failures are not cached, never leak the key, and set the problem line for admin only.
  fake.setNextSpeech({ status: 402, body: JSON.stringify({ error: { message: 'Insufficient credits' } }) });
  const failRes = await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(failRes.status, 502);
  assert.equal(failRes.headers.get('cache-control'), 'no-store');
  assert.equal((await failRes.text()).includes(secretKey), false);

  const afterFail = await (await app.request('/api/speech/settings', { headers: adminCookie })).json();
  assert.match(afterFail.problem, /out of credit/i);

  // Member sample failure returns a short plain message and never reveals admin's problem text or key.
  fake.setNextSpeech({ status: 402, body: JSON.stringify({ error: { message: 'Insufficient credits' } }) });
  const memberSampleFail = await app.request('/api/speech/sample', { headers: memberCookie });
  assert.equal(memberSampleFail.status, 502);
  const memberSampleFailText = await memberSampleFail.text();
  assert.equal(memberSampleFailText.includes('credit'), false);
  assert.equal(memberSampleFailText.includes('OpenRouter'), false);
  assert.equal(memberSampleFailText.includes(secretKey), false);
  assert.equal(JSON.parse(memberSampleFailText).error, 'Could not play sample.');

  // Member voices list never includes the admin problem text either.
  const memberVoicesAfterFail = await (await app.request('/api/speech/voices', { headers: memberCookie })).text();
  assert.equal(memberVoicesAfterFail.includes('credit'), false);
  assert.equal(memberVoicesAfterFail.includes('OpenRouter'), false);
  assert.equal(memberVoicesAfterFail.includes('9f2a'), false);

  // Next success clears the problem line.
  const okAgain = await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(okAgain.status, 200);
  const afterOk = await (await app.request('/api/speech/settings', { headers: adminCookie })).json();
  assert.equal(afterOk.problem, null);

  // Model change also clears a problem line.
  fake.setNextSpeech({ status: 401, body: 'unauthorized' });
  assert.equal((await app.request('/api/speech/card/c_basic/front', { headers: memberCookie })).status, 502);
  assert.match((await (await app.request('/api/speech/settings', { headers: adminCookie })).json()).problem, /no longer accepted/i);

  await app.request('/api/speech/settings', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'google/gemini-3.8-flash-lite-tts' }),
  });
  assert.equal((await (await app.request('/api/speech/settings', { headers: adminCookie })).json()).problem, null);

  // Unknown voice on a model with voices is refused.
  assert.equal(
    (await app.request('/api/speech/sample?voice=UnknownVoice', { headers: memberCookie })).status,
    400,
  );

  // Removing key deletes only the OpenRouter server key and leaves legacy rows untouched.
  const delRes = await app.request('/api/speech/key', { method: 'DELETE', headers: adminCookie });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).hasKey, false);
  const remaining = await handle.db.select().from(aiKeys);
  assert.deepEqual(remaining.map((r) => r.id), ['legacy_openai']);
});

test('each person has their own voice, choice survives model changes, card tag changes with voice, and status makes no OpenRouter call', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie, member2Cookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());

  await app.request('/api/speech/key', {
    method: 'PUT',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'sk-or-test-secret-9f2a' }),
  });

  // Admin picks Puck, member picks Aoede, member2 leaves it unset (automatic Kore).
  const adminStatusBefore = await (await app.request('/api/speech/status', { headers: adminCookie })).json();
  const memberStatusBefore = await (await app.request('/api/speech/status', { headers: memberCookie })).json();

  await app.request('/api/me/preferences', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ speechVoice: 'Puck' }),
  });
  await app.request('/api/me/preferences', {
    method: 'PATCH',
    headers: { ...memberCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ speechVoice: 'Aoede' }),
  });

  // Card status tag changes when the person's voice changes, and differs between voices.
  const adminStatusAfter = await (await app.request('/api/speech/status', { headers: adminCookie })).json();
  const memberStatusAfter = await (await app.request('/api/speech/status', { headers: memberCookie })).json();
  const member2Status = await (await app.request('/api/speech/status', { headers: member2Cookie })).json();
  assert.notEqual(adminStatusAfter.tag, adminStatusBefore.tag);
  assert.notEqual(memberStatusAfter.tag, memberStatusBefore.tag);
  assert.notEqual(adminStatusAfter.tag, memberStatusAfter.tag);
  assert.equal(member2Status.tag, memberStatusBefore.tag);

  const cardUrl = (tag: string, text: string) => `/api/speech/card/c_basic/front?v=${tag}-${speechTextTag(text)}`;
  const count = fake.requests.length;
  for (const url of [cardUrl(memberStatusBefore.tag, 'Hello world'), cardUrl(memberStatusAfter.tag, 'Old text'),
    '/api/speech/sample?voice=Kore&v=old-model']) {
    const stale = await app.request(url, { headers: memberCookie });
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.get('cache-control'), 'no-store');
  }
  assert.equal(fake.requests.length, count);
  assert.equal((await app.request(cardUrl(memberStatusAfter.tag, 'Hello world'), { headers: memberCookie })).status, 200);

  // Each person's card audio uses their own voice (or automatic voice when unset).
  await app.request('/api/speech/card/c_admin_only/front', { headers: adminCookie });
  assert.equal(fake.requests.at(-1)!.body.voice, 'Puck');
  await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(fake.requests.at(-1)!.body.voice, 'Aoede');
  await app.request('/api/speech/card/c_member2/front', { headers: member2Cookie });
  assert.equal(fake.requests.at(-1)!.body.voice, 'Kore');

  // Member sample uses the requested voice and the fixed sentence.
  const memberSample = await app.request('/api/speech/sample?voice=Puck', { headers: memberCookie });
  assert.equal(memberSample.status, 200);
  assert.equal(fake.requests.at(-1)!.body.voice, 'Puck');
  assert.equal(fake.requests.at(-1)!.body.input, 'Hi! Ready to learn?');

  // Admin switches model to vendor/wav-model (which does not have Aoede or Puck).
  await app.request('/api/speech/settings', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'vendor/wav-model' }),
  });
  const memberWavVoices = await (await app.request('/api/speech/voices', { headers: memberCookie })).json();
  assert.equal(memberWavVoices.voice, 'en-US-Aria');
  await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(fake.requests.at(-1)!.body.voice, 'en-US-Aria');

  // Admin switches back to google/gemini-3.8-flash-lite-tts: each person's saved choice returns!
  await app.request('/api/speech/settings', {
    method: 'PATCH',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'google/gemini-3.8-flash-lite-tts' }),
  });
  const adminBack = await (await app.request('/api/speech/settings', { headers: adminCookie })).json();
  const memberBack = await (await app.request('/api/speech/voices', { headers: memberCookie })).json();
  assert.equal(adminBack.voice, 'Puck');
  assert.equal(memberBack.voice, 'Aoede');
  await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
  assert.equal(fake.requests.at(-1)!.body.voice, 'Aoede');
});

test('GET /api/speech/status makes zero requests to OpenRouter', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, memberCookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());

  // Seed key directly without priming models cache.
  const cfg = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
  });
  const { encryptSecret } = await import('../services/crypto.js');
  const enc = encryptSecret('sk-or-test-secret-9f2a', cfg.keys.encryptionKey);
  await handle.db.insert(aiKeys).values({
    id: 'tts_openrouter',
    scope: 'server',
    userId: null,
    provider: 'openrouter',
    model: 'google/gemini-3.8-flash-lite-tts',
    encryptedKey: enc.ciphertext,
    iv: enc.iv,
    authTag: enc.authTag,
    updatedAt: Date.now(),
  });

  const before = fake.getTotalHttpRequests();
  const res = await app.request('/api/speech/status', { headers: memberCookie });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).configured, true);
  assert.equal(fake.getTotalHttpRequests(), before, 'status must not make any request to OpenRouter');
});

test('speech card, voice list and sample endpoints share the per-user rate limit without caching', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie } = await createTestFixture(fake.baseUrl, new RateLimiter(2, 60_000));
  t.after(() => handle.close());

  await app.request('/api/speech/key', {
    method: 'PUT',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'sk-or-test-secret-9f2a' }),
  });

  assert.equal((await app.request('/api/speech/card/c_basic/front', { headers: memberCookie })).status, 200);
  assert.equal((await app.request('/api/speech/sample?voice=Kore', { headers: memberCookie })).status, 200);
  const limited = await app.request('/api/speech/sample?voice=Puck', { headers: memberCookie });
  assert.equal(limited.status, 429);
  assert.equal((await app.request('/api/speech/voices', { headers: memberCookie })).status, 429);
  assert.equal((await app.request('/api/speech/status', { headers: memberCookie })).status, 200);
  assert.equal(limited.headers.get('cache-control'), 'no-store');
});

test('speech error messages distinguish 401, 402/403 key limit, other 403, and 429', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());

  await app.request('/api/speech/key', {
    method: 'PUT',
    headers: { ...adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'sk-or-test-secret-9f2a' }),
  });

  const problemAfter = async (resp: { status: number; body: string }) => {
    fake.setNextSpeech(resp);
    const res = await app.request('/api/speech/card/c_basic/front', { headers: memberCookie });
    assert.equal(res.status, 502);
    const settings = (await (await app.request('/api/speech/settings', { headers: adminCookie })).json()) as {
      problem: string | null;
    };
    return settings.problem;
  };

  assert.equal(
    await problemAfter({ status: 401, body: JSON.stringify({ error: { message: 'Invalid auth' } }) }),
    'OpenRouter: key is no longer accepted. Using device voices.',
  );
  assert.equal(
    await problemAfter({ status: 402, body: JSON.stringify({ error: { message: 'Insufficient credits' } }) }),
    "OpenRouter: out of credit or over the key's limit. Using device voices.",
  );
  assert.equal(
    await problemAfter({
      status: 403,
      body: JSON.stringify({
        error: { message: 'Key limit exceeded', metadata: { limit_source: 'openrouter_key_limit' } },
      }),
    }),
    "OpenRouter: out of credit or over the key's limit. Using device voices.",
  );
  assert.equal(
    await problemAfter({
      status: 403,
      body: JSON.stringify({ error: { message: 'Access denied', metadata: { limit_source: 'budget' } } }),
    }),
    "OpenRouter: out of credit or over the key's limit. Using device voices.",
  );
  assert.equal(
    await problemAfter({ status: 403, body: JSON.stringify({ error: { message: 'Region blocked' } }) }),
    'OpenRouter: request refused. Using device voices.',
  );
  assert.equal(
    await problemAfter({ status: 429, body: JSON.stringify({ error: { message: 'Rate limited' } }) }),
    'OpenRouter: too many requests. Using device voices.',
  );
});

test('GET /api/speech/settings and /voices time out quickly, keep saved voice on load failure, and never cache empty lists', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());

  // Save a key while models list returns empty (broken) -> must not be cached.
  const goodModels = {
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
    ],
  };
  fake.setModelsResponse({ status: 200, payload: { data: [] } });
  const saved = await (
    await app.request('/api/speech/key', {
      method: 'PUT',
      headers: { ...adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-or-test-secret-9f2a' }),
    })
  ).json();
  assert.equal(saved.voice, 'Kore');
  assert.deepEqual(saved.voices, ['Kore']);

  // Slow OpenRouter (> 2s) times out on GET /settings and GET /voices within ~2s and still shows the voice.
  fake.setModelsResponse({ status: 200, delayMs: 4000, payload: goodModels });
  const t0 = Date.now();
  const slowAdmin = await (await app.request('/api/speech/settings', { headers: adminCookie })).json();
  assert.ok(Date.now() - t0 < 3200, 'expected quick timeout (~2s) on /settings');
  assert.equal(slowAdmin.voice, 'Kore');
  assert.deepEqual(slowAdmin.voices, ['Kore']);

  const t1 = Date.now();
  const slowMember = await (await app.request('/api/speech/voices', { headers: memberCookie })).json();
  assert.ok(Date.now() - t1 < 3200, 'expected quick timeout (~2s) on /voices');
  assert.equal(slowMember.voice, 'Kore');
  assert.deepEqual(slowMember.voices, ['Kore']);

  // Once OpenRouter recovers, the real voice list loads (empty list was never cached).
  fake.setModelsResponse({ status: 200, delayMs: 0, payload: goodModels });
  const recovered = await (await app.request('/api/speech/settings', { headers: adminCookie })).json();
  assert.deepEqual(recovered.voices, ['Aoede', 'Kore', 'Puck']);
});

test('an undecryptable key makes /status, /voices and /settings agree there is no usable key', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());

  await handle.db.insert(aiKeys).values({
    id: 'tts_openrouter',
    scope: 'server',
    userId: null,
    provider: 'openrouter',
    model: 'google/gemini-3.8-flash-lite-tts',
    encryptedKey: 'corrupted-ciphertext',
    iv: 'AAAAAAAAAAAAAAAA',
    authTag: 'AAAAAAAAAAAAAAAAAAAAAA==',
    updatedAt: Date.now(),
  });

  const status = await (await app.request('/api/speech/status', { headers: memberCookie })).json();
  const voices = await (await app.request('/api/speech/voices', { headers: memberCookie })).json();
  const settings = await (await app.request('/api/speech/settings', { headers: adminCookie })).json();
  assert.deepEqual(status, { configured: false, tag: '' });
  assert.deepEqual(voices, { configured: false, voice: '', voices: [], tag: '', sampleTag: '' });
  assert.equal(settings.hasKey, false);
});

test('turning speech off stops an open study tab from sending card text', async (t) => {
  const fake = await startFakeOpenRouter();
  t.after(() => fake.close());
  const { handle, app, adminCookie, memberCookie } = await createTestFixture(fake.baseUrl);
  t.after(() => handle.close());
  await app.request('/api/speech/key', {
    method: 'PUT', headers: adminCookie, body: JSON.stringify({ apiKey: 'sk-or-test-secret-9f2a' }),
  });
  const url = '/api/speech/card/c_basic/front';
  await app.request('/api/me/preferences', {
    method: 'PATCH', headers: memberCookie, body: JSON.stringify({ textToSpeech: false }),
  });
  const before = fake.getTotalHttpRequests();
  assert.equal((await app.request(url, { headers: memberCookie })).status, 403);
  assert.equal(fake.getTotalHttpRequests(), before);
});
