import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './client.js';
import { users } from './schema.js';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';

test('openDatabase initializes schema and supports Drizzle CRUD', async () => {
  const handle = openDatabase(':memory:');
  try {
    const now = Date.now();
    await handle.db.insert(users).values({
      id: 'u_admin',
      displayName: 'Admin',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: now,
    });

    const rows = await handle.db.select().from(users);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayName, 'Admin');
    assert.equal(rows[0].role, 'admin');
  } finally {
    handle.close();
  }
});
