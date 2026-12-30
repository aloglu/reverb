import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { endRecoveredAccess } from '../auth/tokens.js';
import { openDatabase, type DatabaseHandle } from '../db/client.js';
import { cards, media, readOnlyLinks, reviewLogs, stacks, studyPresets, users } from '../db/schema.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import { createBackup } from '../services/backup.js';
import { trashCards } from '../services/library.js';
import { takeTurn } from '../services/links.js';
import { RateLimiter } from '../services/rateLimit.js';

const SECRET = '0123456789abcdef0123456789abcdef';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Link {
  id: string;
  name: string;
  on: boolean;
  all: boolean;
  stackIds: string[];
  lastUsedAt: number | null;
  url: string | null;
}
interface FeedCard {
  id: string;
  stack: string;
  front: string;
  frontText: string;
  backText: string;
  frontImage: string | null;
  due: boolean;
}

async function setup(run: (t: Awaited<ReturnType<typeof build>>) => Promise<void>, feedLimit?: RateLimiter) {
  const t = await build(feedLimit);
  try {
    await run(t);
  } finally {
    t.handle.close();
    fs.rmSync(t.dataDir, { recursive: true, force: true });
  }
}

async function build(feedLimit?: RateLimiter) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-links-'));
  const config = loadConfig({ REVERB_SECRET: SECRET, APP_URL: 'https://reverb.example.com', DATA_DIR: dataDir });
  const handle: DatabaseHandle = openDatabase(config.dbPath);
  const { db } = handle;
  const app = createApp(config, handle, { feedLimit });
  const now = Date.now();
  const prefs = JSON.stringify({ ...DEFAULT_USER_PREFERENCES, timeZone: 'UTC' });
  for (const id of ['ann', 'ben']) {
    await db.insert(users).values({ id, displayName: `Name of ${id}`, role: id === 'ann' ? 'admin' : 'member', preferencesJson: prefs, aiAccessMode: 'off', createdAt: now });
    await db.insert(studyPresets).values({ id: 'prs_' + id, userId: id, name: 'Default', isDefault: true, newPerDay: 2, createdAt: now, updatedAt: now });
  }
  const stack = (id: string, userId: string, sortOrder: number) =>
    db.insert(stacks).values({ id, userId, name: `Stack ${id}`, slug: id, sortOrder, createdAt: now, updatedAt: now });
  await stack('words', 'ann', 0);
  await stack('birds', 'ann', 1);
  await stack('private', 'ann', 2);
  await stack('bens', 'ben', 0);
  const card = (id: string, stackId: string, more: Partial<typeof cards.$inferInsert> = {}) =>
    db.insert(cards).values({ id, stackId, userId: stackId === 'bens' ? 'ben' : 'ann', front: `front ${id}`, back: `back ${id}`, due: now, createdAt: now, updatedAt: now, ...more });
  const session = await createSession(db, config, 'ann');
  const bens = await createSession(db, config, 'ben');
  /** Settings, signed in. */
  const as = async (method: string, at: string, body?: object, raw = session.rawToken) => {
    const res = await app.request('/api/links' + at, {
      method,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${raw}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  /** A device: only the address, no cookie. */
  const get = (url: string, headers: Record<string, string> = {}) => app.request(url.replace('https://reverb.example.com', ''), { headers });
  const make = async (stackIds: string[] | 'all', name = 'Kitchen'): Promise<Link> => {
    const all = stackIds === 'all';
    const res = await as('POST', '', { name, all, stackIds: all ? [] : stackIds });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const feed = async (link: Link, at = '') => {
    const res = await get(link.url + at);
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };
  const fronts = async (link: Link, query: string) => ((await feed(link, '/cards' + query)).cards as FeedCard[]).map((c) => c.id);
  return { app, as, bens, card, config, dataDir, db, feed, fronts, get, handle, make, now };
}

test('a link shows only the chosen stacks, with counts and cards, and nothing about its owner', () =>
  setup(async ({ card, feed, fronts, make, get }) => {
    await card('w1', 'words', { front: '**Bold** word', back: '- one\n- two', hint: 'h' });
    await card('w2', 'words', { suspended: true });
    await card('b1', 'birds', { front: 'The {{robin}} sings', back: 'It is *small*', cardType: 'cloze' });
    await card('p1', 'private');
    await card('x1', 'bens');
    const link = await make(['words', 'birds']);
    assert.match(link.url!, /^https:\/\/reverb\.example\.com\/api\/feed\/[0-9a-hjkmnp-tv-z]{20}$/);

    assert.deepEqual(await feed(link), {
      due: 2,
      stacks: [
        { id: 'words', name: 'Stack words', cards: 1, due: 1 },
        { id: 'birds', name: 'Stack birds', cards: 1, due: 1 },
      ],
    });
    const all = await feed(link, '/cards?show=all');
    assert.deepEqual(all, {
      total: 2,
      cards: [
        { id: 'w1', stackId: 'words', stack: 'Stack words', type: 'basic', front: '**Bold** word', back: '- one\n- two', hint: 'h', frontText: 'Bold word', backText: 'one\ntwo', frontImage: null, backImage: null, due: true },
        { id: 'b1', stackId: 'birds', stack: 'Stack birds', type: 'cloze', front: 'The {{robin}} sings', back: 'It is *small*', hint: '', frontText: 'The ____ sings', backText: 'The robin sings\nIt is small', frontImage: null, backImage: null, due: true },
      ],
    });
    assert.equal(JSON.stringify([await feed(link), all]).includes('Name of'), false);

    // One stack, pages, and a stack that is not shared.
    assert.deepEqual(await fronts(link, '?show=all&stack=birds'), ['b1']);
    assert.deepEqual(await fronts(link, '?show=all&limit=1&offset=1'), ['b1']);
    assert.equal((await get(link.url + '/cards?show=all&stack=private')).status, 404);
    for (const bad of ['show=new', 'limit=0', 'limit=501', 'limit=x', 'offset=-1', 'every=0m', 'every=5', 'every=5w'])
      assert.equal((await get(`${link.url}/cards?${bad}`)).status, 400, bad);
  }));

test('due follows the daily limits as in the app', () =>
  setup(async ({ card, feed, fronts, make, now }) => {
    // The preset allows 2 new cards a day: for each stack, and for all stacks together.
    for (const id of ['w1', 'w2', 'w3']) await card(id, 'words', { createdAt: now + Number(id[1]) });
    for (const id of ['b1', 'b2', 'b3']) await card(id, 'birds', { createdAt: now + 10 + Number(id[1]) });
    const link = await make(['words', 'birds']);
    const { due, stacks: list } = await feed(link);
    assert.equal(due, 2, 'as the badge on Today');
    assert.deepEqual(list.map((s: { due: number }) => s.due), [2, 2], 'as on each stack');
    assert.deepEqual(await fronts(link, ''), ['w1', 'w2']);
    assert.deepEqual(await fronts(link, '?stack=birds'), ['b1', 'b2'], 'as when you study this stack');
    // Today would take the new cards of the first stack.
    assert.deepEqual(await fronts(await make(['birds']), ''), []);
  }));

test('studied has the cards that are done for today, newest first', () =>
  setup(async ({ card, db, fronts, make, now }) => {
    const answered = (id: string, minutesAgo: number, due: number) =>
      card(id, 'words', { state: 2, due }).then(() =>
        db.insert(reviewLogs).values({ id: 'log_' + id, cardId: id, stackId: 'words', userId: 'ann', rating: 3, stateBefore: 2, stateAfter: 2, reviewedAt: now - minutesAgo }),
      );
    await answered('first', 2, now + 5 * DAY);
    await answered('last', 1, now + 5 * DAY);
    await answered('again', 0, now + 1000); // It comes back today: its answer must not show now.
    await answered('older', 3 * DAY, now + 5 * DAY);
    await card('untouched', 'words');
    assert.deepEqual(await fronts(await make('all'), '?show=studied'), ['last', 'first']);
  }));

test('every keeps a card for its time, and shows all cards before one comes again', () =>
  setup(async ({ card, fronts, make }) => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const at = (slot: number, count = 1) => takeTurn(ids, count, { n: 30, unit: 'm' }, 'seed', slot * 30 * 60_000 + 5, 'UTC');
    assert.deepEqual(takeTurn(ids, 1, { n: 30, unit: 'm' }, 'seed', 7 * 30 * 60_000, 'UTC'), at(7), 'the same card for the whole time');
    for (const start of [0, 3, 1234567])
      assert.deepEqual(Array.from({ length: 5 }, (_, i) => at(start + i)[0]).sort(), ids);
    assert.equal(new Set([0, 1, 2, 3, 4].flatMap((s) => at(s, 2))).size, 5);
    assert.equal(at(3, 9).length, 5, 'never one card two times on a screen');
    assert.deepEqual(takeTurn([], 1, { n: 1, unit: 'h' }, 'seed', 0, 'UTC'), []);
    // A day starts at 4 AM for the owner, not at midnight in UTC.
    const day = (iso: string) => takeTurn(ids, 1, { n: 1, unit: 'd' }, 'seed', Date.parse(iso), 'Europe/Istanbul')[0];
    assert.equal(day('2026-06-10T02:00:00Z'), day('2026-06-11T00:30:00Z'));
    assert.notEqual(day('2026-06-11T00:30:00Z'), day('2026-06-11T01:30:00Z'));

    for (const id of ids) await card(id, 'words');
    const link = await make(['words']);
    assert.equal((await fronts(link, '?show=all&every=1h')).length, 1);
    assert.equal((await fronts(link, '?show=all&every=1h&limit=3')).length, 3);
  }));

test('a stack in Trash leaves the link, nothing takes its place, and Restore brings it back', () =>
  setup(async ({ app, as, card, config, db, feed, fronts, make }) => {
    await card('w1', 'words');
    await card('b1', 'birds');
    const link = await make(['words']);
    const event = await trashCards(db, 'ann', { stackId: 'words' });
    assert.deepEqual(await feed(link), { due: 0, stacks: [] });
    assert.deepEqual(await fronts(link, '?show=all'), []);
    // The form cannot show the stack now. To save another choice keeps it.
    assert.equal((await as('PATCH', '/' + link.id, { name: 'Stairs', all: false, stackIds: [] })).body.name, 'Stairs');
    const saved = await as('PATCH', '/' + link.id, { name: 'Hall', all: false, stackIds: ['birds'] });
    assert.deepEqual(saved.body.stackIds, ['birds']);
    const session = await createSession(db, config, 'ann');
    const restored = await app.request(`/api/library/trash/${event}/restore`, {
      method: 'POST',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(restored.status, 200, await restored.text());
    assert.deepEqual((await fronts(link, '?show=all')).sort(), ['b1', 'w1']);
  }));

test('off, replaced, deleted and wrong addresses all get the same answer', () =>
  setup(async ({ as, card, get, make }) => {
    await card('w1', 'words');
    const link = await make('all');
    const told = async (url: string) => {
      const res = await get(url);
      return [res.status, await res.text()];
    };
    const never = await told('/api/feed/' + '0'.repeat(20));
    assert.equal(never[0], 404);
    assert.deepEqual(await told('/api/feed/short'), never);

    // Typed by hand: capitals, and O for 0.
    const code = link.url!.split('/').pop()!;
    assert.equal((await get('/api/feed/' + code.toUpperCase().replace(/0/g, 'O').replace(/1/g, 'L'))).status, 200);

    await as('PATCH', '/' + link.id, { on: false });
    for (const at of ['', '/cards', '/media/x']) assert.deepEqual(await told(link.url + at), never);
    await as('PATCH', '/' + link.id, { on: true });
    const next = (await as('POST', `/${link.id}/address`)).body as Link;
    assert.notEqual(next.url, link.url);
    assert.deepEqual(await told(link.url!), never);
    assert.equal((await get(next.url!)).status, 200);
    await as('DELETE', '/' + link.id);
    assert.deepEqual(await told(next.url!), never);
  }));

test('a member manages only their own links, and cannot share the stacks of others', () =>
  setup(async ({ app, as, bens, db, make }) => {
    assert.equal((await app.request('/api/links')).status, 401);
    const link = await make(['words']);
    assert.deepEqual((await as('GET', '')).body.links, [link]);
    assert.deepEqual((await as('GET', '', undefined, bens.rawToken)).body.links, []);
    assert.equal((await as('PATCH', '/' + link.id, { on: false }, bens.rawToken)).status, 404);
    assert.equal((await as('POST', `/${link.id}/address`, undefined, bens.rawToken)).status, 404);
    assert.equal((await as('DELETE', '/' + link.id, undefined, bens.rawToken)).status, 404);
    assert.equal((await as('POST', '', { name: 'x', all: false, stackIds: ['bens'] })).status, 404);
    assert.equal((await as('POST', '', { name: 'x', all: false, stackIds: [] })).status, 400);
    assert.equal((await as('POST', '', { name: ' ', all: true, stackIds: [] })).status, 400);
    // The database has no address that someone can read.
    const [row] = await db.select().from(readOnlyLinks);
    assert.equal(JSON.stringify(row).includes(link.url!.split('/').pop()!), false);
    for (let i = 1; i < 20; i++) await make('all');
    assert.equal((await as('POST', '', { name: 'x', all: true, stackIds: [] })).status, 409);
  }));

test('answers say "not modified", work on other websites, and only GET works', () =>
  setup(async ({ app, card, get, make, as }) => {
    await card('w1', 'words');
    const link = await make('all');
    const first = await get(link.url + '/cards');
    const tag = first.headers.get('etag')!;
    for (const known of [tag, `W/${tag}`, `"x", ${tag}`]) {
      const again = await get(link.url + '/cards', { 'if-none-match': known });
      assert.equal(again.status, 304);
      assert.equal(again.headers.get('access-control-allow-origin'), '*');
    }
    await card('w2', 'words');
    assert.equal((await get(link.url + '/cards', { 'if-none-match': tag })).status, 200);
    assert.equal(first.headers.get('access-control-allow-origin'), '*');
    assert.equal(first.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(first.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(first.headers.get('cache-control'), 'private, no-cache');
    assert.equal(first.headers.get('set-cookie'), null);
    const at = link.url!.replace('https://reverb.example.com', '');
    assert.equal((await app.request(at, { method: 'OPTIONS' })).status, 204);
    assert.equal((await app.request(at, { method: 'POST' })).status, 404);
    // Only these addresses are open to other websites.
    const own = await app.request('/api/links');
    assert.equal(own.headers.get('access-control-allow-origin'), null);
    assert.equal(own.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.ok((await as('GET', '')).body.links[0].lastUsedAt);
  }));

test('an image shows only while a shared card uses it', () =>
  setup(async ({ app, as, card, config, db, feed, get, make, now }) => {
    fs.mkdirSync(path.join(config.dataDir, 'media'), { recursive: true });
    for (const id of ['med_a', 'med_b']) {
      await db.insert(media).values({ id, userId: 'ann', mimeType: 'image/png', ext: 'png', sizeBytes: 3, createdAt: now });
      fs.writeFileSync(path.join(config.dataDir, 'media', id + '.png'), 'png');
    }
    await card('w1', 'words', { frontImageId: 'med_a' });
    await card('p1', 'private', { frontImageId: 'med_b' });
    const link = await make(['words']);
    const { frontImage } = (await feed(link, '/cards?show=all')).cards[0];
    assert.equal(frontImage, link.url + '/media/med_a');
    const image = await get(frontImage);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(image.headers.get('cache-control'), 'private, no-cache');
    const tag = image.headers.get('etag');
    assert.ok(tag);
    const cached = { 'if-none-match': 'W/' + tag };
    assert.equal((await get(frontImage, cached)).status, 304);
    assert.equal((await get(frontImage, { 'if-none-match': '"other"' })).status, 200);
    await as('PATCH', '/' + link.id, { on: false });
    assert.equal((await get(frontImage, cached)).status, 404);
    await as('PATCH', '/' + link.id, { on: true });
    const session = await createSession(db, config, 'ann');
    const own = await app.request('/api/media/med_a', { headers: { cookie: SESSION_COOKIE_NAME + '=' + session.rawToken } });
    assert.match(own.headers.get('cache-control')!, /^private, .*immutable/);
    assert.equal((await get(link.url + '/media/med_b')).status, 404);
    await db.update(cards).set({ suspended: true }).where(eq(cards.id, 'w1'));
    assert.equal((await get(frontImage)).status, 404);
    assert.equal((await get(frontImage, cached)).status, 404);
  }));

test('too many requests from one address have to wait', () =>
  setup(async ({ get, make }) => {
    const link = await make('all');
    assert.equal((await get(link.url!)).status, 200);
    assert.equal((await get(link.url!)).status, 200);
    const res = await get(link.url!);
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
  }, new RateLimiter(2, 60_000)));

test('a backup keeps the links, switched off; account recovery deletes them', () =>
  setup(async ({ as, config, dataDir, db, get, handle, make }) => {
    const link = await make('all');
    const { file } = await createBackup(handle, dataDir, path.join(dataDir, 'backups'));
    assert.equal((await get(link.url!)).status, 200, 'the live link stays on');

    const { unzipSync } = await import('fflate');
    const copyPath = path.join(dataDir, 'copy.db');
    fs.writeFileSync(copyPath, unzipSync(fs.readFileSync(file))['reverb.db']);
    const copy = openDatabase(copyPath);
    try {
      const [row] = await copy.db.select().from(readOnlyLinks);
      assert.equal(row.isOn, false);
      // With the same REVERB_SECRET the address is the same. With another one, it needs a new address.
      const list = async (cfg: typeof config) => {
        const ses = await createSession(copy.db, cfg, 'ann');
        const res = await createApp(cfg, copy).request('/api/links', { headers: { cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` } });
        return ((await res.json()) as { links: Link[] }).links;
      };
      assert.equal((await list(config))[0].url, link.url);
      const other = loadConfig({ REVERB_SECRET: SECRET.split('').reverse().join(''), APP_URL: config.origin, DATA_DIR: dataDir });
      assert.equal((await list(other))[0].url, null);
    } finally {
      copy.close();
    }

    await endRecoveredAccess(db, 'ann', Date.now());
    assert.equal((await db.select().from(readOnlyLinks)).length, 0);
    assert.equal((await get(link.url!)).status, 404);
    assert.equal((await as('GET', '')).status, 401);
  }));

test('link settings never enter the cache', () =>
  setup(async ({ app, as, make }) => {
    const { id } = await make('all');
    for (const res of [
      await as('GET', ''),
      await as('POST', '', { name: 'Desk', all: true, stackIds: [] }),
      await as('PATCH', '/' + id, { on: false }),
      await as('POST', '/' + id + '/address'),
      await as('PATCH', '/' + id, {}),
      await app.request('/api/links'),
      await app.request('/api/links', { method: 'POST', headers: { origin: 'https://other.example' } }),
      await as('DELETE', '/' + id),
    ]) assert.equal(res.headers.get('cache-control'), 'no-store', String(res.status));
  }));

test('recovery stops an open link request', () =>
  setup(async ({ app, db, config }) => {
    const session = await createSession(db, config, 'ann');
    const data = new TextEncoder().encode(JSON.stringify({ name: 'Desk', all: true, stackIds: [] }));
    // Start recovery only when the handler has checked the session and asks for the body.
    const body = new ReadableStream({
      async pull(controller) {
        await endRecoveredAccess(db, 'ann', Date.now());
        controller.enqueue(data);
        controller.close();
      },
    }, { highWaterMark: 0 });
    const request = new Request(config.origin + '/api/links', {
      method: 'POST', body, duplex: 'half',
      headers: {
        cookie: SESSION_COOKIE_NAME + '=' + session.rawToken,
        'content-type': 'application/json',
        'content-length': String(data.length),
      },
    } as RequestInit);
    assert.equal((await app.request(request)).status, 401);
    assert.deepEqual(await db.select().from(readOnlyLinks), []);
  }));

test('access and stack changes succeed or fail together', () =>
  setup(async ({ as, make, card, fronts, get }) => {
    await card('w', 'words');
    await card('p', 'private');
    const link = await make('all');
    await as('PATCH', '/' + link.id, { on: false });
    const change = { name: 'Desk', on: true, all: false, stackIds: ['words'] };
    assert.equal((await as('PATCH', '/' + link.id, { ...change, stackIds: ['bens'] })).status, 404);
    assert.equal((await get(link.url!)).status, 404);
    assert.equal((await as('PATCH', '/' + link.id, change)).body.name, 'Desk');
    assert.deepEqual(await fronts(link, '?show=all'), ['w']);
  }));

test('feed cloze text keeps private characters', () =>
  setup(async ({ card, make, feed }) => {
    await card('w', 'words', { front: '\uE000 {{a\uEFFF}}', back: '', cardType: 'cloze' });
    const [item] = (await feed(await make(['words']), '/cards?show=all')).cards;
    assert.equal(item.frontText, '\uE000 ____');
    assert.equal(item.backText, '\uE000 a\uEFFF');
  }));
