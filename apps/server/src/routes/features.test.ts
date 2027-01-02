import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES, THEME_IDS } from '@reverb/shared';
import { userPreferencesSchema } from '@reverb/shared/schemas';
import { loadConfig } from '../env.js';
import { openDatabase, slugifyStackName } from '../db/client.js';
import { createApp } from '../index.js';
import { users } from '../db/schema.js';
import { createSession, parseUserPreferences, SESSION_COOKIE_NAME } from '../auth/session.js';
import { createVersionRoutes, isNewerVersion } from './version.js';
import { createInitialFsrsFields, scheduleReview } from '../services/fsrs.js';
import { csvTransferAdapter } from '../services/transfer/index.js';

test('preferences support 26 themes, 6 sound packs, and legacy migrations', () => {
  assert.equal(DEFAULT_USER_PREFERENCES.soundPack, 'off');
  assert.equal(DEFAULT_USER_PREFERENCES.textToSpeech, false);
  const migrated = userPreferencesSchema.parse({ theme: 'slate', sound: false });
  assert.equal(migrated.theme, 'indigo');
  assert.equal(migrated.soundPack, 'off');

  const migratedSepia = userPreferencesSchema.parse({ theme: 'sepia', soundPack: 'chime' });
  assert.equal(migratedSepia.theme, 'mauve');
  assert.equal(migratedSepia.soundPack, 'chime');

  const full = userPreferencesSchema.parse({ theme: 'viridian', soundPack: 'droplet' });
  assert.equal(full.theme, 'viridian');
  for (const [old, now] of [['paper', 'prism'], ['studio', 'ash'], ['sage', 'viridian'], ['ocean', 'indigo'], ['plum', 'mauve']]) {
    assert.equal(userPreferencesSchema.parse({ theme: old }).theme, now);
  }
  assert.equal(new Set(THEME_IDS).size, 26);
  for (const theme of THEME_IDS) assert.equal(userPreferencesSchema.parse({ theme }).theme, theme);
  assert.equal(userPreferencesSchema.safeParse({ theme: 'toString' }).success, false);
  assert.equal(full.soundPack, 'droplet');
});

test('a saved value that this version does not know gets its default, and the other preferences stay', () => {
  const stored = { ...DEFAULT_USER_PREFERENCES, appearance: 'dark', timeZone: 'Europe/Istanbul', learnAheadMinutes: 5 };
  const read = parseUserPreferences(JSON.stringify({ ...stored, theme: 'glow-of-the-future' }));
  assert.deepEqual(read, { ...stored, theme: 'prism' });
  assert.deepEqual(parseUserPreferences('null'), DEFAULT_USER_PREFERENCES);
  assert.deepEqual(parseUserPreferences('{'), DEFAULT_USER_PREFERENCES);
});

test('version check compares semver and handles 404 or newer GitHub releases', async () => {
  assert.equal(isNewerVersion('0.2.0', '0.1.0'), true);
  assert.equal(isNewerVersion('v1.0.0', '0.9.9'), true);
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
  assert.equal(isNewerVersion('0.0.9', '0.1.0'), false);

  const handle = openDatabase(':memory:');
  const cfg = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
  });
  try {
    await handle.db.insert(users).values({
      id: 'usr_v',
      displayName: 'Ver',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const session = await createSession(handle.db, cfg, 'usr_v');
    const cookie = `${SESSION_COOKIE_NAME}=${session.rawToken}`;

    // Mock 404 (no releases yet)
    const noReleaseApp = createVersionRoutes(handle.db, cfg, async () => new Response(null, { status: 404 }));
    const res404 = await noReleaseApp.request('/check', { headers: { cookie } });
    assert.equal(res404.status, 200);
    const body404 = (await res404.json()) as { updateAvailable: boolean; latestVersion: string | null };
    assert.equal(body404.updateAvailable, false);
    assert.equal(body404.latestVersion, null, 'nothing to compare with is not "up to date"');

    // Mock newer release
    const newerApp = createVersionRoutes(
      handle.db,
      cfg,
      async () =>
        new Response(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://github.com/aloglu/reverb/releases/tag/v9.9.9' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const resNew = await newerApp.request('/check', { headers: { cookie } });
    assert.equal(resNew.status, 200);
    const bodyNew = (await resNew.json()) as { updateAvailable: boolean; latestVersion: string };
    assert.equal(bodyNew.updateAvailable, true);
    assert.equal(bodyNew.latestVersion, '9.9.9');
  } finally {
    handle.close();
  }
});

test('media upload, auth isolation, card image attachment, and study queue work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-media-test-'));
  const cfg = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
    DATA_DIR: tmpDir,
  });
  const handle = openDatabase(cfg.dbPath);

  try {
    await handle.db.insert(users).values([
      {
        id: 'usr_a',
        displayName: 'Alice',
        role: 'admin',
        preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
        aiAccessMode: 'off',
        createdAt: Date.now(),
      },
      {
        id: 'usr_b',
        displayName: 'Bob',
        role: 'member',
        preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
        aiAccessMode: 'off',
        createdAt: Date.now(),
      },
    ]);

    const sessA = await createSession(handle.db, cfg, 'usr_a');
    const sessB = await createSession(handle.db, cfg, 'usr_b');
    const app = createApp(cfg, handle);

    // 1. Reject spoofed MIME type (HTML claiming to be image/png)
    const badForm = new FormData();
    badForm.append('file', new File(['<html><script>alert(1)</script></html>'], 'evil.png', { type: 'image/png' }));
    const badRes = await app.request('/api/media', {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` },
      body: badForm,
    });
    assert.equal(badRes.status, 400);

    // 2. Upload valid PNG as Alice (16 bytes with real PNG magic header)
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    const form = new FormData();
    form.append('file', new File([pngBytes], 'diagram.png', { type: 'image/png' }));
    const upRes = await app.request('/api/media', {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` },
      body: form,
    });
    assert.equal(upRes.status, 201);
    const { id: mediaId } = (await upRes.json()) as { id: string };
    assert.ok(mediaId.startsWith('med_'));

    // 3. Alice can fetch it (with sandbox CSP); Bob gets 404
    const getA = await app.request(`/api/media/${mediaId}`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` },
    });
    assert.equal(getA.status, 200);
    assert.equal(getA.headers.get('content-type'), 'image/png');
    assert.match(getA.headers.get('vary') ?? '', /cookie/i);
    assert.equal(getA.headers.get('content-security-policy'), "default-src 'none'; sandbox");

    const getB = await app.request(`/api/media/${mediaId}`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessB.rawToken}` },
    });
    assert.equal(getB.status, 404);

    // 4. Attach image to a card and verify it appears in study queue
    const stkRes = await app.request('/api/stacks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}`,
      },
      body: JSON.stringify({ name: 'Anatomy', tabColor: 'good' }),
    });
    const { id: stackId } = (await stkRes.json()) as { id: string };

    const crdRes = await app.request('/api/cards', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}`,
      },
      body: JSON.stringify({
        stackId,
        front: 'Identify this bone',
        back: 'Femur',
        frontImageId: mediaId,
      }),
    });
    assert.equal(crdRes.status, 201);
    const { id: cardId } = (await crdRes.json()) as { id: string };

    const qRes = await app.request(`/api/study/queue?stackId=${stackId}`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` },
    });
    assert.equal(qRes.status, 200);
    const qBody = (await qRes.json()) as { queue: { frontImageId: string | null }[] };
    assert.equal(qBody.queue[0]?.frontImageId, mediaId);

    const owner = { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` };
    const deleteImage = () => app.request('/api/media/' + mediaId, { method: 'DELETE', headers: owner });
    assert.equal((await deleteImage()).status, 409);
    const wrongAccount = await app.request('/api/study/review', {
      method: 'POST', headers: { ...owner, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'different-account', cardId, rating: 3 }),
    });
    assert.equal(wrongAccount.status, 401);

    // 5. Retain the image until the card leaves Trash permanently.
    const delCard = await app.request(`/api/cards/${cardId}`, {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` },
    });
    assert.equal(delCard.status, 200);

    const afterDel = await app.request(`/api/media/${mediaId}`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}` },
    });
    assert.equal(afterDel.status, 200);
    assert.equal((await deleteImage()).status, 409);
    const { trashId } = (await delCard.json()) as { trashId: string };
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${sessA.rawToken}`, 'X-Confirm-Delete': trashId };
    assert.equal((await app.request('/api/library/trash/' + trashId, { method: 'DELETE', headers })).status, 200);
    assert.equal((await app.request('/api/media/' + mediaId, { headers })).status, 404);
  } finally {
    handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stack slugs are readable, deduplicated per user, and update on rename', async () => {
  assert.equal(slugifyStackName('Phrasal Verbs!'), 'phrasal-verbs');
  assert.equal(slugifyStackName('Türkçe Kelimeler'), 'turkce-kelimeler');
  assert.equal(slugifyStackName('日本語'), 'stack');

  const handle = openDatabase(':memory:');
  const cfg = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
  });
  try {
    await handle.db.insert(users).values({
      id: 'usr_s',
      displayName: 'Slugger',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const sess = await createSession(handle.db, cfg, 'usr_s');
    const headers = {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}`,
    };
    const app = createApp(cfg, handle);

    const r1 = await app.request('/api/stacks', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'World History' }),
    });
    assert.equal(r1.status, 201);
    const b1 = (await r1.json()) as { id: string; slug: string };
    assert.equal(b1.slug, 'world-history');

    const r2 = await app.request('/api/stacks', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'World History' }),
    });
    assert.equal(r2.status, 201);
    const b2 = (await r2.json()) as { id: string; slug: string };
    assert.equal(b2.slug, 'world-history-2');

    const patch = await app.request(`/api/stacks/${b2.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'Modern Art' }),
    });
    assert.equal(patch.status, 200);
    const pBody = (await patch.json()) as { slug: string };
    assert.equal(pBody.slug, 'modern-art');
  } finally {
    handle.close();
  }
});

test('FSRS cards in Learning graduate to Review after second Good rating', () => {
  const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
  const initial = createInitialFsrsFields(t0);
  const first = scheduleReview(initial, 3, t0);
  assert.equal(first.stateAfter, 1); // Learning
  assert.equal(first.next.learningSteps, 1);

  const second = scheduleReview(first.next, 3, first.next.due);
  assert.equal(second.stateAfter, 2); // Graduated to Review!
  assert.ok(second.next.scheduledDays >= 1);
});

test('study queue rejects NaN limit safely, Origin CSRF check blocks cross-origin POST, and CSV strips BOM', async () => {
  const bomCsv = '\uFEFFfront,back,hint,cardType,tags\nHello,World,,basic,test';
  const { cards: parsed } = csvTransferAdapter.parse(bomCsv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].front, 'Hello');

  const handle = openDatabase(':memory:');
  const cfg = loadConfig({
    REVERB_SECRET: '0123456789abcdef0123456789abcdef',
    APP_URL: 'http://localhost:3000',
  });
  try {
    await handle.db.insert(users).values({
      id: 'usr_sec',
      displayName: 'Sec',
      role: 'admin',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const sess = await createSession(handle.db, cfg, 'usr_sec');
    const app = createApp(cfg, handle);

    const qRes = await app.request('/api/study/queue?limit=abc', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` },
    });
    assert.equal(qRes.status, 200);

    const csrfRes = await app.request('/api/stacks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
        cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}`,
      },
      body: JSON.stringify({ name: 'Evil' }),
    });
    assert.equal(csrfRes.status, 403);

    const renameRes = await app.request('/api/admin/users/usr_sec', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}`,
      },
      body: JSON.stringify({ displayName: 'Abdullah' }),
    });
    assert.equal(renameRes.status, 200);
    const renameBody = (await renameRes.json()) as { ok: boolean; displayName: string };
    assert.equal(renameBody.displayName, 'Abdullah');

    // Admin list includes study totals and omits retired provider fields
    const listRes = await app.request('/api/admin/users', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      users: { id: string; cardCount: number; lastReviewAt: number | null }[];
    };
    assert.equal(listBody.users[0]?.cardCount, 0);
    assert.equal('monthlyUsedCents' in listBody.users[0], false);
    assert.equal(listBody.users[0].lastReviewAt, null);

    // With a stack, two cards and one review: the counts and the last review time.
    handle.sqlite.exec(`
      INSERT INTO stacks (id, user_id, name, created_at, updated_at) VALUES ('stk_sec', 'usr_sec', 'S', 1, 1);
      INSERT INTO cards (id, stack_id, user_id, front, due, created_at, updated_at) VALUES
        ('crd_1', 'stk_sec', 'usr_sec', 'a', 1, 1, 1), ('crd_2', 'stk_sec', 'usr_sec', 'b', 1, 1, 1);
      INSERT INTO review_logs (id, card_id, user_id, rating, state_before, state_after, reviewed_at) VALUES
        ('rl_1', 'crd_1', 'usr_sec', 3, 0, 1, 1000), ('rl_2', 'crd_2', 'usr_sec', 3, 0, 1, 5000);
    `);
    const counted = ((await (await app.request('/api/admin/users', {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` },
    })).json()) as { users: { id: string; cardCount: number; stackCount: number; lastReviewAt: number | null }[] }).users.find(
      (u) => u.id === 'usr_sec',
    )!;
    assert.deepEqual([counted.cardCount, counted.stackCount, counted.lastReviewAt], [2, 1, 5000]);
    handle.sqlite.exec("DELETE FROM review_logs; DELETE FROM cards; DELETE FROM stacks WHERE id = 'stk_sec';");

    // Admin cannot delete own account
    const selfDel = await app.request('/api/admin/users/usr_sec', {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` },
    });
    assert.equal(selfDel.status, 400);

    // Admin can delete another member
    await handle.db.insert(users).values({
      id: 'usr_mem',
      displayName: 'Member',
      role: 'member',
      preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
      aiAccessMode: 'off',
      createdAt: Date.now(),
    });
    const memDel = await app.request('/api/admin/users/usr_mem', {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` },
    });
    assert.equal(memDel.status, 200);
  } finally {
    handle.close();
  }
});

test('a changed front sets the card type: no hidden words makes a basic card, hidden words a cloze card', async () => {
  const handle = openDatabase(':memory:');
  const cfg = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });
  try {
    await handle.db.insert(users).values({
      id: 'usr_c', displayName: 'C', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: Date.now(),
    });
    const sess = await createSession(handle.db, cfg, 'usr_c');
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${sess.rawToken}` };
    const app = createApp(cfg, handle);
    const stack = (await (await app.request('/api/stacks', { method: 'POST', headers, body: JSON.stringify({ name: 'Cells' }) })).json()) as { id: string };
    const made = await app.request('/api/cards', {
      method: 'POST', headers, body: JSON.stringify({ stackId: stack.id, cardType: 'cloze', front: 'The {{nucleus}} holds DNA', back: '' }),
    });
    const { id } = (await made.json()) as { id: string };
    const typeOf = async () => (await handle.sqlite.prepare('SELECT card_type t FROM cards WHERE id = ?').get(id) as { t: string }).t;
    assert.equal(await typeOf(), 'cloze');

    const patch = (body: object) => app.request(`/api/cards/${id}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
    assert.equal((await patch({ back: 'a part of a cell' })).status, 200);
    assert.equal(await typeOf(), 'cloze', 'a change to the back keeps the type');
    assert.equal((await patch({ front: 'The nucleus holds DNA' })).status, 200);
    assert.equal(await typeOf(), 'basic', 'no hidden words left: basic');
    assert.equal((await patch({ front: 'The {{nucleus}} holds DNA' })).status, 200);
    assert.equal(await typeOf(), 'cloze', 'a hidden word again: cloze');
    // Two changes at the same time, to different fields: both stay.
    await Promise.all([patch({ back: 'new back' }), patch({ hint: 'new hint' }), patch({ suspended: true })]);
    const both = handle.sqlite.prepare('SELECT back, hint, suspended FROM cards WHERE id = ?').get(id);
    assert.deepEqual({ ...both }, { back: 'new back', hint: 'new hint', suspended: 1 });
    const patchStack = (body: object) => app.request(`/api/stacks/${stack.id}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
    await Promise.all([patchStack({ name: 'Renamed' }), patchStack({ tabColor: 'teal' })]);
    const named = handle.sqlite.prepare('SELECT name, tab_color FROM stacks WHERE id = ?').get(stack.id);
    assert.deepEqual({ ...named }, { name: 'Renamed', tab_color: 'teal' });
    // The same rule when a card is made: the front decides, not the type sent.
    const plain = await app.request('/api/cards', {
      method: 'POST', headers, body: JSON.stringify({ stackId: stack.id, cardType: 'cloze', front: 'Mitochondria', back: '' }),
    });
    assert.equal(((await plain.json()) as { cardType: string }).cardType, 'basic');
    assert.equal((await patch({ cardType: 'basic', front: 'The {{x}} holds DNA' })).status, 200);
    assert.equal(await typeOf(), 'cloze', 'hidden words make a cloze card, whatever type is sent');
  } finally {
    handle.close();
  }
});
