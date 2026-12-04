import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { authTokens, cards, media, sessions, stacks, users } from '../db/schema.js';
import { createInitialFsrsFields } from './fsrs.js';
import { runCleanup } from './cleanup.js';

const DAY = 86_400_000;

test('cleanup removes old unused data and keeps everything in use', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-clean-'));
  const config = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
    DATA_DIR: dataDir,
  });
  const handle = openDatabase(':memory:');
  const now = Date.now();
  const mediaDir = path.join(dataDir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const old = new Date(now - 2 * DAY);
  const file = (name: string, aged = true) => {
    const p = path.join(mediaDir, name);
    fs.writeFileSync(p, 'x');
    if (aged) fs.utimesSync(p, old, old);
  };

  try {
    await handle.db.insert(users).values({
      id: 'u1', displayName: 'U', role: 'admin', preferencesJson: '{}', aiAccessMode: 'off', createdAt: 1,
    });
    await handle.db.insert(stacks).values({ id: 's1', userId: 'u1', name: 'S', createdAt: 1, updatedAt: 1 });

    const sess = (id: string, expiresAt: number) =>
      handle.db.insert(sessions).values({ id, userId: 'u1', tokenHash: id, expiresAt, createdAt: 1 });
    await sess('ses_expired', now - 1000);
    await sess('ses_live', now + DAY);

    const tok = (id: string, expiresAt: number, usedAt: number | null) =>
      handle.db.insert(authTokens).values({ id, type: 'invite', tokenHash: id, createdByUserId: 'u1', expiresAt, usedAt, createdAt: 1 });
    await tok('tok_old_expired', now - 31 * DAY, null);
    await tok('tok_old_used', now + DAY, now - 31 * DAY);
    await tok('tok_recent_used', now + DAY, now - DAY);
    await tok('tok_open', now + DAY, null);

    const img = (id: string, createdAt: number) =>
      handle.db.insert(media).values({ id, userId: 'u1', mimeType: 'image/png', ext: 'png', sizeBytes: 1, createdAt });
    await img('med_used', now - 5 * DAY);
    await img('med_orphan', now - 5 * DAY);
    await img('med_fresh', now - 1000);
    for (const id of ['med_used', 'med_orphan', 'med_fresh']) file(`${id}.png`);
    file('med_stray.png');
    file('med_stray_new.png', false);
    file('notes.txt');
    await handle.db.insert(cards).values({
      id: 'c1', stackId: 's1', userId: 'u1', front: 'q', frontImageId: 'med_used',
      ...createInitialFsrsFields(1), createdAt: 1, updatedAt: 1,
    });

    const result = await runCleanup(handle, config, now);
    assert.deepEqual(result, { sessions: 1, tokens: 2, media: 1, files: 1 });

    const ids = async (table: typeof sessions | typeof authTokens | typeof media) =>
      (await handle.db.select({ id: table.id }).from(table)).map((r) => r.id).sort();
    assert.deepEqual(await ids(sessions), ['ses_live']);
    assert.deepEqual(await ids(authTokens), ['tok_open', 'tok_recent_used']);
    assert.deepEqual(await ids(media), ['med_fresh', 'med_used']);
    assert.deepEqual(fs.readdirSync(mediaDir).sort(), ['med_fresh.png', 'med_stray_new.png', 'med_used.png', 'notes.txt']);
  } finally {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
