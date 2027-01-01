import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PREFERENCES, type Activity } from '@reverb/shared';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { openDatabase } from '../db/client.js';
import { media, users } from '../db/schema.js';
import { loadConfig } from '../env.js';
import { createApp } from '../index.js';
import { runCleanup } from '../services/cleanup.js';
import { studySessions } from '../services/history.js';

const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000' });

async function setup(t: test.TestContext) {
  const handle = openDatabase(':memory:');
  t.after(() => handle.close());
  const app = createApp(config, handle);
  const as = async (id: string) => {
    await handle.db.insert(users).values({
      id, displayName: id, role: 'member', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
    });
    const { rawToken } = await createSession(handle.db, config, id);
    return async (method: string, url: string, body?: unknown, status?: number) => {
      const res = await app.request(url, {
        method,
        headers: { 'content-type': 'application/json', cookie: SESSION_COOKIE_NAME + '=' + rawToken, ...(method === 'DELETE' ? { 'X-Confirm-Delete': url.split('/').pop()! } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const value = (await res.json()) as any;
      if (status) assert.equal(res.status, status, JSON.stringify(value));
      else assert.ok(res.ok, method + ' ' + url + ' ' + JSON.stringify(value));
      return value;
    };
  };
  const call = await as('u1');
  const history = async (): Promise<Activity[]> => (await call('GET', '/api/history')).activity;
  const stack = async (name: string): Promise<string> => (await call('POST', '/api/stacks', { name })).id;
  const add = async (stackId: string, front: string, back = ''): Promise<string> => (await call('POST', '/api/cards', { stackId, front, back })).id;
  const undo = (a: Activity, status?: number) => call('POST', `/api/approvals/${a.id}/undo`, {}, status);
  // As if the last changes were long ago, so that the next one starts its own line.
  const later = () => handle.sqlite.exec("UPDATE mcp_records SET expires_at = expires_at - 3600000 WHERE kind = 'activity'");
  const card = async (stackId: string, id: string) => (await call('GET', '/api/cards?stackId=' + stackId)).cards.find((c: { id: string }) => c.id === id);
  return { handle, as, call, history, stack, add, undo, later, card };
}
const say = (list: Activity[]) => list.map((a) => a.summary);

test('typing in one card stays one line, and its Undo brings back the first text', async (t) => {
  const { call, history, stack, add, undo, later, card } = await setup(t);
  const s = await stack('Electronics');
  const id = await add(s, 'What is an {{LED}}?', 'A light.');
  later();
  for (const back of ['A small', 'A small light']) await call('PATCH', '/api/cards/' + id, { back });
  let [edit, ...rest] = await history();
  assert.equal(edit.summary, 'Edited “What is an LED?”');
  assert.deepEqual(edit.parts, [{ label: 'Before', value: 'A light.' }, { label: 'After', value: 'A small light' }]);
  assert.deepEqual([edit.name, edit.connectionId, edit.undoable], ['You', '', true]);
  assert.deepEqual(say(rest), ['Added “What is an LED?” to Electronics', 'Created the stack Electronics']);
  // The card is no longer as it was added.
  assert.equal(rest[0].undoable, false);

  // An answer does not take the Undo away, and the Undo keeps the schedule.
  await call('POST', '/api/study/review', { cardId: id, rating: 4 });
  edit = (await history()).find((a) => a.id === edit.id)!;
  assert.equal(edit.undoable, true);
  await undo(edit);
  const now = await card(s, id);
  assert.equal(now.back, 'A light.');
  assert.equal(now.isDue, false);
  edit = (await history()).find((a) => a.id === edit.id)!;
  assert.deepEqual([edit.undone, edit.undoable], [true, false]);
  await undo(edit, 409);

  // Later, a new line. Both sides say which one they are.
  later();
  await call('PATCH', '/api/cards/' + id, { back: '', hint: 'glows' });
  assert.deepEqual((await history())[0].parts.map((p) => p.label + ': ' + p.value), ['Back before: A light.', 'Back after: Empty', 'Hint before: Empty', 'Hint after: glows']);
  // A save without a change adds nothing.
  const { length } = await history();
  await call('PATCH', '/api/cards/' + id, { hint: 'glows' });
  assert.equal((await history()).length, length);
});

test('a replaced image stays for the Undo, and one in between does not', async (t) => {
  const { handle, call, history, stack, add, undo, later, card } = await setup(t);
  const s = await stack('Birds');
  const id = await add(s, 'Owl');
  for (const name of ['med_a', 'med_b', 'med_c'])
    await handle.db.insert(media).values({ id: name, userId: 'u1', ext: 'png', mimeType: 'image/png', sizeBytes: 1, createdAt: Date.now() });
  await call('PATCH', '/api/cards/' + id, { frontImageId: 'med_a' });
  later();
  for (const frontImageId of ['med_b', 'med_c']) await call('PATCH', '/api/cards/' + id, { frontImageId });
  const left = async () => (await handle.db.select({ id: media.id }).from(media)).map((m) => m.id).sort();
  assert.deepEqual(await left(), ['med_a', 'med_c']);
  const [line] = await history();
  assert.deepEqual([line.icon, line.parts], ['image', [{ label: 'Before', value: 'Image' }, { label: 'After', value: 'New image' }]]);
  await undo(line);
  assert.equal((await card(s, id)).frontImageId, 'med_a');
});

test('cards added one after another are one line, and so is an import', async (t) => {
  const { call, history, stack, add, undo, card } = await setup(t);
  const s = await stack('Vocabulary');
  for (const front of ['jocular', 'acrimonious', 'terse']) await add(s, front);
  const [added, ...rest] = await history();
  assert.equal(added.summary, 'Added 3 cards to Vocabulary');
  assert.deepEqual(added.parts, [{ label: 'Cards', value: 'jocular, acrimonious, terse' }]);
  assert.equal(rest.length, 1);
  const cards = Array.from({ length: 12 }, (_, i) => ({ front: 'Word ' + i, back: '' }));
  await call('POST', `/api/transfer/stacks/${s}/import`, { format: 'json', content: JSON.stringify({ cards }) });
  const [imported] = await history();
  assert.equal(imported.summary, 'Imported 12 cards to Vocabulary');
  assert.match(imported.parts[0].value, /^Word 0, .* and 2 more$/);
  await undo(imported);
  assert.equal((await call('GET', '/api/cards?stackId=' + s)).cards.length, 3);
  await undo(added);
  assert.equal((await call('GET', '/api/cards?stackId=' + s)).cards.length, 0);
  assert.equal(await card(s, 'none'), undefined);
});

test('move, pause and delete show their cards, and putting them back marks the line as undone', async (t) => {
  const { call, history, stack, add, undo, later } = await setup(t);
  const from = await stack('Electronics'), to = await stack('Physics');
  const ids = [await add(from, 'A'), await add(from, 'B')];
  later();
  const batch = (action: string, stackId?: string) => call('POST', '/api/cards/batch', { cardIds: ids, action, stackId });
  await batch('move', to);
  let [line] = await history();
  assert.equal(line.summary, 'Moved 2 cards to Physics');
  assert.deepEqual(line.parts.map((p) => p.label + ': ' + p.value.split(', ').sort().join(', ')), ['From: Electronics', 'To: Physics', 'Cards: A, B']);
  // The Undo in the message moves them back.
  await batch('move', from);
  const all = await history();
  assert.deepEqual([all[0].id, all[0].undone], [line.id, true]);

  await batch('suspend');
  [line] = await history();
  assert.equal(line.summary, 'Paused 2 cards in Electronics');
  await undo(line);
  assert.ok((await call('GET', '/api/cards?stackId=' + from)).cards.every((c: { suspended: boolean }) => !c.suspended));

  await batch('delete');
  [line] = await history();
  assert.equal(line.summary, 'Deleted 2 cards from Electronics');
  const { events } = await call('GET', '/api/library/trash');
  await call('POST', `/api/library/trash/${events[0].id}/restore`, {});
  assert.deepEqual((await history()).slice(0, 1).map((a) => [a.id, a.undone]), [[line.id, true]]);

  // Only one of them, and then the other for good: its name leaves History.
  await batch('delete');
  const bin = (await call('GET', '/api/library/trash')).events[0].id;
  await call('POST', `/api/library/trash/${bin}/restore`, { ids: [ids[0]] });
  let list = await history();
  assert.equal(list[0].summary, 'Restored “A”');
  assert.deepEqual([list[1].undoable, list[1].undone], [false, false]);
  await call('DELETE', '/api/library/trash/' + bin);
  list = await history();
  assert.equal(list[0].summary, 'Permanently deleted 1 card');

  await call('DELETE', '/api/stacks/' + from);
  [line] = await history();
  assert.deepEqual([line.summary, line.parts, line.undoable], ['Deleted the stack Electronics', [{ label: 'Card', value: 'A' }], true]);
  await call('DELETE', '/api/library/trash/all');
  list = await history();
  assert.equal(list[0].summary, 'Emptied Trash');
  assert.deepEqual([list[1].parts, list[1].undoable], [[], false]);
});

test('text of cards that are deleted for good leaves every line, also when Trash expires', async (t) => {
  const { handle, call, history, stack, add, later } = await setup(t);
  const s = await stack('S');
  for (const expires of [false, true]) {
    const id = await add(s, 'SECRET front', 'SECRET back');
    later();
    const other = await add(s, 'Stays');
    await call('PATCH', '/api/cards/' + id, { back: 'SECRET two' });
    await call('POST', '/api/cards/batch', { cardIds: [id, other], action: 'suspend' });
    await call('DELETE', '/api/cards/' + id);
    assert.match(JSON.stringify(await history()), /SECRET/);
    if (expires) {
      handle.sqlite.exec('UPDATE trash SET expires_at = 1');
      await runCleanup(handle, { ...config, dataDir: '/nonexistent' });
    } else await call('DELETE', '/api/library/trash/' + (await call('GET', '/api/library/trash')).events[0].id);
    const stored = handle.sqlite.prepare("SELECT group_concat(value) v FROM mcp_records WHERE kind='activity'").get()!.v as string;
    assert.doesNotMatch(stored, /SECRET/);
    const lines = say(await history());
    for (const line of ['Deleted 1 card from S', 'Paused 2 cards in S', 'Edited 1 card', 'Added “Stays” to S', 'Added 1 card to S']) assert.ok(lines.includes(line), line);
    later();
  }
});

test('a deleted card offers no Undo while its stack is gone, and a long name is cut between emoji', async (t) => {
  const { call, history, stack, add, undo } = await setup(t);
  const s = await stack('S');
  await call('DELETE', '/api/cards/' + (await add(s, 'x'.repeat(58) + '😀😀')));
  const find = async () => (await history()).find((a) => a.icon === 'trash' && a.summary.includes('x'))!;
  assert.equal((await find()).summary, 'Deleted “' + 'x'.repeat(58) + '…” from S');
  assert.equal((await find()).undoable, true);
  await call('DELETE', '/api/stacks/' + s);
  assert.equal((await find()).undoable, false);
  await undo((await history())[0]);
  await undo(await find());
});

test('settings of stacks and presets join into one line, and going back removes it', async (t) => {
  const { call, history, stack, later } = await setup(t);
  const s = await stack('Electronics');
  const { presets } = await call('GET', '/api/presets');
  const preset = '/api/presets/' + presets[0].id;
  const { newPerDay } = presets[0];
  for (const n of [15, 10]) await call('PATCH', preset, { newPerDay: n });
  let [line, ...rest] = await history();
  assert.equal(line.summary, 'Changed New per Day in ' + presets[0].name);
  assert.deepEqual(line.parts, [{ label: 'Before', value: String(newPerDay) }, { label: 'After', value: '10' }]);
  assert.equal(line.undoable, false);
  assert.equal(rest.length, 1);
  await call('PATCH', preset, { newPerDay });
  assert.equal((await history()).length, 1);

  await call('PATCH', '/api/stacks/' + s, { name: 'Circuits' });
  assert.equal((await history())[0].summary, 'Renamed Electronics to Circuits');
  later();
  const { preset: own } = await call('POST', '/api/presets', { name: 'Slow' });
  await call('PATCH', '/api/stacks/' + s, { presetId: own.id, newLimit: 5, newLimitToday: 0 });
  [line] = await history();
  assert.equal(line.summary, 'Changed the options in Circuits');
  assert.deepEqual(line.parts.map((p) => p.label + ': ' + p.value), ['New per Day: Not set → 5', 'New Today: Not set → 0', `Preset: ${presets[0].name} → Slow`]);
  await call('DELETE', '/api/presets/' + own.id);
  assert.equal((await history())[0].summary, 'Deleted the preset Slow');
});

test('History belongs to one member, and clearing the study history clears its sessions', async (t) => {
  const { as, call, history, stack, add } = await setup(t);
  const s = await stack('Electronics');
  const id = await add(s, 'A');
  await call('POST', '/api/study/review', { cardId: id, rating: 3 });
  assert.equal((await history())[0].summary, 'Studied Electronics, 1 card');
  const other = await as('u2');
  assert.deepEqual((await other('GET', '/api/history')).activity, []);
  await other('POST', `/api/approvals/${(await history())[1].id}/undo`, {}, 409);
  await call('DELETE', '/api/stats/history');
  assert.deepEqual(say(await history()), ['Added “A” to Electronics', 'Created the stack Electronics']);
});

test('study sessions split at a pause, by who answered and by mode', () => {
  const minute = 60_000;
  const answer = (id: string, at: number, cardId: string | null, stackId: string, mode: 'fsrs' | 'free' = 'fsrs') => ({ id, cardId, stackId, mode, time: at * minute });
  const names = new Map([['a', 'A'], ['b', 'B'], ['c', 'C']]);
  const list = studySessions(
    [
      answer('1', 0, 'x', 'a'),
      answer('2', 1, 'x', 'a'),
      answer('3', 2, 'y', 'b'),
      answer('4', 3, 'z', 'a'),
      answer('5', 50, 'x', 'a'),
      answer('6', 51, 'y', 'b'),
      answer('7', 52, 'w', 'c'),
      answer('8', 53, 'w', 'c', 'free'),
      answer('9', 100, null, 'gone'),
    ],
    new Map([['4', { connectionId: 'one', name: 'Claude' }]]),
    names,
  );
  assert.deepEqual(list.map((l) => [l.name, l.summary, l.time / minute]), [
    ['You', 'Studied A and B, 2 cards', 2],
    ['Claude', 'Studied A, 1 card', 3],
    ['You', 'Studied 3 stacks, 3 cards', 52],
    ['You', 'Practiced C, 1 card', 53],
    ['You', 'Studied 1 card', 100],
  ]);
  assert.deepEqual(list[2].parts, [{ label: 'Stacks', value: 'A, B, C' }]);
});

test('undo is not offered or done if it would leave a card with a blank front', async (t) => {
  const { handle, call, history, stack, add, undo, later, card } = await setup(t);
  const s = await stack('Pictures');
  for (const id of ['med_1', 'med_2'])
    await handle.db.insert(media).values({ id, userId: 'u1', ext: 'png', mimeType: 'image/png', sizeBytes: 1, createdAt: Date.now() });

  // Direction 1: image added, then front text cleared.
  const c1 = await add(s, 'Owl');
  later();
  await call('PATCH', '/api/cards/' + c1, { frontImageId: 'med_1' });
  const addImg = (await history())[0];
  assert.equal(addImg.undoable, true);
  later();
  await call('PATCH', '/api/cards/' + c1, { front: '' });
  const clearText = (await history())[0];
  assert.equal(clearText.undoable, true);
  assert.equal((await history()).find((a) => a.id === addImg.id)!.undoable, false);
  await undo(addImg, 409);
  assert.equal((await card(s, c1)).frontImageId, 'med_1');
  // Undoing the text clear makes adding the image undoable again.
  await undo(clearText);
  assert.equal((await history()).find((a) => a.id === addImg.id)!.undoable, true);
  await undo(addImg);
  assert.equal((await card(s, c1)).frontImageId, null);
  assert.equal((await card(s, c1)).front, 'Owl');

  // Direction 2: text added to a picture-only card, then image removed.
  later();
  const c2 = (await call('POST', '/api/cards', { stackId: s, front: '', frontImageId: 'med_2' })).id as string;
  later();
  await call('PATCH', '/api/cards/' + c2, { front: 'Robin' });
  const addText = (await history())[0];
  assert.equal(addText.undoable, true);
  later();
  await call('PATCH', '/api/cards/' + c2, { frontImageId: null });
  const dropImg = (await history())[0];
  assert.equal(dropImg.undoable, true);
  assert.equal((await history()).find((a) => a.id === addText.id)!.undoable, false);
  await undo(addText, 409);
  assert.equal((await card(s, c2)).front, 'Robin');
  await undo(dropImg);
  assert.equal((await history()).find((a) => a.id === addText.id)!.undoable, true);
  await undo(addText);
  assert.equal((await card(s, c2)).front, '');
  assert.equal((await card(s, c2)).frontImageId, 'med_2');

  // Pre-0.7 record (whole rows in before, no fields): works when front is kept.
  later();
  const c3 = await add(s, 'Before');
  later();
  await call('PATCH', '/api/cards/' + c3, { front: 'After' });
  const { eq } = await import('drizzle-orm');
  const { cards: cardsTable } = await import('../db/schema.js');
  const { digest } = await import('../services/library.js');
  const [rowAfter] = await handle.db.select().from(cardsTable).where(eq(cardsTable.id, c3));
  const rowBefore = { ...rowAfter, front: 'Before' };
  const legacyId = 'legacy-undo';
  handle.sqlite.prepare("INSERT INTO mcp_records (kind, id, user_id, connection_id, value, expires_at) VALUES ('activity', ?, 'u1', '', ?, ?)")
    .run(legacyId, JSON.stringify({
      id: legacyId, time: Date.now(), connectionId: '', name: 'You', revision: 0, userId: 'u1',
      summary: 'Legacy edit', icon: 'edit', parts: [], outcome: 'Completed', undoable: true,
      undo: { type: 'cards', ids: [c3], before: [rowBefore], after: digest([rowAfter]) },
    }), Date.now() + 86_400_000);
  const legacy = (await history()).find((a) => a.id === legacyId)!;
  assert.equal(legacy.undoable, true);
  await undo(legacy);
  assert.equal((await card(s, c3)).front, 'Before');
});

test('imported keeps the word Imported after its cards are permanently deleted', async (t) => {
  const { call, history, stack } = await setup(t);
  const s = await stack('Import');
  await call('POST', `/api/transfer/stacks/${s}/import`, { format: 'json', content: JSON.stringify({ cards: [{ front: 'Secret import', back: '' }] }) });
  const cards = (await call('GET', '/api/cards?stackId=' + s)).cards;
  await call('DELETE', '/api/cards/' + cards[0].id);
  const bin = (await call('GET', '/api/library/trash')).events[0].id;
  await call('DELETE', '/api/library/trash/' + bin);
  const lines = say(await history());
  assert.ok(lines.includes('Imported 1 card to Import'), JSON.stringify(lines));
});
