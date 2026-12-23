import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { DEFAULT_USER_PREFERENCES, MAX_DRAFT_NOTES } from '@reverb/shared';
import { loadConfig } from '../env.js';
import { openDatabase } from '../db/client.js';
import { createApp } from '../index.js';
import { aiBoards, aiDrafts, aiUsageLogs, cards, media, reviewLogs, stacks, users } from '../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../auth/session.js';
import { DraftGenerationError, type DraftGenerationParams, type GeneratedCard, type KeyTest } from '../services/ai.js';
import { runCleanup } from '../services/cleanup.js';
import { DraftBoards } from '../services/draftBoard.js';
import { inRestoreMode, RestoreBusyError } from '../services/restoreMode.js';

// The AI Assist board: drafts are made and kept on the server, whatever the page does.

interface Draft {
  id: string;
  front: string;
  back: string;
  hint: string;
  hintOn: boolean;
  off: boolean;
  frontImageId: string | null;
}
interface Board {
  notes: string;
  style: string;
  stackId: string | null;
  newStackName: string | null;
  task: string | null;
  taskDraftId: string | null;
  note: { text: string; tone: string } | null;
  canUndo: boolean;
  drafts: Draft[];
}

const basic = (front: string, back = `${front} answer`, replaces?: number | null): GeneratedCard => ({ cardType: 'basic', front, back, hint: '', replaces });

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-drafts-'));
  const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir });
  const handle = openDatabase(':memory:');
  const row = { preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'shared' as const, aiSharedAllowed: true, createdAt: 1 };
  await handle.db.insert(users).values([
    { ...row, id: 'u1', displayName: 'A', role: 'admin' },
    { ...row, id: 'u2', displayName: 'B', role: 'member' },
  ]);
  await handle.db.insert(stacks).values({ id: 's1', userId: 'u1', name: 'Capitals', slug: 'capitals', tabColor: 'accent', aiInstructions: 'One example each.', createdAt: 1, updatedAt: 1 });

  /** What the model answers next. It can wait in the middle, for `go`. */
  const model = {
    answer: [] as GeneratedCard[],
    params: null as unknown as DraftGenerationParams,
    /** Wait after so many cards. */
    pauseAfter: Infinity,
    /** For a change: the numbers of the drafts to take out. */
    remove: undefined as number[] | undefined,
    /** Cards that the model wrote in a wrong form. */
    unusable: 0,
    /** Lose the connection after so many cards. */
    failAfter: Infinity,
    calls: 0,
    keyTest: (_key: string, _name: string): KeyTest => ({}),
    go: () => {},
  };
  const app = createApp(config, handle, {
    aiKeyTest: async (_provider, apiKey, name) => model.keyTest(apiKey, name),
    aiGenerator: async (params) => {
      model.params = params;
      model.calls += 1;
      let sent = 0;
      let cutShort: 'stopped' | undefined;
      for (const card of model.answer) {
        if (sent === model.pauseAfter) {
          await new Promise<void>((resolve) => {
            model.go = resolve;
            params.signal?.addEventListener('abort', () => resolve());
          });
        }
        if (params.signal?.aborted) {
          cutShort = 'stopped';
          break;
        }
        if (sent === model.failAfter) throw new DraftGenerationError(new Error('fetch failed'), null);
        params.onCard?.(card);
        sent += 1;
      }
      return { cards: model.answer.slice(0, sent), remove: model.remove, unusable: model.unusable, cutShort, inputTokens: 10, outputTokens: 10, costMicroUsd: 5, estimated: false };
    },
  });
  const as = async (userId: string) => {
    const ses = await createSession(handle.db, config, userId);
    const headers = { 'content-type': 'application/json', cookie: `${SESSION_COOKIE_NAME}=${ses.rawToken}` };
    const call = (method: string, url: string, body?: object) => app.request(url, { method, headers, body: body && JSON.stringify(body) });
    const read = async () => (await (await call('GET', '/api/ai/drafts')).json()) as Board;
    const until = async (ok: (b: Board) => boolean) => {
      for (let i = 0; i < 400; i++) {
        const board = await read();
        if (ok(board)) return board;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('This did not happen in time.');
    };
    const start = async (body: object) => (await call('POST', '/api/ai/drafts', body)).status;
    const run = async (body: object) => {
      assert.equal(await start(body), 202);
      return until((b) => !b.task);
    };
    return { call, read, until, start, run };
  };
  const me = await as('u1');
  await me.call('PUT', '/api/admin/ai-key', { provider: 'openrouter', model: 'm', apiKey: 'sk-12345678' });
  return {
    app, config, handle, model, me, as,
    close: () => {
      handle.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const fronts = (b: Board) => b.drafts.map((d) => d.front);

test('cards appear while the model writes, and the run goes on without the page', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two'), basic('Three')];
    t.model.pauseAfter = 2;
    assert.equal(await t.me.start({ notes: 'Numbers', stackId: 's1' }), 202);
    const half = await t.me.until((b) => b.drafts.length === 2);
    assert.equal(half.task, 'draft');
    assert.equal(half.notes, 'Numbers');
    assert.equal(half.stackId, 's1');
    assert.equal(t.model.params.stackInstructions, 'One example each.');

    t.model.go();
    const done = await t.me.until((b) => !b.task);
    assert.deepEqual(fronts(done), ['One', 'Two', 'Three']);
    assert.equal((await t.handle.db.select().from(cards)).length, 0, 'nothing is a card before the user adds it');
  } finally {
    t.close();
  }
});

test('Draft More keeps the drafts, the edits and the order', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two')];
    const [one, two] = (await t.me.run({ notes: 'Numbers' })).drafts;
    await t.me.call('PATCH', `/api/ai/drafts/${one.id}`, { front: 'One, in my words' });
    await t.me.call('PATCH', `/api/ai/drafts/${two.id}`, { off: true });

    // A draft that the user left out is not suggested again.
    t.model.answer = [basic('Two'), basic('Three')];
    const more = await t.me.run({ notes: 'Numbers' });
    assert.deepEqual(fronts(more), ['One, in my words', 'Two', 'Three']);
    assert.equal(more.drafts[1].off, true);
    assert.deepEqual(t.model.params.excludeFronts, ['One, in my words', 'Two']);
  } finally {
    t.close();
  }
});

test('Stop keeps the cards that are ready; Start Over empties the board, also during a run', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two'), basic('Three')];
    t.model.pauseAfter = 1;
    await t.me.start({ notes: 'Numbers' });
    await t.me.until((b) => b.drafts.length === 1);
    assert.equal(await t.me.start({ notes: 'Numbers' }), 409, 'one run at a time');
    await t.me.call('POST', '/api/ai/drafts/stop');
    const stopped = await t.me.until((b) => !b.task);
    assert.deepEqual(fronts(stopped), ['One']);
    assert.equal(stopped.note, null);

    t.model.answer = [basic('Four'), basic('Five')];
    await t.me.start({ notes: 'Numbers' });
    await t.me.until((b) => b.drafts.length === 2);
    await t.me.call('DELETE', '/api/ai/drafts');
    const empty = await t.me.read();
    assert.deepEqual([empty.drafts, empty.notes, empty.task], [[], '', null]);
    assert.equal((await t.handle.db.select().from(aiBoards)).length, 0);
    assert.equal(await t.me.start({ notes: 'Numbers' }), 202, 'the place is free again');
  } finally {
    t.close();
  }
});

test('a change replaces, adds and can be undone; words that the user wrote after it stay', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two'), basic('Three')];
    const first = await t.me.run({ notes: 'Numbers' });
    await t.me.call('PATCH', `/api/ai/drafts/${first.drafts[0].id}`, { off: true });

    // The numbers count the drafts that are wanted: 1 is "Two".
    t.model.answer = [basic('Two!', 'b', 1), basic('Three!', 'c', 2), basic('Four', 'd', null)];
    const changed = await t.me.run({ kind: 'change', notes: 'Numbers', request: 'Louder' });
    assert.deepEqual(t.model.params.task, {
      kind: 'change',
      drafts: [{ front: 'Two', back: 'Two answer', hint: '' }, { front: 'Three', back: 'Three answer', hint: '' }],
      request: 'Louder',
    });
    assert.deepEqual(fronts(changed), ['One', 'Two!', 'Three!', 'Four']);
    assert.equal(changed.canUndo, true);

    await t.me.call('PATCH', `/api/ai/drafts/${changed.drafts[2].id}`, { front: 'Three, by hand' });
    await t.me.call('POST', '/api/ai/drafts/undo');
    const undone = await t.me.read();
    assert.deepEqual(fronts(undone), ['One', 'Two', 'Three, by hand']);
    assert.equal(undone.drafts[1].back, 'Two answer');
    assert.equal(undone.canUndo, false);
  } finally {
    t.close();
  }
});

test('a change can remove and merge drafts, and Undo brings them back', async () => {
  const t = await setup();
  try {
    const u1 = t.me;
    t.model.answer = [basic('France', 'Paris'), basic('Spain', 'Madrid'), basic('Peru', 'Lima'), basic('Chile', 'Santiago')];
    await u1.run({ notes: 'Capitals', stackId: 's1' });

    // 3 and 4 become one. A number that is not there does no harm, and a draft that got new words stays.
    t.model.answer = [basic('Peru and Chile', 'Lima and Santiago', 3)];
    t.model.remove = [4, 3, 9];
    const merged = await u1.run({ kind: 'change', notes: 'Capitals', stackId: 's1', request: 'merge the last two' });
    assert.deepEqual(merged.drafts.map((d) => [d.front, d.off]), [['France', false], ['Spain', false], ['Peru and Chile', false], ['Chile', true]]);
    assert.equal(merged.canUndo, true);
    await u1.call('POST', '/api/ai/drafts/undo');
    assert.deepEqual((await u1.read()).drafts.map((d) => [d.front, d.off]), [['France', false], ['Spain', false], ['Peru', false], ['Chile', false]]);

    // Only a removal is a change too. The number counts the drafts that are not left out.
    await u1.call('PATCH', `/api/ai/drafts/${merged.drafts[0].id}`, { off: true });
    t.model.answer = [];
    t.model.remove = [1];
    const removed = await u1.run({ kind: 'change', notes: 'Capitals', stackId: 's1', request: 'remove Spain' });
    assert.equal(removed.note, null);
    assert.deepEqual(removed.drafts.map((d) => d.off), [true, true, false, false]);
    await u1.call('POST', '/api/ai/drafts/undo');
    assert.deepEqual((await u1.read()).drafts.map((d) => d.off), [true, false, false, false], 'what the user left out stays out');
  } finally {
    t.close();
  }
});

test('a run without cards says why', async () => {
  const t = await setup();
  try {
    const u1 = t.me;
    assert.match((await u1.run({ notes: 'hello' })).note!.text, /found nothing to make cards from/);
    assert.match((await u1.run({ notes: 'cards from https://example.org/page' })).note!.text, /cannot open links/);
    t.model.answer = [basic('France', 'Paris')];
    t.model.unusable = 2;
    assert.match((await u1.run({ notes: 'Capitals' })).note!.text, /Left out 2 cards that the AI model wrote in a wrong form/);
    t.model.unusable = 0;
    assert.match((await u1.run({ notes: 'Capitals' })).note!.text, /Nothing new to add/);
  } finally {
    t.close();
  }
});

test('Redo replaces one draft, and only that one', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two')];
    const { drafts } = await t.me.run({ notes: 'Numbers' });
    t.model.answer = [basic('Two, better')];
    const redone = await t.me.run({ kind: 'redo', notes: '', draftId: drafts[1].id });
    assert.deepEqual(fronts(redone), ['One', 'Two, better']);
    assert.equal(t.model.params.maxCards, 1);
    assert.deepEqual(t.model.params.excludeFronts, ['One'], 'the draft itself is not a repeat');
    await t.me.call('POST', '/api/ai/drafts/undo');
    assert.deepEqual(fronts(await t.me.read()), ['One', 'Two']);
    // Not a repeat of another draft.
    t.model.answer = [basic('One')];
    const repeat = await t.me.run({ kind: 'redo', notes: '', draftId: drafts[1].id });
    assert.deepEqual(fronts(repeat), ['One', 'Two']);
    assert.match(repeat.note!.text, /no better version/);
    assert.equal(await t.me.start({ kind: 'redo', draftId: 'gone' }), 400);
    assert.equal(await t.me.start({ kind: 'change', request: 'Shorter' }), 202, 'a refused request does not keep the place');
  } finally {
    t.close();
  }
});

test('added drafts leave the board with the cards; the rest waits, and an empty board forgets its notes', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two'), basic('Three')];
    const { drafts } = await t.me.run({ notes: 'Numbers', stackId: 's1' });
    const add = (...list: Draft[]) =>
      t.me.call('POST', '/api/cards/bulk', { stackId: 's1', cards: list.map((d) => ({ front: d.front, back: d.back })), draftIds: list.map((d) => d.id) });
    assert.equal((await add(drafts[0])).status, 201);
    assert.deepEqual(fronts(await t.me.read()), ['Two', 'Three']);
    await t.me.call('PATCH', `/api/ai/drafts/${drafts[1].id}`, { off: true });
    await add(drafts[2]);
    const empty = await t.me.read();
    assert.deepEqual([empty.drafts, empty.notes], [[], '']);
    assert.equal((await t.handle.db.select().from(cards)).length, 2);
  } finally {
    t.close();
  }
});

test('notes and choices are kept, and notes that are too long say so', async () => {
  const t = await setup();
  try {
    assert.equal((await t.me.call('PATCH', '/api/ai/drafts', { notes: 'Half a thought', style: 'cloze' })).status, 200);
    await t.me.call('PATCH', '/api/ai/drafts', { newStackName: 'Ideas' });
    const board = await t.me.read();
    assert.deepEqual([board.notes, board.style, board.newStackName], ['Half a thought', 'cloze', 'Ideas']);

    const long = await t.me.call('POST', '/api/ai/drafts', { notes: 'x'.repeat(MAX_DRAFT_NOTES + 1) });
    assert.equal(long.status, 400);
    assert.match(((await long.json()) as { error: string }).error, /too long.*50,000/);
    const none = await t.me.call('POST', '/api/ai/drafts', { notes: ' ' });
    assert.match(((await none.json()) as { error: string }).error, /notes or name a topic/);
  } finally {
    t.close();
  }
});

test('a restart in the middle of a run frees the board and says what happened', async () => {
  const t = await setup();
  try {
    await t.handle.db.insert(aiBoards).values({ userId: 'u1', notes: 'Numbers', task: 'draft', updatedAt: 1 });
    await t.handle.db.insert(aiDrafts).values({ id: 'd1', userId: 'u1', position: 1, front: 'One', back: '1', createdAt: 1 });
    const board = await t.me.read();
    assert.equal(board.task, null);
    assert.match(board.note!.text, /restarted/);
    assert.deepEqual(fronts(board), ['One']);
  } finally {
    t.close();
  }
});

test('a board belongs to one user', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('Mine')];
    const { drafts } = await t.me.run({ notes: 'Secret notes' });
    const other = await t.as('u2');
    const seen = await other.read();
    assert.deepEqual([seen.drafts, seen.notes], [[], '']);
    assert.equal((await other.call('PATCH', `/api/ai/drafts/${drafts[0].id}`, { front: 'Theirs' })).status, 404);
    assert.equal(await other.start({ kind: 'redo', draftId: drafts[0].id }), 400);
    await other.call('DELETE', '/api/ai/drafts');
    await other.call('POST', '/api/cards/bulk', { newStackName: 'X', cards: [{ front: 'a', back: 'b' }], draftIds: [drafts[0].id] });
    assert.deepEqual(fronts(await t.me.read()), ['Mine']);
    assert.equal((await t.app.request('/api/ai/drafts')).status, 401);
  } finally {
    t.close();
  }
});

test('the picture of a draft stays until the draft goes', async () => {
  const t = await setup();
  try {
    const dir = path.join(t.config.dataDir, 'media');
    fs.mkdirSync(dir, { recursive: true });
    const id = 'med_00000000-0000-4000-8000-000000000001';
    fs.writeFileSync(path.join(dir, `${id}.png`), 'x');
    await t.handle.db.insert(media).values({ id, userId: 'u1', mimeType: 'image/png', ext: 'png', sizeBytes: 1, createdAt: 1 });
    t.model.answer = [basic('One'), basic('Two')];
    const { drafts } = await t.me.run({ notes: 'Numbers' });
    assert.equal((await t.me.call('PATCH', `/api/ai/drafts/${drafts[0].id}`, { frontImageId: id })).status, 200);
    assert.equal((await t.me.call('PATCH', `/api/ai/drafts/${drafts[1].id}`, { frontImageId: 'med_other' })).status, 400);
    // The regular cleanup sees that a draft uses it.
    await runCleanup(t.handle, t.config);
    assert.equal(fs.existsSync(path.join(dir, `${id}.png`)), true);

    // Added: the card has the picture now.
    const res = await t.me.call('POST', '/api/cards/bulk', { stackId: 's1', cards: [{ front: 'One', back: '1', frontImageId: id }], draftIds: drafts.map((d) => d.id) });
    assert.equal(res.status, 201);
    assert.equal(fs.existsSync(path.join(dir, `${id}.png`)), true);

    // On a draft that is thrown away, the picture goes too.
    const id2 = 'med_00000000-0000-4000-8000-000000000002';
    fs.writeFileSync(path.join(dir, `${id2}.png`), 'x');
    await t.handle.db.insert(media).values({ id: id2, userId: 'u1', mimeType: 'image/png', ext: 'png', sizeBytes: 1, createdAt: 1 });
    t.model.answer = [basic('Nine')];
    const nine = (await t.me.run({ notes: 'Numbers' })).drafts[0];
    await t.me.call('PATCH', `/api/ai/drafts/${nine.id}`, { frontImageId: id2 });
    await t.me.call('DELETE', '/api/ai/drafts');
    assert.equal(fs.existsSync(path.join(dir, `${id2}.png`)), false);
  } finally {
    t.close();
  }
});

test('a failed run says why, keeps what is there, and frees the place', async () => {
  const t = await setup();
  try {
    t.model.answer = [basic('One'), basic('Two')];
    t.model.failAfter = 1;
    const board = await t.me.run({ notes: 'Numbers' });
    assert.deepEqual(fronts(board), ['One']);
    assert.equal(board.note?.tone, 'error');
    assert.match(board.note!.text, /could not reach the AI provider/);
    assert.equal(t.model.calls, 1, 'no second try after a card came in');

    // Nothing came in: one more try.
    t.model.failAfter = 0;
    await t.me.run({ notes: 'Numbers' });
    assert.equal(t.model.calls, 3);
    t.model.failAfter = Infinity;
    const again = await t.me.run({ notes: 'Numbers' });
    assert.deepEqual([fronts(again), again.note?.text], [['One', 'Two'], 'Left out 1 card that you have already.']);
  } finally {
    t.close();
  }
});

test('another stack leaves out the drafts that it has already, and the first one takes them back in', async () => {
  const t = await setup();
  try {
    await t.handle.db.insert(stacks).values({ id: 's2', userId: 'u1', name: 'Europe', slug: 'europe', tabColor: 'accent', createdAt: 1, updatedAt: 1 });
    const has = async (id: string, stackId: string, front: string, back: string) =>
      assert.equal((await t.me.call('POST', '/api/cards', { stackId, front, back })).status, 201, id);
    await has('c1', 's2', 'Capital of France?', 'Paris');
    await has('c2', 's2', 'Capital of Italy?', 'Rome');
    t.model.answer = [basic('Capital of France?', 'Paris'), basic('Capital of Italy?', 'Rome'), basic('Capital of Peru?', 'Lima')];
    const board = await t.me.run({ notes: 'capitals', stackId: 's1' });
    assert.equal(board.drafts.length, 3);
    const [france, italy, peru] = board.drafts;
    const offs = (b: Board) => b.drafts.map((d) => d.off);
    const choose = async (patch: object) => ((await (await t.me.call('PATCH', '/api/ai/drafts', patch)).json()) as { board: Board }).board;

    // Left out by the user before: that is not undone.
    await t.me.call('PATCH', `/api/ai/drafts/${peru.id}`, { off: true });
    const there = await choose({ stackId: 's2', newStackName: null });
    assert.deepEqual(offs(there), [true, true, true]);
    assert.equal(there.note?.text, 'Left out 2 drafts that this stack has already.');

    // Put back by the user: it stays in, also when the same stack is looked at again.
    await t.me.call('PATCH', `/api/ai/drafts/${france.id}`, { off: false });
    assert.deepEqual(offs(await choose({ stackId: 's2' })), [false, true, true]);

    const back = await choose({ stackId: 's1' });
    assert.deepEqual(offs(back), [false, false, true]);
    assert.equal(back.note, null);
    assert.equal(back.drafts[1].id, italy.id);

    // Drafts for a stack that is not made yet have nothing to repeat.
    await choose({ stackId: 's2' });
    assert.deepEqual(offs(await choose({ stackId: null, newStackName: 'New' })), [false, false, true]);
  } finally {
    t.close();
  }
});

test('a stack that is chosen while the model writes is looked at when it is done', async () => {
  const t = await setup();
  try {
    await t.handle.db.insert(stacks).values({ id: 's2', userId: 'u1', name: 'Europe', slug: 'europe', tabColor: 'accent', createdAt: 1, updatedAt: 1 });
    await t.me.call('POST', '/api/cards', { stackId: 's2', front: 'Capital of France?', back: 'Paris' });
    t.model.answer = [basic('Capital of France?', 'Paris'), basic('Capital of Peru?', 'Lima')];
    t.model.pauseAfter = 1;
    await t.me.start({ notes: 'capitals', stackId: 's1' });
    await t.me.until((b) => b.drafts.length === 1);
    await t.me.call('PATCH', '/api/ai/drafts', { stackId: 's2', newStackName: null });
    t.model.go();
    const board = await t.me.until((b) => !b.task);
    assert.deepEqual(board.drafts.map((d) => d.off), [true, false]);
    assert.equal(board.note?.text, 'Left out 1 draft that this stack has already.');
  } finally {
    t.close();
  }
});

test('before a restore, runs stop at once and keep what is ready', async () => {
  const t = await setup();
  const boards = new DraftBoards(t.handle.db, t.config, t.handle.transaction, async ({ signal, onCard }) => {
    onCard?.(basic('One?'));
    await new Promise<void>((r) => signal!.addEventListener('abort', () => r()));
    return { cards: [basic('One?')], cutShort: 'stopped', inputTokens: 1, outputTokens: 1, costMicroUsd: 1, estimated: false };
  });
  try {
    const [user] = await t.handle.db.select().from(users).where(eq(users.id, 'u1'));
    const run = boards.reserve('u1')!;
    await boards.start(
      { ...user, preferences: DEFAULT_USER_PREFERENCES } as never,
      { provider: 'openrouter', model: 'm', apiKey: 'k', shared: false },
      { kind: 'draft', notes: 'numbers', style: 'mixed', stackId: null, newStackName: null },
      run,
    );
    let seen: Board | null = null;
    await inRestoreMode(async () => {
      assert.equal(boards.isRunning('u1'), false, 'nothing writes during the restore');
      seen = (await boards.read('u1')) as unknown as Board;
    }, 50, () => boards.stopAll());
    assert.equal(seen!.task, null);
    assert.deepEqual(seen!.drafts.map((d) => d.front), ['One?']);
    // A run that does not end: the restore does not start.
    await assert.rejects(inRestoreMode(async () => 'never', 50, async () => false), RestoreBusyError);
  } finally {
    t.close();
  }
});

test('a rewrite suggests cards for one that is hard to remember, and changes it only when the user takes them', async () => {
  const t = await setup();
  try {
    const front = 'What does the liver do?';
    const { id } = (await (await t.me.call('POST', '/api/cards', { stackId: 's1', front, back: 'Makes bile, stores glycogen' })).json()) as { id: string };
    await t.me.call('POST', '/api/cards', { stackId: 's1', front: 'Largest organ?', back: 'The skin' });
    await t.handle.db.update(cards).set({ lapses: 8, reps: 20, state: 2, stability: 1, difficulty: 9, lastReview: 5 }).where(eq(cards.id, id));
    // The answer that made it a leech.
    const answer = (await (await t.me.call('POST', '/api/study/review', { cardId: id, rating: 1, mode: 'fsrs', recallMode: 'flip', elapsedMs: 1 })).json()) as { reviewLogId: string };
    assert.ok(answer.reviewLogId);

    // The old card, a repeat of another card, and two good ones.
    t.model.answer = [basic(front, 'Makes bile, stores glycogen'), basic('Largest organ?', 'The skin'), basic('Which fluid does the liver make?', 'Bile'), basic('In what form does the liver store glucose?', 'Glycogen')];
    const res = await t.me.call('POST', '/api/ai/rewrite', { cardId: id, refused: [{ front: 'Bad?', back: 'Yes' }] });
    assert.equal(res.status, 200);
    const got = ((await res.json()) as { cards: GeneratedCard[] }).cards;
    assert.deepEqual(got.map((c) => c.back), ['Bile', 'Glycogen']);
    assert.deepEqual(t.model.params.task, { kind: 'rewrite', card: { front, back: 'Makes bile, stores glycogen', hint: '' }, lapses: 9, refused: [{ front: 'Bad?', back: 'Yes' }] });
    assert.equal(t.model.params.stackInstructions, 'One example each.');
    assert.deepEqual(t.model.params.existingCardFronts, ['Largest organ? — The skin']);
    assert.equal((await t.me.read()).drafts.length, 0, 'the drafts are not touched');
    const cardOf = async () => (await t.handle.db.select().from(cards).where(eq(cards.id, id)))[0];
    assert.equal((await cardOf()).front, front, 'nothing changed yet');
    assert.equal((await t.handle.db.select().from(aiUsageLogs)).length, 1, 'it counts toward the limits');

    // Another user's card is not theirs to rewrite.
    const other = await t.as('u2');
    assert.equal((await other.call('POST', '/api/ai/rewrite', { cardId: id })).status, 400);
    assert.equal((await other.call('POST', `/api/cards/${id}/rewrite`, { cards: got })).status, 404);

    const taken = await t.me.call('POST', `/api/cards/${id}/rewrite`, { cards: got.map(({ front: f, back }) => ({ front: f, back })) });
    assert.equal(taken.status, 200);
    const now = await cardOf();
    assert.deepEqual([now.front, now.lapses, now.reps, now.state, now.lastReview], ['Which fluid does the liver make?', 0, 0, 0, null]);
    assert.deepEqual((await t.handle.db.select().from(cards)).map((c) => c.back).sort(), ['Bile', 'Glycogen', 'The skin']);
    const logs = await t.handle.db.select().from(reviewLogs);
    assert.deepEqual(logs.map((l) => l.cardId), [id], 'its history stays');
    // Undo of the old answer would bring the old schedule to the new words.
    assert.equal((await t.me.call('POST', '/api/study/undo', { reviewLogId: answer.reviewLogId })).status, 409);
    assert.equal((await cardOf()).lapses, 0);

    t.model.answer = [];
    const none = await t.me.call('POST', '/api/ai/rewrite', { cardId: id });
    assert.equal(none.status, 400);
    assert.match(await none.text(), /no better version/);
  } finally {
    t.close();
  }
});

test('a wrong key or model is not saved; a key that cannot be tested now is saved, with a warning', async () => {
  const t = await setup();
  try {
    const asked: string[] = [];
    let says: KeyTest = {};
    t.model.keyTest = (key, name) => {
      asked.push(`${key} ${name}`);
      return says;
    };
    const model = async () => ((await (await t.me.call('GET', '/api/ai/config')).json()) as { serverModel: string }).serverModel;
    says = { refused: 'The provider does not know the model "typo", so it was not saved.' };
    const bad = await t.me.call('PUT', '/api/admin/ai-key', { provider: 'openrouter', model: 'typo' });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /does not know the model/);
    assert.equal(await model(), 'm');
    assert.deepEqual(asked, ['sk-12345678 typo'], 'the saved key is tested with the new model');

    // The own key: neither the key nor the choice to use it is saved.
    assert.equal((await t.me.call('PUT', '/api/ai/config', { aiAccessMode: 'byok', provider: 'openai', model: 'x', apiKey: 'sk-wrong-key' })).status, 400);
    const cfg = (await (await t.me.call('GET', '/api/ai/config')).json()) as { aiAccessMode: string; byokConfigured: boolean };
    assert.deepEqual([cfg.aiAccessMode, cfg.byokConfigured], ['shared', false]);

    says = { warning: 'Saved, but the test failed.' };
    const later = await t.me.call('PUT', '/api/admin/ai-key', { provider: 'openrouter', model: 'm2', apiKey: 'sk-new-key-1' });
    assert.deepEqual(await later.json(), { ok: true, warning: 'Saved, but the test failed.' });
    assert.equal(await model(), 'm2');

    // Only the source changes: there is nothing to test.
    asked.length = 0;
    assert.equal((await t.me.call('PUT', '/api/ai/config', { aiAccessMode: 'off' })).status, 200);
    assert.deepEqual(asked, []);
  } finally {
    t.close();
  }
});
