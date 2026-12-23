import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { openDatabase } from '../db/client.js';
import { sessions, users } from '../db/schema.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import { setupCodeMatches } from '../services/crypto.js';
import { createSession, SESSION_COOKIE_NAME } from './session.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
const DAY = 86_400_000;

test('first-run setup needs the code from the server log', async () => {
  assert.match(config.setupCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  const other = loadConfig({ REVERB_SECRET: 'another-secret-0123456789abcdef-xyz' });
  assert.notEqual(other.setupCode, config.setupCode);
  assert.ok(setupCodeMatches(` ${config.setupCode.toLowerCase().replace('-', ' ')} `, config.setupCode));
  assert.ok(setupCodeMatches('oi1l-0000', '0111-0000'));

  const handle = openDatabase(':memory:');
  try {
    const app = createApp(config, handle);
    const start = (body: object) =>
      app.request('/api/auth/setup/options', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    for (const setupCode of [undefined, '', 'AAAA-AAAA', other.setupCode]) {
      const res = await start({ displayName: 'Stranger', setupCode });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('set-cookie'), null, 'no challenge, so /setup/verify cannot go on either');
    }
    const ok = await start({ displayName: 'Owner', setupCode: config.setupCode });
    assert.equal(ok.status, 200);
    assert.ok(ok.headers.get('set-cookie'));
  } finally {
    handle.close();
  }
});

test('using reverb renews the session, at most once a day; sign-out still ends it', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
    });
    const app = createApp(config, handle);
    const { rawToken } = await createSession(handle.db, config, 'u1');
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${rawToken}` };
    const expiry = async () => (await handle.db.select().from(sessions))[0]?.expiresAt;

    // A new session: nothing is written.
    const first = await expiry();
    assert.equal((await app.request('/api/stacks', { headers })).headers.get('set-cookie'), null);
    assert.equal(await expiry(), first);

    // Two days of use left: 30 days again, for the server and for the browser.
    await handle.db.update(sessions).set({ expiresAt: Date.now() + 2 * DAY });
    const res = await app.request('/api/stacks', { headers });
    assert.match(res.headers.get('set-cookie') ?? '', new RegExp(`^${SESSION_COOKIE_NAME}=${rawToken}`));
    assert.ok((await expiry()) > Date.now() + 29 * DAY);

    // An expired session does not come back.
    await handle.db.update(sessions).set({ expiresAt: Date.now() - 1 });
    assert.equal((await app.request('/api/stacks', { headers })).status, 401);
    assert.ok((await expiry()) < Date.now());

    // Sign-out clears the cookie, also when the session was due for a renewal.
    await handle.db.update(sessions).set({ expiresAt: Date.now() + 2 * DAY });
    const out = await app.request('/api/auth/logout', { method: 'POST', headers });
    assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal(await expiry(), undefined);
  } finally {
    handle.close();
  }
});

test('the app page is compressed and always checked; hashed files are kept; a missing one is not the app page', async (t) => {
  const handle = openDatabase(':memory:');
  try {
    const app = createApp(config, handle);
    const page = await app.request('/', { headers: { 'accept-encoding': 'gzip' } });
    if (page.status === 404) return t.skip('the web app is not built');
    assert.equal(page.headers.get('cache-control'), 'no-cache');
    assert.equal(page.headers.get('content-encoding'), 'gzip');
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    const html = await (await app.request('/')).text();
    const script = /\/assets\/[^"]+\.js/.exec(html)![0];
    const js = await app.request(script, { headers: { 'accept-encoding': 'gzip' } });
    assert.match(js.headers.get('cache-control') ?? '', /immutable/);
    assert.equal(js.headers.get('content-encoding'), 'gzip');
    assert.match(js.headers.get('vary') ?? '', /accept-encoding/i);
    assert.equal((await app.request('/assets/gone-abc.js')).status, 404);
    assert.equal((await app.request('/sw.js')).headers.get('cache-control'), 'no-cache');
    assert.equal((await app.request('/stats')).status, 200);
  } finally {
    handle.close();
  }
});
