import { expect, test, type Page } from '@playwright/test';
import { aiOff, aiOn, boardOf, modelGot, modelWrites, type FakeAnswer } from './ai';
import { makeStack, serverCards } from './helpers';
import { cuts, instantEntries, instantExits, jumps, startRecording, stopRecording, type Frame } from './motion';

// AI Assist, with the real server. Only the AI provider is replaced (fake-ai.mjs).

async function record(page: Page, selectors: string[], act: () => Promise<unknown>, ms = 900): Promise<Frame[]> {
  await startRecording(page, selectors);
  await act();
  await page.waitForTimeout(ms);
  return stopRecording(page);
}
const stackKey = (page: Page) => page.getByRole('combobox', { name: 'Stack' });
const keyText = (page: Page) => page.locator('select.dd-stack > .dd-key');
const mainKey = (page: Page) => page.locator('.ac-main');
/** Choose a stack and select Add in one moment, however slow the machine is: the server did not hear about the stack yet. */
const chooseAndAdd = (page: Page, stackId: string) =>
  stackKey(page).evaluate((el, id) => {
    (el as HTMLSelectElement).value = id;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('.ac-main')!.click();
  }, stackId);
const notes = (page: Page) => page.getByLabel('Notes or topic');
const rows = (page: Page) => page.locator('.ac-d');
const fronts = (page: Page) => page.locator('.ac-d .ac-f').allTextContents();
const aiKey = (page: Page) => page.getByRole('radio', { name: 'AI Assist' });
const basic = (front: string, back = `${front} answer`, replaces?: number | null) => ({ cardType: 'basic', front, back, ...(replaces === undefined ? {} : { replaces }) });

const CELLS = [
  { cardType: 'basic', front: 'What does the mitochondrion make?', back: 'ATP', hint: 'Energy' },
  { cardType: 'cloze', front: 'The {{nucleus}} holds the DNA.', back: '', hint: '' },
  { cardType: 'basic', front: 'What do ribosomes build?', back: 'Proteins', hint: '' },
  { cardType: 'basic', front: 'What surrounds the cell?', back: 'The membrane', hint: '' },
];

/** Open AI Assist, write the notes, and draft `answer`. */
async function draft(page: Page, answer: FakeAnswer, words = 'Cell organelles and what they do', stackId?: string) {
  await modelWrites(page, answer);
  await page.goto('/create');
  if (stackId) await stackKey(page).selectOption(stackId);
  await aiKey(page).click();
  await notes(page).fill(words);
  await mainKey(page).click();
}
/** The run is over and its drafts are at rest. */
async function ready(page: Page, n: number) {
  await expect(rows(page)).toHaveCount(n);
  await expect(mainKey(page)).toHaveText(/^Add /);
  await page.waitForTimeout(700);
}

test.beforeEach(async ({ page }) => {
  await aiOn(page);
  await makeStack(page, [{ front: 'x' }]);
});
test.afterEach(({ page }) => aiOff(page));

test('drafts come in; leave one out, change one, and the rest go into the new stack that the notes name', async ({ page }, info) => {
  const name = `Cells ${Date.now().toString(36)}`;
  await modelWrites(page, { cards: CELLS, suggestedStackName: name });
  await page.goto('/create');
  await aiKey(page).click();
  await notes(page).fill(`Cell organelles, in a new stack called ${name}`);

  // On wide screens the main key follows the growing list by a few pixels, until it reaches the bottom of the window.
  const phone = info.project.name === 'phone';
  const f = await record(page, ['.ac-d', ...(phone ? ['.ac-main'] : [])], () => mainKey(page).click(), 2200);
  await expect(rows(page)).toHaveCount(4);
  if (phone) expect(cuts(f, '.ac-main'), 'the main key never moves in one frame').toEqual([]);
  expect(instantEntries(f, '.ac-d'), 'the drafts are dealt in').toEqual([]);
  await expect(mainKey(page)).toHaveText('Add 4 Cards');
  // The stack does not exist yet: the key shows it as new.
  await expect(keyText(page)).toContainText(name);
  await expect(keyText(page)).toContainText('New');
  // A draft with a hint shows its hint line.
  await expect(rows(page).first().locator('.ac-m')).toContainText('Energy');

  // Leave one out: it stays in the list, the main key counts 3.
  await rows(page).nth(2).getByRole('button', { name: 'Leave this draft out' }).click();
  await expect(rows(page).nth(2)).toHaveClass(/off/);
  await expect(mainKey(page)).toHaveText('Add 3 Cards');

  // Change a draft where it is: its keys open under it.
  const first = rows(page).first();
  await first.locator('.ac-f').click();
  await expect(first).toHaveClass(/focus/);
  await expect(first.getByRole('button', { name: 'Hide word' })).toBeVisible();
  await page.keyboard.press('End');
  await page.keyboard.type(' (ATP)');

  await startRecording(page, ['.stack-toast']);
  await mainKey(page).click();
  // The toast shows success and carries over as the app returns to Today.
  await expect(page.locator('.stack-toast')).toContainText('Stacked 3 cards');
  expect(instantEntries(await stopRecording(page), '.stack-toast'), 'the toast comes in with motion').toEqual([]);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('button', { name: `Study ${name}, 3 due` })).toBeVisible();
  const list = (await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string; name: string }[] };
  const cards = await serverCards(page, list.stacks.find((s) => s.name === name)!.id);
  expect(cards.map((c) => c.front).sort()).toEqual(
    ['The {{nucleus}} holds the DNA.', 'What does the mitochondrion make? (ATP)', 'What surrounds the cell?'].sort(),
  );
  // Nothing wanted is left: the board is empty for the next time.
  expect(await boardOf(page)).toMatchObject({ drafts: [], notes: '' });
});

test('leaving the page does not stop the draft: a message says when it is ready, and everything is still there', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS, gapMs: 700 });
  await expect(rows(page)).toHaveCount(1);
  await expect(mainKey(page)).toBeDisabled();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page).toHaveURL(/\/$/);
  const toast = page.locator('.toast-pill');
  await expect(toast).toContainText('4 drafts are ready', { timeout: 10_000 });
  await toast.getByRole('button', { name: 'Review' }).click();
  await expect(notes(page)).toHaveValue('Cell organelles and what they do');
  await expect(rows(page)).toHaveCount(4);

  // An edit, then the page is closed and opened again.
  await rows(page).nth(3).locator('.ac-b').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' wall');
  await expect.poll(async () => (await boardOf(page)).drafts[3].back).toBe('The membrane wall');
  await page.reload();
  // Manual opens first, and the key beside it says that drafts wait.
  await expect(page.getByRole('radio', { name: 'AI Assist (4)' })).toBeVisible();
  await aiKey(page).click();
  await expect(rows(page).nth(3)).toContainText('The membrane wall');
});

test('notes stay when the page is left before drafting', { tag: '@once' }, async ({ page }) => {
  await page.goto('/create');
  await aiKey(page).click();
  await notes(page).fill('A long thought that must not get lost');
  await page.getByRole('radio', { name: 'Cloze' }).click();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect.poll(async () => (await boardOf(page)).notes).toBe('A long thought that must not get lost');
  await page.goto('/create');
  await aiKey(page).click();
  await expect(notes(page)).toHaveValue('A long thought that must not get lost');
  await expect(page.getByRole('radio', { name: 'Cloze' })).toBeChecked();
});

test('Draft More adds under the drafts and keeps the edits', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS.slice(0, 2) });
  await ready(page, 2);
  await rows(page).first().locator('.ac-f').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' MINE');
  await modelWrites(page, { cards: CELLS.slice(1) });
  const more = page.getByRole('button', { name: 'Draft More' });
  await more.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const f = await record(page, ['.ac-d'], () => more.click(), 1800);
  await ready(page, 4);
  expect(await fronts(page)).toEqual(['What does the mitochondrion make? MINE', 'The nucleus holds the DNA.', 'What do ribosomes build?', 'What surrounds the cell?']);
  expect(instantEntries(f, '.ac-d'), 'the new drafts are dealt in').toEqual([]);
  await expect(page.getByRole('status').filter({ hasText: 'Left out 1 card that you have already.' })).toBeVisible();
  // The model was told what is there, in the user's words.
  expect(await modelGot(page)).toContain('What does the mitochondrion make? MINE');
});

test('Stop keeps the cards that are ready', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS, gapMs: 900 });
  await expect(rows(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(mainKey(page)).toHaveText(/^Add \d Card/);
  await expect(page.getByRole('button', { name: 'Draft More' })).toBeVisible();
  const n = await rows(page).count();
  await page.waitForTimeout(1500);
  await expect(rows(page)).toHaveCount(n);
  expect(n).toBeLessThan(4);
});

test('a change in words: old words leave before new ones come, and Undo Change brings them back', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS });
  await ready(page, 4);
  await modelWrites(page, { cards: [basic('Energy maker?', 'ATP', 1), basic('A new one?', 'Yes', null)], gapMs: 300 });
  const ask = page.getByLabel('Ask for a change');
  await ask.fill('Shorter, and one more');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(mainKey(page)).toHaveText('Changing…');
  await expect(page.locator('.ac-dl')).toHaveAttribute('aria-busy', 'true');

  const row = '.ac-d:first-child';
  const txt = '.ac-d:first-child .ac-txt';
  await startRecording(page, [row, txt, '.ac-main']);
  await ready(page, 5);
  const f = await stopRecording(page);
  expect(instantExits(f, txt)).toEqual([]);
  expect(cuts(f, row, 6), 'the row takes its new height over frames').toEqual([]);
  expect(Math.min(...f.map((x) => x.s[txt]?.op ?? 1)), 'the old words fade out').toBeLessThan(0.1);
  expect((await fronts(page))[0]).toBe('Energy maker?');
  await expect(ask).toHaveValue('');
  expect(await modelGot(page)).toContain('<request>\nShorter, and one more\n</request>');

  const undo = page.getByRole('button', { name: 'Undo Change' });
  const last = '.ac-d:nth-child(5)';
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(300);
  // Not a mouse click: that would scroll the draft out of view first.
  const u = await record(page, [last], () => undo.evaluate((el: HTMLElement) => el.click()), 1200);
  await expect(rows(page)).toHaveCount(4);
  expect(instantExits(u, last), 'the added draft leaves with motion').toEqual([]);
  expect((await fronts(page))[0]).toBe('What does the mitochondrion make?');
  await expect(rows(page).first().locator('.ac-m')).toContainText('Energy');
  await expect(undo).toHaveCount(0);
});

test('a change can remove a draft: it is left out, not gone, and Undo Change puts it back', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS });
  await ready(page, 4);
  await modelWrites(page, { cards: [], remove: [2] });
  await page.getByLabel('Ask for a change').fill('Remove the one about DNA');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(mainKey(page)).toHaveText('Add 3 Cards');
  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page).nth(1)).toHaveClass(/off/);
  await expect(page.locator('.ac-note')).toHaveText('');
  await page.getByRole('button', { name: 'Undo Change' }).click();
  await expect(mainKey(page)).toHaveText('Add 4 Cards');
  await expect(rows(page).nth(1)).not.toHaveClass(/off/);
});

test('Redo writes one draft again; its row stays open and the others can still be changed', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS });
  await ready(page, 4);
  await modelWrites(page, { cards: [basic('Which organelle makes ATP?', 'The mitochondrion')], gapMs: 700 });
  const first = rows(page).first();
  await first.locator('.ac-f').click();
  await first.getByRole('button', { name: 'Redo' }).click();
  await expect(first).toHaveAttribute('aria-busy', 'true');
  await expect(first.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(first).toHaveClass(/focus/);
  await expect(first.locator('.ac-f')).toHaveText('Which organelle makes ATP?');
  await expect(first.getByRole('button', { name: 'Redo' })).toBeVisible();
  await expect(rows(page)).toHaveCount(4);
  // The new words can be changed as any others.
  await first.locator('.ac-f').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Say it.');
  await expect.poll(async () => (await boardOf(page)).drafts[0].front).toBe('Which organelle makes ATP? Say it.');
});

test('Start Over asks first, then clears the notes and drafts with motion', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS });
  await ready(page, 4);
  await page.getByRole('button', { name: 'Start Over' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Start Over' }).click();
  const clear = page.getByRole('button', { name: 'Clear', exact: true });
  await clear.click({ trial: true });
  await page.waitForTimeout(400);
  const y = await page.evaluate(() => window.scrollY);
  // Not a mouse click: Playwright can scroll the page before it.
  const f = await record(page, ['.ac-d', '.ac-main'], () => clear.evaluate((el: HTMLElement) => el.click()), 1200);
  expect(await page.evaluate(() => window.scrollY), 'the page only moves up, to its new end').toBeLessThanOrEqual(y);
  await expect(rows(page)).toHaveCount(0);
  await expect(notes(page)).toHaveValue('');
  await expect(mainKey(page)).toHaveText('Draft Cards');
  expect(instantExits(f, '.ac-d'), 'the drafts leave with motion').toEqual([]);
  expect(cuts(f, '.ac-main', 6), 'the main key never moves in one frame').toEqual([]);
  expect((await boardOf(page)).notes).toBe('');
});

test('a problem stays on the page in plain words; the notes stay too', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: [], status: 402, error: 'Insufficient credits' });
  const note = page.getByRole('status').filter({ hasText: 'no credit left' });
  await expect(note).toBeVisible();
  await expect(notes(page)).toHaveValue('Cell organelles and what they do');
  await expect(mainKey(page)).toHaveText('Draft Cards');

  // The model breaks off: what came stays.
  await modelWrites(page, { cards: CELLS, stopAfter: 2 });
  await mainKey(page).click();
  await ready(page, 2);
  await expect(page.getByRole('status').filter({ hasText: 'broke off after 2 cards' })).toBeVisible();
});

test('notes that are too long say so and cannot be sent', { tag: '@once' }, async ({ page }) => {
  await page.goto('/create');
  await aiKey(page).click();
  await notes(page).fill('word '.repeat(11_000));
  await expect(page.getByRole('status').filter({ hasText: '54,999 characters. Up to 50,000 fit' })).toBeVisible();
  await expect(mainKey(page)).toBeDisabled();
  await notes(page).fill('short');
  await expect(mainKey(page)).toBeEnabled();
});

test('drafts keep their own stack; Manual keeps the other one', { tag: '@once' }, async ({ page }) => {
  const a = await makeStack(page, [{ front: 'x' }]);
  const b = await makeStack(page, [{ front: 'x' }]);
  await draft(page, { cards: CELLS }, 'Cells', a.id);
  await ready(page, 4);
  await page.goto(`/create?stack=${b.slug}`);
  await expect(stackKey(page)).toHaveValue(b.id);
  await aiKey(page).click();
  await expect(stackKey(page)).toHaveValue(a.id);
  await page.getByRole('radio', { name: 'Manual' }).click();
  await expect(stackKey(page)).toHaveValue(b.id);
});

test('AI Instructions of a stack are saved in Edit Stack and reach the model', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('button', { name: 'Edit Stack' }).click();
  await page.getByLabel('AI Instructions').fill('Answers in Spanish');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await draft(page, { cards: CELLS }, 'Cells', stack.id);
  await ready(page, 4);
  expect(await modelGot(page)).toContain('<stack_instructions>\nAnswers in Spanish\n</stack_instructions>');
});

test('a tap on the last draft, under the main key, opens it without a jump; the page follows it', async ({ page, hasTouch }) => {
  await draft(page, { cards: Array.from({ length: 12 }, (_, i) => basic(`Question number ${i + 1}?`)) }, 'Many');
  await ready(page, 12);
  // Scroll so the last draft sits just above the main key, then open it.
  const last = rows(page).last();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(300);
  const box = (await last.locator('.ac-f').boundingBox())!;
  const tap = async () => {
    if (hasTouch) await page.touchscreen.tap(box.x + 20, box.y + box.height / 2);
    else await page.mouse.click(box.x + 20, box.y + box.height / 2);
  };
  const row = '.ac-d:last-child';
  const f = await record(page, [row, '.ac-main'], tap, 1200);
  await expect(last).toHaveClass(/focus/);
  expect(jumps(f, row, 40), 'the draft never jumps').toEqual([]);
  expect(jumps(f, '.ac-main', 2), 'the main key stays where it is').toEqual([]);
  // The open draft ends above the main key.
  const rb = (await last.boundingBox())!;
  const kb = (await page.locator('.ac-dock').boundingBox())!;
  expect(rb.y + rb.height).toBeLessThanOrEqual(kb.y + 8);
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAADwAAAAoCAIAAAAt2Q6oAAAAQklEQVR4nO3OAQkAIBAAMYMZzGAGNIb3MFiArXv2OOv7QDpMWlo6QFpaOkBaWjpAWlo6QFpaOkBaWjpAWlo6YGT6AQqML8RlwPrUAAAAAElFTkSuQmCC';

test('a picture on a draft moves to the back: it leaves the front first, then comes in on the back, and it is kept', { tag: '@once' }, async ({ page }) => {
  await draft(page, { cards: CELLS });
  await ready(page, 4);
  const row = rows(page).first();
  await row.locator('.ac-f').click();
  const chooser = page.waitForEvent('filechooser');
  await row.getByRole('button', { name: 'Image', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add to Front…' }).click();
  await (await chooser).setFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') });
  const frontPic = '.ac-d:first-child .ac-pw[data-side="0"] img';
  const backPic = '.ac-d:first-child .ac-pw[data-side="1"] img';
  await expect(page.locator(frontPic)).toBeVisible();
  // It is saved on the front before it moves.
  await page.waitForTimeout(900);
  await page.locator(frontPic).click();
  const frontSlot = '.ac-d:first-child .ac-pw[data-side="0"] > .reveal-box';
  const backSlot = '.ac-d:first-child .ac-pw[data-side="1"] > .reveal-box';
  // Not click(): before it, Playwright can scroll the page in one frame.
  await expect(page.getByRole('menuitem', { name: 'Move to Back' })).toBeInViewport();
  const f = await record(page, [frontSlot, backSlot, backPic], () => page.getByRole('menuitem', { name: 'Move to Back' }).dispatchEvent('click'), 1400);
  await expect(page.locator(backPic)).toBeVisible();
  // The front's slot folds shut (it keeps the picture inside while it folds).
  await expect(page.locator(frontSlot)).toHaveAttribute('data-open', 'false');
  await expect(page.locator(frontPic)).not.toBeVisible();
  // A slot shows its picture while it is open more than a sliver.
  const shows = (x: Frame, sel: string) => (x.s[sel]?.h ?? 0) > 4;
  expect(f.filter((x) => shows(x, frontSlot) && shows(x, backSlot)).map((x) => x.t), 'never both at once').toEqual([]);
  expect(instantEntries(f, backPic), 'the picture comes in on the back with motion').toEqual([]);

  // After a visit elsewhere, the picture is still on the back, and its file is there.
  await page.waitForTimeout(700);
  await page.reload();
  await aiKey(page).click();
  await expect(page.locator(backPic)).toBeVisible();
  expect(await page.locator(backPic).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
});

test('a kept draft with an empty front is not counted, not added, and stays in the list', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await draft(page, { cards: CELLS }, 'Cells', stack.id);
  await ready(page, 4);
  await rows(page).first().locator('.ac-f').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await expect(mainKey(page)).toHaveText('Add 3 Cards');
  await mainKey(page).click();
  await expect(page.getByText('1 draft has no front, so it was not added.')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).length).toBe(4);
  // The draft stays, with its back, to be finished.
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toBeVisible();
});

test('another stack leaves out the drafts that it has already; one can be put back; Add right after the choice waits for it', { tag: '@once' }, async ({ page }) => {
  const own = await makeStack(page, [{ front: 'x' }]);
  const has = await makeStack(page, [{ front: 'What do ribosomes build?', back: 'Proteins' }]);
  await draft(page, { cards: CELLS }, 'Cell organelles', own.id);
  await ready(page, 4);
  await expect(mainKey(page)).toHaveText('Add 4 Cards');
  await stackKey(page).selectOption(has.id);
  await expect(mainKey(page)).toHaveText('Add 3 Cards');
  await expect(page.locator('.ac-note')).toHaveText('Left out 1 draft that this stack has already.');
  await expect(rows(page).nth(2)).toHaveClass(/off/);
  await rows(page).nth(2).getByRole('button', { name: 'Put this draft back' }).click();
  await expect(mainKey(page)).toHaveText('Add 4 Cards');

  await stackKey(page).selectOption(own.id);
  await page.waitForTimeout(900);
  await expect(mainKey(page)).toHaveText('Add 4 Cards');
  // At once: the server did not hear about the stack yet.
  await chooseAndAdd(page, has.id);
  await expect(mainKey(page)).toHaveText('Add 3 Cards');
  await page.waitForTimeout(500);
  expect((await serverCards(page, has.id)).length, 'nothing is added before the user sees it').toBe(1);
  await mainKey(page).click();
  await expect(page.locator('.stack-toast')).toContainText('Stacked 3 cards');
  expect((await serverCards(page, has.id)).length).toBe(4);
});

test('the Add key never stays empty: its words change again in the moment that the old ones are gone', { tag: '@once' }, async ({ page }) => {
  const own = await makeStack(page, [{ front: 'x' }]);
  const has = await makeStack(page, [{ front: 'What do ribosomes build?', back: 'Proteins' }]);
  await draft(page, { cards: CELLS }, 'Cell organelles', own.id);
  await ready(page, 4);
  // The server's answer comes as "Add 4 Cards" has left for "Adding…", and the page hears
  // about both before it can draw: the end of an animation is told a little later than it is.
  await page.evaluate(() => {
    const finished = Object.getOwnPropertyDescriptor(Animation.prototype, 'finished')!.get!;
    Object.defineProperty(Animation.prototype, 'finished', {
      get(this: Animation) {
        return (finished.call(this) as Promise<Animation>).then(async (a) => {
          for (let i = 0; i < 200; i++) await null;
          return a;
        });
      },
    });
    const send = window.fetch;
    window.fetch = async (...args) => {
      const res = await send(...args);
      if (args[1]?.method !== 'PATCH') return res;
      const data: unknown = await res.json();
      const leaving = document.querySelector('.ac-main .swap-layer')?.getAnimations()[0];
      if (leaving) await finished.call(leaving);
      return { ok: res.ok, status: res.status, headers: res.headers, json: async () => data, text: async () => JSON.stringify(data) } as Response;
    };
  });
  await chooseAndAdd(page, has.id);
  await expect(mainKey(page)).toHaveText('Add 3 Cards');
  await expect(mainKey(page).locator('.swap-layer')).not.toHaveAttribute('data-leaving');
  await expect(mainKey(page).locator('.swap-layer')).toHaveCSS('opacity', '1');
});

test('Settings tests an AI key before it saves it', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const box = page.locator('#settings-ai');
  const save = box.getByRole('button', { name: /^(Save|Testing…)$/ }).first();
  const model = box.getByPlaceholder('Model ID (optional)').first();
  await modelWrites(page, { cards: [], status: 400, error: 'typo is not a valid model ID' });
  await model.fill('typo');
  await save.click();
  await expect(page.locator('.toast-pill')).toContainText('does not know the model "typo", so it was not saved');
  const saved = async () => ((await (await page.request.get('/api/ai/config')).json()) as { byokModel: string }).byokModel;
  expect(await saved()).toBe('fake');
  await modelWrites(page, { cards: [] });
  await model.fill('better');
  await save.click();
  await expect(page.locator('.toast-pill')).toContainText('Model works and is saved');
  expect(await saved()).toBe('better');
});
