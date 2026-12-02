import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { passkeys, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from './session.js';
import { markAuthTokenUsed, mintAuthToken, validateAuthToken } from './tokens.js';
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
    const inviteJson = (await adminInvite.json()) as { url: string };
    assert.ok(inviteJson.url.startsWith('https://reverb.example.com/invite/'));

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
