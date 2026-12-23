import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { sessions, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from './session.js';
import { clientIp } from './clientIp.js';
import { CHALLENGE_LIMITS, clearChallenges, consumeChallenge, issueChallenge } from './challenges.js';
import { RateLimiter } from '../services/rateLimit.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

test('client address: direct clients cannot fake it; proxied clients use the right-most public address', async () => {
  const app = new Hono();
  app.get('/ip', (c) => c.text(clientIp(c, Number(c.req.query('hops') ?? 1))));
  const ip = async (remote: string, xff?: string, hops = 1) =>
    (await app.request(`/ip?hops=${hops}`, { headers: xff ? { 'x-forwarded-for': xff } : {} }, socket(remote))).text();

  // Direct public client: headers are ignored.
  assert.equal(await ip('203.0.113.9', '1.2.3.4'), '203.0.113.9');
  assert.equal(await ip('::ffff:203.0.113.9'), '203.0.113.9');
  // One proxy (Nginx, Caddy, Cloudflare Tunnel): the last entry is the client.
  assert.equal(await ip('172.18.0.1', '1.2.3.4, 198.51.100.7'), '198.51.100.7');
  // A client on a private network sends a fake public address: it is ignored (found with a real Nginx).
  assert.equal(await ip('172.20.0.3', '198.51.100.1, 172.20.0.1'), '172.20.0.1');
  // Two proxies in a row (TRUST_PROXY_HOPS=2).
  assert.equal(await ip('127.0.0.1', '1.2.3.4, 198.51.100.7, 10.0.0.5', 2), '198.51.100.7');
  assert.equal(await ip('127.0.0.1', 'not-an-ip'), '127.0.0.1');
  assert.equal(await ip('127.0.0.1'), '127.0.0.1');
  // No proxy (TRUST_PROXY_HOPS=0): a LAN or Tailscale client cannot set its own address.
  assert.equal(await ip('192.168.1.20', '198.51.100.7', 0), '192.168.1.20');
  assert.equal(await ip('100.101.102.103', '1.2.3.4', 0), '100.101.102.103');
});

test('TRUST_PROXY_HOPS accepts 0 to 5', () => {
  const load = (v: string) => loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', TRUST_PROXY_HOPS: v });
  assert.equal(load('0').trustProxyHops, 0);
  assert.equal(load('5').trustProxyHops, 5);
  assert.throws(() => load('6'));
  assert.throws(() => load('-1'));
});

test('sign-in requests are limited for each client address', async () => {
  const handle = openDatabase(':memory:');
  try {
    const app = createApp(config, handle, { signInLimit: new RateLimiter(3, 60_000) });
    const post = (remote: string) => app.request('/api/auth/login/options', { method: 'POST' }, socket(remote));
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await post('203.0.113.1')).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
    assert.equal((await post('203.0.113.2')).status, 200);
    // Signed-in routes are not counted.
    assert.equal((await app.request('/api/auth/status', {}, socket('203.0.113.1'))).status, 200);
  } finally {
    handle.close();
  }
});

test('one client cannot push out other clients’ open sign-ins', async () => {
  clearChallenges();
  const app = new Hono();
  app.post('/issue', (c) => c.json({ ok: issueChallenge(c, config, { challenge: 'x', purpose: 'login' }) }));
  app.post('/consume', (c) => c.json({ ok: consumeChallenge(c, config, 'login') !== null }));
  const issue = async (remote: string) => {
    const res = await app.request('/issue', { method: 'POST' }, socket(remote));
    return { ok: ((await res.json()) as { ok: boolean }).ok, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] };
  };

  const victim = await issue('198.51.100.50');
  // More requests than the whole store holds. The old store dropped the oldest entry: the victim's.
  for (let i = 0; i < CHALLENGE_LIMITS.MAX_CHALLENGES + 50; i++) await issue('203.0.113.66');
  const ok = await app.request('/consume', { method: 'POST', headers: { cookie: victim.cookie } }, socket('198.51.100.50'));
  assert.equal(((await ok.json()) as { ok: boolean }).ok, true);

  // When the whole store is full, new requests are refused; nobody's open sign-in is dropped.
  clearChallenges();
  const first = await issue('198.51.100.50');
  const clients = Math.ceil(CHALLENGE_LIMITS.MAX_CHALLENGES / CHALLENGE_LIMITS.MAX_PER_CLIENT);
  let refused = 0;
  for (let n = 0; n < clients; n++) {
    for (let i = 0; i < CHALLENGE_LIMITS.MAX_PER_CLIENT; i++) {
      if (!(await issue(`10.${n >> 8}.${n & 255}.1`)).ok) refused++;
    }
  }
  assert.ok(refused > 0);
  const still = await app.request('/consume', { method: 'POST', headers: { cookie: first.cookie } }, socket('198.51.100.50'));
  assert.equal(((await still.json()) as { ok: boolean }).ok, true);
  clearChallenges();
});

test('"sign out others" keeps this device signed in', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
    });
    await handle.db.insert(users).values({
      id: 'u2', displayName: 'V', role: 'member', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
    });
    const here = await createSession(handle.db, config, 'u1');
    await createSession(handle.db, config, 'u1');
    await createSession(handle.db, config, 'u1');
    await createSession(handle.db, config, 'u2');
    const app = createApp(config, handle);
    const cookie = `${SESSION_COOKIE_NAME}=${here.rawToken}`;

    const res = await app.request('/api/auth/sessions/sign-out-others', { method: 'POST', headers: { cookie } });
    assert.deepEqual(await res.json(), { ok: true, signedOut: 2 });
    assert.equal((await app.request('/api/stacks', { headers: { cookie } })).status, 200);
    const left = (await handle.db.select({ userId: sessions.userId }).from(sessions)).map((s) => s.userId).sort();
    assert.deepEqual(left, ['u1', 'u2']);
  } finally {
    handle.close();
  }
});

test('AI drafts are limited for each user; refused requests do not count', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'shared', aiSharedAllowed: true, monthlyBudgetCents: 0, monthlyTokenCap: 0, createdAt: 1,
    });
    const s = await createSession(handle.db, config, 'u1');
    let calls = 0;
    const app = createApp(config, handle, {
      draftLimit: new RateLimiter(2, 60_000),
      aiKeyTest: async () => ({}), aiGenerator: async () => {
        calls++;
        return { cards: [{ cardType: 'basic', front: 'f', back: 'b', hint: '' }], inputTokens: 1, outputTokens: 1, costMicroUsd: 1, estimated: true };
      },
    });
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${s.rawToken}`, 'content-type': 'application/json' };
    const put = await app.request('/api/admin/ai-key', {
      method: 'PUT', headers, body: JSON.stringify({ provider: 'openrouter', model: 'm', apiKey: 'sk-test-key-123456' }),
    });
    assert.equal(put.status, 200);
    const draft = async (body: unknown) => {
      const { status } = await app.request('/api/ai/drafts', { method: 'POST', headers, body: JSON.stringify(body) });
      // One run at a time: wait until this one is done.
      while (((await (await app.request('/api/ai/drafts', { headers })).json()) as { task: string | null }).task) await new Promise((r) => setTimeout(r, 5));
      return status;
    };
    // Refused requests (bad body) do not use the hourly limit.
    assert.deepEqual([await draft({}), await draft({}), await draft({})], [400, 400, 400]);
    const ok = { notes: 'topic', style: 'basic' };
    assert.deepEqual([await draft(ok), await draft(ok), await draft(ok)], [202, 202, 429]);
    assert.equal(calls, 2);
  } finally {
    handle.close();
  }
});

test('the app page has a CSP that allows only its own inline script', async (t) => {
  const indexPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../web/dist/index.html');
  if (!fs.existsSync(indexPath)) return t.skip('web app is not built');
  const handle = openDatabase(':memory:');
  try {
    const res = await createApp(config, handle).request('/');
    const csp = res.headers.get('content-security-policy') ?? '';
    const inline = fs.readFileSync(indexPath, 'utf8').match(/<script>([\s\S]*?)<\/script>/)![1];
    const hash = crypto.createHash('sha256').update(inline, 'utf8').digest('base64');
    assert.match(csp, new RegExp(`script-src 'self' 'sha256-${hash.replace(/[+/]/g, '\\$&')}'`));
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  } finally {
    handle.close();
  }
});
