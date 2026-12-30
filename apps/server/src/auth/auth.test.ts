import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { put, get } from '../mcp/store.js';
import { passkeys, sessions, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from './session.js';
import { endRecoveredAccess, markAuthTokenUsed, mintAuthToken, validateAuthToken } from './tokens.js';
import { mintAdminRecoveryLink } from '../cli.js';

const testConfig = loadConfig({
  REVERB_SECRET: '0123456789abcdef0123456789abcdef',
  APP_URL: 'https://reverb.example.com',
});

test('auth status reports uninitialized on empty DB and initialized once admin exists', async () => {
  const handle = openDatabase(':memory:');
  try {
    const app = createApp(testConfig, handle);

    const res1 = await app.request('/api/auth/status');
    assert.equal(res1.status, 200);
    assert.deepEqual(await res1.json(), { initialized: false, user: null });

    await handle.db.insert(users).values({
      id: 'usr_admin',
      displayName: 'Alice',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });

    const res2 = await app.request('/api/auth/status');
    assert.deepEqual(await res2.json(), { initialized: true, user: null });

    // Setup endpoint must reject once initialized
    const setupRes = await app.request('/api/auth/setup/options', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Attacker' }),
    });
    assert.equal(setupRes.status, 403);
  } finally {
    handle.close();
  }
});

test('one-time invite and recovery tokens enforce expiry and single use', async () => {
  const handle = openDatabase(':memory:');
  try {
    await handle.db.insert(users).values({
      id: 'usr_admin',
      displayName: 'Alice',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });

    const invite = await mintAuthToken(handle.db, testConfig, {
      type: 'invite',
      createdByUserId: 'usr_admin',
    });
    assert.ok(invite.url.startsWith('https://reverb.example.com/invite/'));

    const valid1 = await validateAuthToken(handle.db, testConfig, invite.rawToken);
    assert.equal(valid1?.type, 'invite');

    await markAuthTokenUsed(handle.db, invite.id);
    const valid2 = await validateAuthToken(handle.db, testConfig, invite.rawToken);
    assert.equal(valid2, null);

    const recovery = await mintAdminRecoveryLink(handle.db, testConfig);
    assert.ok(recovery.url.startsWith('https://reverb.example.com/recover/'));
    const validRecovery = await validateAuthToken(handle.db, testConfig, recovery.rawToken);
    assert.equal(validRecovery?.targetDisplayName, 'Alice');
    const sibling = await mintAdminRecoveryLink(handle.db, testConfig);
    await createSession(handle.db, testConfig, 'usr_admin');
    await put(handle.db, 'connection', 'agent', {}, 'usr_admin');
    await put(handle.db, 'access', 'access', {}, 'usr_admin', 'agent');
    await put(handle.db, 'blocked', 'usr_admin', true, 'usr_admin');
    await endRecoveredAccess(handle.db, 'usr_admin', Date.now());
    assert.equal(await validateAuthToken(handle.db, testConfig, sibling.rawToken), null);
    assert.equal(await validateAuthToken(handle.db, testConfig, recovery.rawToken), null);
    assert.equal((await handle.db.select().from(sessions)).length, 0);
    assert.equal(await get(handle.db, 'connection', 'agent'), undefined);
    assert.equal(await get(handle.db, 'access', 'access'), undefined);
    assert.equal(await get(handle.db, 'blocked', 'usr_admin'), true);
  } finally {
    handle.close();
  }
});

test('admin routes enforce role and passkey deletion prevents deleting last passkey', async () => {
  const handle = openDatabase(':memory:');
  try {
    const now = Date.now();
    await handle.db.insert(users).values([
      {
        id: 'usr_admin',
        displayName: 'Admin',
        role: 'admin',
        preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
        aiAccessMode: 'off',
        createdAt: now,
      },
      {
        id: 'usr_member',
        displayName: 'Member',
        role: 'member',
        preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
        aiAccessMode: 'off',
        createdAt: now,
      },
    ]);

    await handle.db.insert(passkeys).values({
      id: 'cred_1',
      userId: 'usr_admin',
      publicKey: 'ZmFrZQ==',
      counter: 0,
      transports: '[]',
      deviceLabel: 'Laptop',
      createdAt: now,
    });

    const app = createApp(testConfig, handle);
    const adminSes = await createSession(handle.db, testConfig, 'usr_admin');
    const memberSes = await createSession(handle.db, testConfig, 'usr_member');

    // Member cannot call admin invite endpoint
    const memberInvite = await app.request('/api/admin/invites', {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${memberSes.rawToken}` },
    });
    assert.equal(memberInvite.status, 403);

    // Admin can mint invite
    const adminInvite = await app.request('/api/admin/invites', {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${adminSes.rawToken}` },
    });
    assert.equal(adminInvite.status, 200);
    const inviteJson = (await adminInvite.json()) as { id: string; url: string; expiresAt: number };
    assert.ok(inviteJson.url.startsWith('https://reverb.example.com/invite/'));

    // The admin sees the invites that still work, without their addresses, and can cancel one.
    const as = (raw: string, path: string, method = 'GET') =>
      app.request(path, { method, headers: { cookie: `${SESSION_COOKIE_NAME}=${raw}` } });
    await mintAuthToken(handle.db, testConfig, { type: 'invite', ttlMs: -1 });
    const used = await mintAuthToken(handle.db, testConfig, { type: 'invite' });
    await markAuthTokenUsed(handle.db, used.id);
    const reset = await mintAuthToken(handle.db, testConfig, { type: 'recovery', targetUserId: 'usr_member' });
    assert.equal((await as(memberSes.rawToken, '/api/admin/invites')).status, 403);
    const waiting = await (await as(adminSes.rawToken, '/api/admin/invites')).json();
    assert.deepEqual(waiting, { invites: [{ id: inviteJson.id, expiresAt: inviteJson.expiresAt }] });
    const raw = inviteJson.url.split('/').pop()!;
    assert.equal((await as(memberSes.rawToken, `/api/admin/invites/${inviteJson.id}`, 'DELETE')).status, 403);
    assert.ok(await validateAuthToken(handle.db, testConfig, raw));
    assert.equal((await as(adminSes.rawToken, `/api/admin/invites/${inviteJson.id}`, 'DELETE')).status, 200);
    assert.equal(await validateAuthToken(handle.db, testConfig, raw), null);
    // Only a waiting invite: not a used one, and not a reset link.
    assert.equal((await as(adminSes.rawToken, `/api/admin/invites/${used.id}`, 'DELETE')).status, 404);
    assert.equal((await as(adminSes.rawToken, `/api/admin/invites/${reset.id}`, 'DELETE')).status, 404);
    assert.ok(await validateAuthToken(handle.db, testConfig, reset.rawToken));

    // Cannot delete last passkey
    const delLast = await app.request('/api/auth/passkeys/cred_1', {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${adminSes.rawToken}` },
    });
    assert.equal(delLast.status, 400);
  } finally {
    handle.close();
  }
});

test('a member renames only their own passkeys, with a name of 1 to 60 characters', async () => {
  const handle = openDatabase(':memory:');
  try {
    const now = Date.now();
    const person = (id: string) => ({ id, displayName: id, role: 'member' as const, preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off' as const, createdAt: now });
    await handle.db.insert(users).values([person('usr_a'), person('usr_b')]);
    const key = (id: string, userId: string) => ({ id, userId, publicKey: 'ZmFrZQ==', counter: 0, transports: '[]', deviceLabel: 'Passkey', createdAt: now });
    await handle.db.insert(passkeys).values([key('cred_a', 'usr_a'), key('cred_b', 'usr_b')]);
    const app = createApp(testConfig, handle);
    const ses = await createSession(handle.db, testConfig, 'usr_a');
    const rename = (id: string, deviceLabel: unknown) =>
      app.request(`/api/auth/passkeys/${id}`, {
        method: 'PATCH',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ deviceLabel }),
      });

    assert.equal((await rename('cred_a', '  Work laptop  ')).status, 200);
    assert.equal((await rename('cred_a', '   ')).status, 400);
    assert.equal((await rename('cred_a', 'x'.repeat(61))).status, 400);
    assert.equal((await rename('cred_b', 'Not mine')).status, 404);

    const list = (await (await app.request('/api/auth/passkeys', { headers: { cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` } })).json()) as {
      passkeys: { id: string; deviceLabel: string }[];
    };
    assert.deepEqual(list.passkeys.map((p) => p.deviceLabel), ['Work laptop']);
    const other = handle.sqlite.prepare("SELECT device_label AS n FROM passkeys WHERE id = 'cred_b'").get() as { n: string };
    assert.equal(other.n, 'Passkey');
  } finally {
    handle.close();
  }
});
