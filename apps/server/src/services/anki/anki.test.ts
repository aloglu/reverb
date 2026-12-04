import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { fsrs, get_fuzz_range, Rating } from 'ts-fsrs';
import { DEFAULT_USER_PREFERENCES } from '@reverb/shared';
import { loadConfig } from '../../env.js';
import { openDatabase } from '../../db/client.js';
import { createApp } from '../../index.js';
import { cards, media, reviewLogs, stacks, studyPresets, users } from '../../db/schema.js';
import { createSession, SESSION_COOKIE_NAME } from '../../auth/session.js';
import { toFsrsCard } from '../fsrs.js';
import { htmlToText } from './html.js';
import { openAnkiPackage } from './reader.js';
import { renderAnkiCard } from './convert.js';
import { renderTemplate } from './template.js';
import type { AnkiImportResult } from './importer.js';

// Packages and expected values come from Anki itself: scripts/anki-fixtures/make.sh.
const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');
// Tests run from dist/; the fixtures stay in src/.
const FX = fs.existsSync(FIXTURES) ? FIXTURES : FIXTURES.replace(`${path.sep}dist${path.sep}`, `${path.sep}src${path.sep}`);
const fixture = (name: string) => path.join(FX, name);
const expected = (name: string) => JSON.parse(fs.readFileSync(fixture(name), 'utf8'));

async function setup(env: Record<string, string> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-anki-'));
  const config = loadConfig({ REVERB_SECRET: '0123456789abcdef0123456789abcdef', APP_URL: 'http://localhost:3000', DATA_DIR: dataDir, ...env });
  const handle = openDatabase(config.dbPath);
  await handle.db.insert(users).values({
    id: 'u1', displayName: 'U', role: 'admin', preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES), aiAccessMode: 'off', createdAt: 1,
  });
  const s = await createSession(handle.db, config, 'u1');
  const cookie = `${SESSION_COOKIE_NAME}=${s.rawToken}`;
  const app = createApp(config, handle);
  const upload = async (body: BodyInit | null, headers: Record<string, string> = { cookie }) => {
    const res = await app.request('/api/import/anki', { method: 'POST', headers: { 'content-type': 'application/octet-stream', ...headers }, body });
    return { status: res.status, body: (await res.json()) as AnkiImportResult & { error?: string } };
  };
  const importFile = async (name: string) => {
    const r = await upload(fs.readFileSync(fixture(name)));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const get = (url: string) => app.request(url, { headers: { cookie } });
  const close = () => {
    handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { handle, config, app, cookie, upload, importFile, get, close };
}

/** Text of each card: stack, type, front, back, hint. */
async function cardSummary(handle: ReturnType<typeof openDatabase>) {
  const rows = await handle.db
    .select({ stack: stacks.name, type: cards.cardType, front: cards.front, back: cards.back, hint: cards.hint })
    .from(cards)
    .innerJoin(stacks, eq(cards.stackId, stacks.id));
  return rows.map((r) => [r.stack, r.type, r.front, r.back, r.hint].join(' | ')).sort();
}

test('the card text matches what Anki shows, for each note type', async () => {
  const t = await setup();
  try {
    const result = await t.importFile('fsrs-modern.apkg');
    assert.deepEqual(await cardSummary(t.handle), [
      'Default | basic | Default deck card | x | ',
      'Geology | basic | Basalt | Volcanic | ',
      'Geology | basic | Capital of Peru | Lima | ',
      'Geology | basic | • quartz\n• mica | 5 < 7 & 8 > 6\nsecond line | ',
      'Geology | cloze | Ottawa is the capital of {{Canada}}. | Since 1857 | ',
      'Geology | cloze | Water is {{H}}2{{O}} |  | ',
      'Geology | cloze | {{Ottawa}} is the capital of Canada. | Since 1857 | city',
      'Languages › Spanish | basic | Hola amigo | Hello\nfriend | ',
      'Languages › Spanish | basic | beber\n(no example) | to drink | ',
      'Languages › Spanish | basic | casa | house | ',
      'Languages › Spanish | basic | comer\nYo como pan | to eat | ',
      'Languages › Spanish | basic | dog | perro | ',
      'Languages › Spanish | basic | gato | cat | ',
      'Languages › Spanish | basic | house | casa | ',
      'Languages › Spanish | basic | perro | dog | ',
      'Languages › Spanish › Verbs | basic | hablar | to speak | ',
    ]);
    // The report names what plain text cards cannot keep.
    assert.deepEqual(result.notes, {
      imageOcclusion: 1, noFront: 0, unknownNoteType: 0, sounds: 2, extraImages: 1, formatting: 4, buried: 1,
      flagged: 1, shortened: 0, typeInAnswer: 1, invalidFsrsParams: 0,
    });
    assert.equal(result.cards, 16);
    assert.deepEqual(result.images, { imported: 2, missing: 0, unsupported: 0 });

    // Tags are kept (Anki adds "leech" itself); suspended stays suspended; buried does not.
    const basalt = (await t.handle.db.select().from(cards).where(eq(cards.front, 'Basalt')))[0];
    assert.equal(basalt.tags, 'leech leech-candidate rocks');
    assert.equal(basalt.lapses, 8);
    const gato = (await t.handle.db.select().from(cards).where(eq(cards.front, 'gato')))[0];
    assert.equal(gato.suspended, true);
    const buried = (await t.handle.db.select().from(cards).where(eq(cards.front, 'Default deck card')))[0];
    assert.equal(buried.suspended, false);

    // Images are saved once and served.
    const img = await t.get(`/api/media/${basalt.frontImageId}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.ok(basalt.backImageId && basalt.backImageId !== basalt.frontImageId);
  } finally {
    t.close();
  }
});

test('every package format gives the same cards: new and old .apkg, .colpkg', async () => {
  const summaries: string[][] = [];
  for (const name of ['fsrs-modern.apkg', 'fsrs-legacy.apkg', 'fsrs-modern.colpkg']) {
    const t = await setup();
    try {
      await t.importFile(name);
      summaries.push(await cardSummary(t.handle));
    } finally {
      t.close();
    }
  }
  assert.deepEqual(summaries[1], summaries[0]);
  assert.deepEqual(summaries[2], summaries[0]);

  // A package without scheduling: the same cards, all new, no history.
  const t = await setup();
  try {
    const r = await t.importFile('no-scheduling.apkg');
    assert.deepEqual(await cardSummary(t.handle), summaries[0]);
    assert.equal(r.reviews, 0);
    const states = await t.handle.db.select({ state: cards.state }).from(cards);
    assert.ok(states.every((c) => c.state === 0));
  } finally {
    t.close();
  }
});

/** Compare each card's memory state after each rating with Anki's, at the time Anki measured it. */
async function compareWithAnki(pkg: string, exp: any, now: number, statesKey: string) {
  const t = await setup();
  try {
    // Import "at" Anki's measuring time, so day counts are the same.
    const { importAnkiPackage } = await import('./importer.js');
    await importAnkiPackage(t.handle.db, t.handle.transaction, t.config, 'u1', fixture(pkg), now);
    const rows = await t.handle.db.select().from(cards);
    const presetRows = await t.handle.db.select().from(studyPresets);
    const stackRows = await t.handle.db.select().from(stacks);
    let compared = 0;
    let intervals = 0;
    for (const e of exp.cards) {
      const states = e[statesKey];
      if (!states) continue;
      const row = rows.find((r) => r.sourceKey === `anki:${e.guid}:${e.ord}`);
      if (!row) continue;
      const stack = stackRows.find((s) => s.id === row.stackId)!;
      const preset = presetRows.find((p) => p.id === stack.presetId) ?? presetRows.find((p) => p.isDefault)!;
      const w = preset.fsrsWeights ? (JSON.parse(preset.fsrsWeights) as number[]) : undefined;
      const engine = fsrs({ w, request_retention: preset.desiredRetention, enable_fuzz: false });
      const out = engine.repeat(toFsrsCard(row), new Date(now));
      let prevAnkiDays = 0;
      for (const [key, grade] of [['again', Rating.Again], ['hard', Rating.Hard], ['good', Rating.Good], ['easy', Rating.Easy]] as const) {
        const st = states[key].normal;
        const ms = (st.review ?? st.learning ?? st.relearning?.learning).memory_state;
        const mine = out[grade].card;
        const label = `${e.fields.Front ?? e.notetype} ${key}`;
        assert.ok(Math.abs(mine.stability - ms.stability) <= 0.001 + ms.stability * 1e-4, `${label}: stability ${mine.stability} vs Anki ${ms.stability}`);
        assert.ok(Math.abs(mine.difficulty - ms.difficulty) <= 0.002, `${label}: difficulty ${mine.difficulty} vs Anki ${ms.difficulty}`);
        // Anki's interval has random fuzz, and Anki keeps Hard < Good < Easy:
        // it must be in the fuzz range around reverb's interval (raised above the previous rating's).
        const ankiDays = st.review?.scheduled_days;
        if (ankiDays !== undefined && mine.scheduled_days > 0) {
          const base = Math.max(mine.scheduled_days, prevAnkiDays + 1);
          const { min_ivl, max_ivl } = get_fuzz_range(base, mine.elapsed_days ?? 0, preset.maximumIntervalDays);
          assert.ok(ankiDays >= min_ivl - 1 && ankiDays <= max_ivl + 1, `${label}: Anki ${ankiDays} days, reverb ${mine.scheduled_days} (${min_ivl}-${max_ivl})`);
          intervals++;
        }
        if (ankiDays !== undefined) prevAnkiDays = ankiDays;
      }
      // Review cards are due on the same day as in Anki.
      if (e.type === 2) assert.equal(row.due, (exp.crt + e.due * 86400) * 1000, `${e.fields.Front} due`);
      compared++;
    }
    assert.ok(intervals >= compared, `intervals compared: ${intervals}`);
    return compared;
  } finally {
    t.close();
  }
}

test('FSRS collection: every card has the same memory state as in Anki, and intervals in the range Anki allows', async () => {
  const exp = expected('fsrs.expected.json');
  const n = await compareWithAnki('fsrs-modern.apkg', exp, exp.now, 'next_states');
  // 17 cards: Anki gives no next states for the suspended and the buried card; Image Occlusion is not imported.
  assert.equal(n, 14);
});

test('SM-2 collection: memory states match Anki after "turn FSRS on" (history replay, SM-2 conversion)', async () => {
  const exp = expected('sm2.expected.json');
  const n = await compareWithAnki('sm2-legacy.apkg', exp, exp.fsrs_on_now, 'fsrs_on_next_states');
  assert.equal(n, 10);
});

test('review history is imported; a second import adds nothing new', async () => {
  const t = await setup();
  try {
    const first = await t.importFile('sm2-legacy.apkg');
    const exp = expected('sm2.expected.json');
    const graded = exp.revlog_rows.filter((r: number[]) => r[2] > 0 && r[7] <= 3).length;
    assert.equal(first.reviews, graded);
    assert.equal((await t.handle.db.select().from(reviewLogs)).length, graded);
    assert.deepEqual(
      first.presets.map((p) => [p.name, p.created, p.customFsrs]).sort(),
      [['Default', false, false], ['Languages', true, true]],
    );

    const second = await t.importFile('sm2-legacy.apkg');
    assert.deepEqual([second.cards, second.reviews, second.duplicates], [0, 0, first.cards]);
    // Nothing new: no stack and no preset is made.
    assert.deepEqual([second.stacks.length, second.presets.length], [0, 0]);
    assert.equal((await t.handle.db.select().from(cards)).length, first.cards);
    assert.equal((await t.handle.db.select().from(studyPresets)).length, 2);
  } finally {
    t.close();
  }
});

test('stacks get the Anki preset and per-deck limits; reviews use the preset FSRS parameters', async () => {
  const t = await setup();
  try {
    await t.importFile('fsrs-modern.apkg');
    const list = (await (await t.get('/api/stacks')).json()) as {
      stacks: { id: string; name: string; study: { presetId: string; reviewLimit: number | null; effective: { newPerDay: number; reviewsPerDay: number } } }[];
    };
    const spanish = list.stacks.find((s) => s.name === 'Languages › Spanish')!;
    assert.equal(spanish.study.reviewLimit, 100);
    assert.deepEqual(spanish.study.effective, { newPerDay: 15, reviewsPerDay: 100 });
    const presets = (await (await t.get('/api/presets')).json()) as { presets: { id: string; name: string; customFsrs: boolean; desiredRetention: number; maximumIntervalDays: number }[] };
    const lang = presets.presets.find((p) => p.name === 'Languages')!;
    assert.deepEqual([spanish.study.presetId, lang.customFsrs, lang.desiredRetention, lang.maximumIntervalDays], [lang.id, true, 0.85, 3650]);

    // Answer a new Spanish card: the new stability is the preset's own w[2] (Good), not the default.
    const hola = (await t.handle.db.select().from(cards).where(eq(cards.front, 'Hola amigo')))[0];
    const res = await t.app.request('/api/study/review', {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ cardId: hola.id, rating: 3, mode: 'fsrs' }),
    });
    assert.equal(res.status, 200);
    const after = (await t.handle.db.select().from(cards).where(eq(cards.id, hola.id)))[0];
    assert.equal(after.stability, 2.9);

    // "Use default FSRS parameters" clears them.
    await t.app.request(`/api/presets/${lang.id}`, {
      method: 'PATCH',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ fsrsWeights: null }),
    });
    const again = (await (await t.get('/api/presets')).json()) as { presets: { name: string; customFsrs: boolean }[] };
    assert.equal(again.presets.find((p) => p.name === 'Languages')!.customFsrs, false);
  } finally {
    t.close();
  }
});

test('the upload is refused cleanly: not signed in, not a package, damaged, empty, too large', async () => {
  const t = await setup({ IMPORT_MAX_MB: '1' });
  try {
    assert.equal((await t.upload(Buffer.from('x'), {})).status, 401);
    const notZip = await t.upload(Buffer.from('hello, this is not a zip file'));
    assert.deepEqual([notZip.status, notZip.body.error], [400, 'This file is not an Anki package (.apkg or .colpkg).']);
    const bytes = fs.readFileSync(fixture('fsrs-legacy.apkg'));
    const damaged = await t.upload(bytes.subarray(0, Math.floor(bytes.length / 2)));
    assert.equal(damaged.status, 400);
    assert.equal((await t.upload(Buffer.alloc(0))).status, 400);
    const big = await t.upload(Buffer.alloc(1024 * 1024 + 10));
    assert.equal(big.status, 413);
    assert.equal((await t.handle.db.select().from(cards)).length, 0);
    // No temporary files stay behind.
    assert.deepEqual(fs.readdirSync(path.join(t.config.dataDir, 'import-tmp')), []);
  } finally {
    t.close();
  }
});

test('the template renderer gives the same text as Anki for every card', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-anki-'));
  const pkg = await openAnkiPackage(fixture('fsrs-modern.apkg'), dir);
  try {
    const exp = expected('fsrs.expected.json');
    // Anki's own question HTML shows placeholders for the type box and sounds.
    const ankiText = (html: string) =>
      htmlToText(html.replace(/\[\[type:[^\]]*\]\]/g, '').replace(/<span class="cloze"[^>]*>\[[^\]]*\]<\/span>/g, '[...]')).text;
    let compared = 0;
    for (const e of exp.cards) {
      const note = pkg.collection.notes.get(e.nid)!;
      const nt = pkg.collection.notetypes.get(note.mid)!;
      if (nt.imageOcclusion) continue;
      const tmpl = nt.cloze ? nt.templates[0] : nt.templates[e.ord];
      const fields = Object.fromEntries(nt.fields.map((f, i) => [f, note.fields[i] ?? '']));
      const ctx = { fields, clozeOrd: nt.cloze ? e.ord + 1 : undefined, tags: note.tags, notetypeName: nt.name };
      const q = renderTemplate(tmpl.qfmt, { ...ctx, side: 'question' })
        .replace(/[\s\S]*?/g, '[...]');
      const mine = htmlToText(q).text;
      const anki = ankiText(e.question).replace(/\[city\]/, '[...]');
      assert.equal(mine, anki, `${nt.name} card ${e.ord}`);
      assert.ok(renderAnkiCard(nt, note, e.ord, 'X'), `${nt.name} renders`);
      compared++;
    }
    assert.equal(compared, 16);
  } finally {
    pkg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTML to text: lines, lists, entities, scripts, images, sounds', () => {
  const r = htmlToText('<style>x{}</style><b>A</b>&nbsp;&amp;&#233;<br>B<ul><li>c</li><li>d</li></ul><img src="p.png">[sound:a.mp3]<script>bad()</script>');
  assert.deepEqual(r, { text: 'A &é\nB\n• c\n• d', images: ['p.png'], sounds: 1, formatted: true });
});

test('days between reviews count as Anki counts them: whole days before the next 4 AM rollover', async () => {
  const { memoryFromHistory, engineFor } = await import('./memory.js');
  const DAY = 86_400;
  const nextDayAt = 20_000 * DAY;
  const entry = (secondsBefore: number, type: number) => ({
    id: (nextDayAt - secondsBefore) * 1000, cid: 1, ease: 3, ivl: 1, lastIvl: 0, factor: 2500, time: 1000, type,
  });
  // 1.7 days and 0.3 days before the rollover: 1 day apart for Anki (floor), not 2 (round).
  const got = memoryFromHistory(null, [entry(1.7 * DAY, 0), entry(0.3 * DAY, 1)], nextDayAt)!;
  const engine = engineFor(null);
  const first = engine.next_state(null, 0, 3);
  const want = engine.next_state(first, 1, 3);
  assert.ok(Math.abs(got.stability - want.stability) < 1e-9, `${got.stability} vs ${want.stability}`);
});

test('the last review time comes from the card when Anki stored one', async () => {
  const { scheduleFor } = await import('./convert.js');
  const now = Date.UTC(2026, 11, 1);
  const lrt = Math.floor(now / 1000) - 3 * 86_400;
  const col = { crt: Math.floor(now / 1000) - 100 * 86_400, revlog: new Map() } as unknown as Parameters<typeof scheduleFor>[0];
  const card = {
    id: 1, nid: 1, did: 1, odid: 0, ord: 0, type: 2, queue: 2, due: 104, odue: 0, ivl: 7, factor: 2500, reps: 3, lapses: 0,
    left: 0, flags: 0, data: { s: 7, d: 5, lrt },
  };
  const { fsrs: f } = scheduleFor(col, card, null, now);
  assert.deepEqual([f.lastReview, f.elapsedDays, f.stability], [lrt * 1000, 3, 7]);
});

test('a package whose media list expands to 300 MB is refused, without using that memory', async () => {
  const t = await setup();
  try {
    const before = process.memoryUsage().rss;
    const r = await t.upload(fs.readFileSync(fixture('media-bomb.apkg')));
    const grew = process.memoryUsage().rss - before;
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.ok(grew < 150 * 1024 * 1024, `memory grew by ${Math.round(grew / 1e6)} MB`);
    assert.equal((await t.handle.db.select().from(cards)).length, 0);
  } finally {
    t.close();
  }
});

test('an image that is too large is skipped, not the whole import (both formats)', async () => {
  for (const name of ['fsrs-modern.apkg', 'fsrs-legacy.apkg']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-anki-'));
    const pkg = await openAnkiPackage(fixture(name), dir);
    try {
      assert.equal(await pkg.readMedia('pic one.png', 10), 'too-large', name);
      assert.ok(Buffer.isBuffer(await pkg.readMedia('pic one.png', 5 * 1024 * 1024)), name);
      assert.equal(await pkg.readMedia('no such file.png', 1024), null, name);
    } finally {
      pkg.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a second upload while one is running is refused at once, before it is written to disk', async () => {
  const t = await setup();
  try {
    // Upload 1 sends part of the file, then waits.
    const bytes = fs.readFileSync(fixture('fsrs-modern.apkg'));
    let finish!: () => void;
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(bytes.subarray(0, 1000));
        await new Promise<void>((resolve) => (finish = resolve));
        controller.enqueue(bytes.subarray(1000));
        controller.close();
      },
    });
    const first = t.app.request('/api/import/anki', {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/octet-stream' },
      body: slow,
      duplex: 'half',
    } as RequestInit);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const files = () => fs.readdirSync(path.join(t.config.dataDir, 'import-tmp'));
    const filesDuring = files().length;
    const second = await t.upload(bytes);
    assert.equal(second.status, 409);
    assert.equal(files().length, filesDuring, 'the refused upload wrote no file');
    finish();
    assert.equal((await first).status, 200);
    // When the first one ends, the slot is free again.
    assert.equal((await t.upload(bytes)).status, 200);
  } finally {
    t.close();
  }
});

test('a large import saves in small transactions, lets other requests run, and leaves nothing if it fails', async () => {
  const { setImportTestHooks } = await import('./importer.js');
  const t = await setup();
  try {
    // Fail after the second batch: everything saved so far must go.
    let batches = 0;
    setImportTestHooks({
      batchSize: 5,
      afterBatch: async () => {
        batches++;
        if (batches === 2) throw new Error('disk full (test)');
      },
    });
    const failed = await t.upload(fs.readFileSync(fixture('fsrs-modern.apkg')));
    assert.equal(failed.status, 500);
    assert.equal((await t.handle.db.select().from(cards)).length, 0);
    assert.equal((await t.handle.db.select().from(reviewLogs)).length, 0);
    assert.equal((await t.handle.db.select().from(stacks)).length, 0);
    assert.deepEqual((await t.handle.db.select().from(studyPresets)).map((p) => p.name), ['Default']);
    assert.equal((await t.handle.db.select().from(media)).length, 0);
    const mediaDir = path.join(t.config.dataDir, 'media');
    assert.deepEqual(fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : [], []);

    // Other requests run between batches.
    const between: number[] = [];
    batches = 0;
    setImportTestHooks({
      batchSize: 5,
      afterBatch: async () => {
        batches++;
        between.push((await t.get('/api/stacks')).status);
      },
    });
    const ok = await t.upload(fs.readFileSync(fixture('fsrs-modern.apkg')));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.cards, 16);
    assert.equal(batches, 4);
    assert.deepEqual(between, [200, 200, 200, 200]);
  } finally {
    setImportTestHooks();
    t.close();
  }
});
