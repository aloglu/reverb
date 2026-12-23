import { expect, test, type Page } from '@playwright/test';
import { makeStack, serverCards } from './helpers';
import { cuts, instantEntries, instantExits, jumps, startRecording, stopRecording, type Frame } from './motion';

// Add Cards: the card you write on, the stack key, New Stack in place, and AI Assist drafts.
// Motion is checked frame by frame, as in motion.spec.ts.

async function record(page: Page, selectors: string[], act: () => Promise<unknown>, ms = 900): Promise<Frame[]> {
  await startRecording(page, selectors);
  await act();
  await page.waitForTimeout(ms);
  return stopRecording(page);
}
function movingFrames(f: Frame[], sel: string) {
  let n = 0;
  for (let i = 1; i < f.length; i++) {
    const a = f[i - 1].s[sel];
    const b = f[i].s[sel];
    if (a && b && (Math.abs(a.x - b.x) > 0.3 || Math.abs(a.y - b.y) > 0.3 || Math.abs(a.w - b.w) > 0.3 || Math.abs(a.h - b.h) > 0.3 || Math.abs(a.op - b.op) > 0.01)) n++;
  }
  return n;
}
const stackKey = (page: Page) => page.getByRole('combobox', { name: 'Stack' });
/** The card count the stack key shows (the digit that has rolled in), or the plain dropdown's text. */
const keyCount = (page: Page) =>
  page.locator('select.dd-stack, select.t-select').first().evaluate((el) => {
    const d = el.querySelectorAll('.dd-key .dd-val .roll-digit:not(.roll-digit-out)');
    return d.length ? d[d.length - 1].textContent : null;
  });
/** The words the stack key shows (not the words of its list). */
const keyText = (page: Page) => page.locator('select.dd-stack > .dd-key');
const front = (page: Page) => page.locator('#create-front');
const back = (page: Page) => page.locator('#create-back');
const addKey = (page: Page) => page.locator('.ac-main');

/** The element's box once it has stopped moving (the page and the key's words animate in first). */
async function restingBox(page: Page, sel: string) {
  let last = '';
  for (let i = 0; i < 40; i++) {
    const b = await page.locator(sel).first().boundingBox();
    const now = JSON.stringify(b);
    if (b && now === last) return b;
    last = now;
    await page.waitForTimeout(60);
  }
  throw new Error(`${sel} never stops moving`);
}

/** Selects the words `word` inside a field (as a user drags over them). */
async function selectWord(page: Page, field: string, word: string) {
  await page.evaluate(
    ([sel, w]) => {
      const el = document.querySelector(sel)!;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const at = (n.textContent ?? '').indexOf(w);
        if (at < 0) continue;
        const r = document.createRange();
        r.setStart(n, at);
        r.setEnd(n, at + w.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(r);
        return;
      }
      throw new Error(`no "${w}"`);
    },
    [field, word] as const,
  );
}

test('Manual: write on the card, hide a word, flip, add a hint; the card flies into the stack key and its count rolls', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'One' }, { front: 'Two' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await expect.poll(() => keyCount(page)).toBe('2');
  await expect(addKey(page)).toBeDisabled();

  await front(page).click();
  await page.keyboard.type('The heart pumps blood');
  await expect(addKey(page)).toBeEnabled();
  await selectWord(page, '#create-front', 'heart');
  await page.getByRole('button', { name: 'Hide word' }).click();
  await expect(front(page).locator('.blank')).toHaveText('heart');

  // Back: the card turns over; desktop takes the caret, phones wait for an explicit tap.
  await page.getByRole('radio', { name: 'Back' }).click();
  await expect(page.locator('.ac-card')).toHaveClass(/flipped/);
  if (info.project.name === 'phone') {
    await expect(back(page)).not.toBeFocused();
    await back(page).click();
  } else {
    await expect(back(page)).toBeFocused();
  }
  await page.keyboard.type('Circulation');
  // Hide word is for the front only.
  await expect(page.getByRole('button', { name: 'Hide word' })).toBeDisabled();

  await page.getByRole('button', { name: 'Hint' }).click();
  if (info.project.name === 'phone') {
    await expect(page.locator('#create-hint')).not.toBeFocused();
    await page.locator('#create-hint').click();
  } else {
    await expect(page.locator('#create-hint')).toBeFocused();
  }
  await page.keyboard.type('Organ');

  const flyer = 'body > .ac-face';
  const count = 'select.dd-stack .roll-number';
  // A plain mouse click: the test tool's own click first scrolls the key into view, which a person never sees.
  const kb = (await addKey(page).boundingBox())!;
  const f = await record(page, [flyer, count, '.ac-stage'], () => page.mouse.click(kb.x + kb.width / 2, kb.y + kb.height / 2), 1300);

  // The copy of the card flew (moved over many frames, no jumps) and is gone.
  expect(movingFrames(f, flyer), 'the card flies').toBeGreaterThan(6);
  expect(jumps(f, flyer, 80), 'the flight is smooth').toEqual([]);
  await expect(page.locator(flyer)).toHaveCount(0);
  // A new empty card is dealt in, and the count rolls to 3.
  expect(instantEntries(f, '.ac-stage'), 'the new card is dealt in').toEqual([]);
  await expect.poll(() => keyCount(page)).toBe('3');
  await expect(front(page)).toBeEmpty();
  await expect(page.locator('.ac-card')).not.toHaveClass(/flipped/);
  await expect(page.locator('#create-hint')).toHaveValue('');

  const saved = (await serverCards(page, stack.id)).find((c) => c.front.includes('heart'));
  expect(saved?.front).toBe('The {{heart}} pumps blood');
  expect(saved?.back).toBe('Circulation');
  const full = await (await page.request.get(`/api/cards?stackId=${stack.id}`)).json();
  const card = (full.cards as { front: string; hint: string; cardType: string }[]).find((c) => c.front.includes('heart'))!;
  expect(card.hint).toBe('Organ');
  expect(card.cardType).toBe('cloze');
});

test('Manual: a tap on a hidden word shows the word again', async ({ page }) => {
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await front(page).click();
  await page.keyboard.type('Water boils at 100 degrees');
  await selectWord(page, '#create-front', '100');
  await page.getByRole('button', { name: 'Hide word' }).click();
  await expect(front(page).locator('.blank')).toHaveCount(1);
  await front(page).locator('.blank').click();
  await expect(front(page).locator('.blank')).toHaveCount(0);
  await expect(front(page)).toHaveText('Water boils at 100 degrees');
});

test('Manual: a card that fails to save comes back as it was, with a message', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await page.route('**/api/cards', (route) =>
    route.request().method() === 'POST' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server is down"}' }) : route.continue(),
  );
  await front(page).click();
  await page.keyboard.type('Keep me');
  await addKey(page).click();
  await expect(page.getByText('Server is down')).toBeVisible();
  await expect(front(page)).toHaveText('Keep me');
  await expect.poll(() => keyCount(page)).toBe('1');
});

test('New Stack: the list closes, the key turns into a name field in its place; Enter keeps the name', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  const keyBox = await restingBox(page, 'select.dd-stack, select.t-select.dd-stack');

  const keySel = '.stack-keybox';
  const fieldSel = '.stack-namefield';
  const f = await record(page, [keySel, fieldSel], () => stackKey(page).selectOption({ label: 'New Stack…' }), 900);
  const field = page.getByLabel('New stack name');
  await expect(field).toBeVisible();
  if (info.project.name === 'phone') {
    await expect(field).not.toBeFocused();
  } else {
    await expect(field).toBeFocused();
  }
  // The field is where the key was (same centre).
  const fb = (await field.boundingBox())!;
  expect(Math.abs(fb.x + fb.width / 2 - (keyBox.x + keyBox.width / 2))).toBeLessThan(2);
  expect(Math.abs(fb.y + fb.height / 2 - (keyBox.y + keyBox.height / 2))).toBeLessThan(2);
  expect(instantEntries(f, fieldSel), 'the field comes in with motion').toEqual([]);
  expect(instantExits(f, keySel), 'the key leaves with motion').toEqual([]);

  const name = `Fresh ${Date.now().toString(36)}`;
  await field.fill(name);
  const back = await record(page, [keySel, fieldSel], () => field.press('Enter'), 900);
  expect(instantExits(back, fieldSel), 'the field leaves with motion').toEqual([]);
  await expect(field).toHaveCount(0);
  await expect(keyText(page)).toContainText(name);
  await expect(keyText(page)).toContainText('New');
  if (info.project.name !== 'phone') {
    await expect(stackKey(page)).toBeFocused();
  }

  // The stack is made with its first card.
  await front(page).click();
  await page.keyboard.type('First card');
  await addKey(page).click();
  await expect.poll(() => keyCount(page)).toBe('1');
  const made = async () => {
    const list = (await (await page.request.get('/api/stacks')).json()) as { stacks: { name: string; totalCards: number }[] };
    return list.stacks.find((s) => s.name === name)?.totalCards;
  };
  await expect.poll(made).toBe(1);
});

test('New Stack: a name longer than the field turns back into the key without a cut', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await stackKey(page).selectOption({ label: 'New Stack…' });
  const field = page.getByLabel('New stack name');
  await expect(field).toBeVisible();
  if (info.project.name === 'phone') {
    await expect(field).not.toBeFocused();
  } else {
    await expect(field).toBeFocused();
  }
  await page.waitForTimeout(400);
  await field.fill(`A much longer stack name for this ${Date.now().toString(36)}`);
  const key = '.stack-keybox select';
  const f = await record(page, [key, '.stack-namefield'], () => field.press('Enter'), 900);
  expect(cuts(f, '.stack-namefield'), 'the field never moves in one frame').toEqual([]);
  expect(cuts(f, key), 'the key never moves in one frame').toEqual([]);
  // At rest, the key is back in its place, in the middle of the row, and no wider than the row.
  await expect(field).toHaveCount(0);
  const kb = await restingBox(page, key);
  const row = (await page.locator('.ac-stackrow').boundingBox())!;
  expect(kb.width, 'a long name never makes the key wider than the row').toBeLessThanOrEqual(row.width + 0.5);
  expect(Math.abs(kb.x + kb.width / 2 - (row.x + row.width / 2))).toBeLessThan(2);
  await expect(keyText(page)).toContainText('A much longer');
});

test('New Stack: Esc brings the key back with the stack it had', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await stackKey(page).selectOption({ label: 'New Stack…' });
  const field = page.getByLabel('New stack name');
  await expect(field).toBeVisible();
  if (info.project.name === 'phone') {
    await expect(field).not.toBeFocused();
  } else {
    await expect(field).toBeFocused();
  }
  await field.fill('Never mind');
  await field.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(stackKey(page)).toHaveValue(stack.id);
  await expect(keyText(page)).not.toContainText('Never mind');
});

// ---------- AI Assist (the server's AI is replaced by fixed drafts) ----------

const DRAFTS = [
  { cardType: 'basic', front: 'What does the mitochondrion make?', back: 'ATP', hint: 'Energy' },
  { cardType: 'cloze', front: 'The {{nucleus}} holds the DNA.', back: '', hint: '' },
  { cardType: 'basic', front: 'What do ribosomes build?', back: 'Proteins', hint: '' },
  { cardType: 'basic', front: 'What surrounds the cell?', back: 'The membrane', hint: '' },
];

async function withAi(page: Page, suggested: string | null, cards = DRAFTS) {
  await page.route('**/api/auth/status', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.user.aiAccessMode = 'byok';
    await route.fulfill({ response: res, json: body });
  });
  let calls = 0;
  await page.route('**/api/ai/draft', async (route) => {
    calls++;
    await new Promise((r) => setTimeout(r, 150));
    const list = calls === 1 ? cards : cards.map((c) => ({ ...c, front: `${c.front} (again)` }));
    await route.fulfill({ json: { suggestedStackName: suggested, cards: list } });
  });
}

test('AI Assist: drafts come in; leave one out, change one, and the rest fly into a new suggested stack', async ({ page }) => {
  const name = `Cells ${Date.now().toString(36)}`;
  await withAi(page, name);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await page.getByLabel('Notes or topic').fill('Cell organelles and what they do');

  const rows = '.ac-d';
  const f = await record(page, [rows, '.ac-main'], () => addKey(page).click(), 1200);
  await expect(page.locator(rows)).toHaveCount(4);
  expect(cuts(f, '.ac-main'), 'the main key never moves in one frame').toEqual([]);
  expect(instantEntries(f, rows), 'the drafts are dealt in').toEqual([]);
  await expect(addKey(page)).toHaveText('Add 4 Cards');
  // The suggested stack does not exist yet: the key shows it as new.
  await expect(keyText(page)).toContainText(name);
  await expect(keyText(page)).toContainText('New');
  // A draft with a hint shows its hint line.
  await expect(page.locator(rows).first().locator('.ac-m')).toContainText('Energy');

  // Leave one out: it stays in the list, the main key counts 3.
  await page.locator(rows).nth(2).getByRole('button', { name: 'Leave this draft out' }).click();
  await expect(page.locator(rows).nth(2)).toHaveClass(/off/);
  await expect(addKey(page)).toHaveText('Add 3 Cards');

  // Change a draft where it is: its keys open under it.
  const first = page.locator(rows).first();
  await first.locator('.ac-f').click();
  await expect(first).toHaveClass(/focus/);
  await expect(first.getByRole('button', { name: 'Hide word' })).toBeVisible();
  await page.keyboard.press('End');
  await page.keyboard.type(' (ATP)');

  await startRecording(page, ['.stack-toast']);
  await addKey(page).click();
  // Shuffle stack toast shows success and carries over as the app returns to Today.
  await expect(page.locator('.stack-toast')).toContainText('Stacked 3 cards');
  expect(instantEntries(await stopRecording(page), '.stack-toast'), 'the toast comes in with motion').toEqual([]);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('button', { name: `Study ${name}, 3 due` })).toBeVisible();
  const list = (await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string; name: string }[] };
  const made = list.stacks.find((s) => s.name === name)!;
  const cards = await serverCards(page, made.id);
  expect(cards.map((c) => c.front).sort()).toEqual(
    ['The {{nucleus}} holds the DNA.', 'What does the mitochondrion make? (ATP)', 'What surrounds the cell?'].sort(),
  );
});

test('AI Assist: Draft Again: the old drafts leave before the new ones come in', async ({ page }) => {
  await withAi(page, null);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await page.getByLabel('Notes or topic').fill('Cells');
  await addKey(page).click();
  await expect(page.locator('.ac-d')).toHaveCount(4);
  await page.waitForTimeout(600);

  const oldRow = '.ac-d:not(:has-text("(again)"))';
  const newRow = '.ac-d:has-text("(again)")';
  const f = await record(page, [oldRow, newRow], () => page.getByRole('button', { name: 'Draft Again' }).click(), 1400);
  await expect(page.locator(newRow)).toHaveCount(4);
  // Never both at once: each frame shows old drafts or new drafts, not both.
  const both = f.filter((x) => (x.s[oldRow]?.op ?? 0) > 0.05 && (x.s[newRow]?.op ?? 0) > 0.05);
  expect(both.map((x) => x.t)).toEqual([]);
  expect(instantExits(f, oldRow), 'the old drafts leave with motion').toEqual([]);
  expect(instantEntries(f, newRow), 'the new drafts come in with motion').toEqual([]);
});

// ---------- The dropdowns ----------

test('dropdown: a new choice changes the key in sequence (old words out, then new words in), never a cut', async ({ page }) => {
  await page.goto('/settings');
  const select = page.getByRole('combobox', { name: 'Sound Pack' });
  await expect(select).toBeVisible();
  const before = await select.inputValue();
  const target = before === 'chime' ? 'wood' : 'chime';
  const val = 'select[aria-label="Sound Pack"] .dd-val';
  try {
    const f = await record(page, [val], () => select.selectOption(target), 700);
    test.skip(!f.some((x) => x.s[val]), 'This browser shows the plain dropdown');
    expect(instantExits(f, val), 'the old words leave with motion').toEqual([]);
    expect(instantEntries(f, val), 'the new words come in with motion').toEqual([]);
    expect(movingFrames(f, val)).toBeGreaterThan(4);
    await expect(select).toHaveValue(target);
    await expect(page.locator(val)).toHaveText(target === 'chime' ? 'Chime' : 'Wood');
  } finally {
    await page.waitForLoadState('networkidle');
    expect((await page.request.patch('/api/me/preferences', { data: { soundPack: before } })).ok()).toBe(true);
  }
});

test('dropdown: the list opens with motion and closes with the same motion backwards', async ({ page }) => {
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  const key = stackKey(page);
  const rich = await key.evaluate((el) => CSS.supports('appearance', 'base-select') && el.classList.contains('dd'));
  test.skip(!rich, 'This browser shows the plain dropdown');
  // The list is a pseudo-element: read its opacity over time.
  const sample = () =>
    key.evaluate(
      (el) =>
        new Promise<number[]>((resolve) => {
          const out: number[] = [];
          const t0 = performance.now();
          const tick = () => {
            out.push(Number(getComputedStyle(el, '::picker(select)').opacity));
            if (performance.now() - t0 < 1000) requestAnimationFrame(tick);
            else resolve(out);
          };
          requestAnimationFrame(tick);
        }),
    );
  const opening = Promise.all([sample(), key.click()]).then(([o]) => o);
  const o = await opening;
  expect(o.filter((v) => v > 0.05 && v < 0.95).length, 'the list fades in over frames').toBeGreaterThan(2);
  await page.waitForTimeout(200);
  const closing = Promise.all([sample(), page.keyboard.press('Escape')]).then(([c]) => c);
  const c = await closing;
  expect(c.filter((v) => v > 0.05 && v < 0.95).length, 'the list fades out over frames').toBeGreaterThan(2);
});

test('dropdown: long lists show our scroll bar, which follows the list', async ({ page }) => {
  for (let i = 0; i < 12; i++) await makeStack(page, [{ front: 'x' }], `Scroll ${Date.now().toString(36)} ${i}`);
  await page.goto('/create');
  const key = stackKey(page);
  const rich = await key.evaluate((el) => el.classList.contains('dd'));
  test.skip(!rich, 'This browser shows the plain dropdown');
  await key.click();
  const bar = page.locator('select.dd-stack .dd-bar');
  await expect(bar).toHaveClass(/on/);
  const thumbY = () => page.locator('select.dd-stack .dd-bar i').evaluate((el) => el.getBoundingClientRect().top);
  const y0 = await thumbY();
  await page.locator('select.dd-stack .dd-opts').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(thumbY).toBeGreaterThan(y0 + 20);
  await page.keyboard.press('Escape');
});

// ---------- Pictures, hidden words, and drafts at the end of the page ----------

const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAADwAAAAoCAIAAAAt2Q6oAAAAQklEQVR4nO3OAQkAIBAAMYMZzGAGNIb3MFiArXv2OOv7QDpMWlo6QFpaOkBaWjpAWlo6QFpaOkBaWjpAWlo6YGT6AQqML8RlwPrUAAAAAElFTkSuQmCC';
const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAADwAAAAoCAIAAAAt2Q6oAAAAQklEQVR4nO3OAQkAIBAAMYMZzGAGNIb3MFiArX3uOOv7QDpMWlo6QFpaOkBaWjpAWlo6QFpaOkBaWjpAWlo6YGT6AUAFL8QsOQ8AAAAAAElFTkSuQmCC';
const file = (name: string, b64: string) => ({ name, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') });

/** Clicks `act` and gives the file chooser that opens the picture. */
async function choosePicture(page: Page, act: () => Promise<unknown>, pic = file('a.png', PNG_A)) {
  const chooser = page.waitForEvent('filechooser');
  await act();
  await (await chooser).setFiles(pic);
}

test('Manual: a picture comes in on the card, is replaced and removed with motion, and is saved with the card', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  const pic = '.ac-face.front .ac-slot img';
  const imageKey = page.getByRole('button', { name: 'Image', exact: true });

  const added = await record(page, [pic], () => choosePicture(page, () => imageKey.click()), 1200);
  await expect(page.locator(pic)).toBeVisible();
  expect(instantEntries(added, pic), 'the picture comes in with motion').toEqual([]);
  await expect(imageKey).toHaveClass(/active/);
  // With a picture, the Image key opens its menu; the menu folds away before it leaves.
  await imageKey.click();
  const menu = page.getByRole('menu', { name: 'Image' });
  await expect(menu.getByRole('menuitem', { name: 'Remove Image' })).toBeVisible();
  const removed = await record(page, [pic, '.anchored-menu'], () => menu.getByRole('menuitem', { name: 'Remove Image' }).click(), 900);
  expect(instantExits(removed, pic), 'the picture leaves with motion').toEqual([]);
  expect(instantExits(removed, '.anchored-menu'), 'the menu leaves with motion').toEqual([]);
  await expect(page.locator(pic)).toHaveCount(0);
  await expect(page.locator('.anchored-menu')).toHaveCount(0);

  // A card with only a picture on its front can be added.
  await choosePicture(page, () => imageKey.click(), file('b.png', PNG_B));
  await expect(page.locator(pic)).toBeVisible();
  await expect(addKey(page)).toBeEnabled();
  await addKey(page).click();
  await expect.poll(() => keyCount(page)).toBe('2');
  const cards = (await (await page.request.get(`/api/cards?stackId=${stack.id}`)).json()).cards as { frontImageId: string | null }[];
  expect(cards.filter((c) => c.frontImageId).length).toBe(1);
});

test('Manual: hiding a word grows a pill out of the text, and a tap melts it back, both with motion', async ({ page }) => {
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await front(page).click();
  await page.keyboard.type('Paris is the capital of France');
  await selectWord(page, '#create-front', 'Paris');
  const pill = '#create-front .blank';
  const grow = await record(page, [pill], () => page.getByRole('button', { name: 'Hide word' }).click(), 500);
  expect(movingFrames(grow, pill), 'the pill grows over frames').toBeGreaterThan(3);
  const melt = await record(page, [pill], () => page.locator(pill).click(), 500);
  expect(movingFrames(melt, pill), 'the pill melts over frames').toBeGreaterThan(3);
  await expect(page.locator(pill)).toHaveCount(0);
});

test('AI Assist: a tap on the last draft, under the main key, opens it without a jump; the page follows it', async ({ page, hasTouch }) => {
  const many = Array.from({ length: 12 }, (_, i) => ({ cardType: 'basic', front: `Question number ${i + 1}?`, back: `Answer ${i + 1}`, hint: '' }));
  await withAi(page, null, many);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await page.getByLabel('Notes or topic').fill('Many');
  await addKey(page).click();
  await expect(page.locator('.ac-d')).toHaveCount(12);
  await page.waitForTimeout(900);
  // Scroll so the last draft sits just above the main key, then open it.
  const last = page.locator('.ac-d').last();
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

test('AI Assist: a picture on a draft moves to the back: it leaves the front first, then comes in on the back', async ({ page }) => {
  await withAi(page, null);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await page.getByLabel('Notes or topic').fill('Cells');
  await addKey(page).click();
  const row = page.locator('.ac-d').first();
  await row.locator('.ac-f').click();
  await choosePicture(page, async () => {
    await row.getByRole('button', { name: 'Image', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Add to Front…' }).click();
  });
  const frontPic = '.ac-d:first-child .ac-pw[data-side="0"] img';
  const backPic = '.ac-d:first-child .ac-pw[data-side="1"] img';
  await expect(page.locator(frontPic)).toBeVisible();
  await page.waitForTimeout(500);
  await page.locator(frontPic).click();
  const frontSlot = '.ac-d:first-child .ac-pw[data-side="0"] > .reveal-box';
  const backSlot = '.ac-d:first-child .ac-pw[data-side="1"] > .reveal-box';
  const f = await record(page, [frontSlot, backSlot, backPic], () => page.getByRole('menuitem', { name: 'Move to Back' }).click(), 1400);
  await expect(page.locator(backPic)).toBeVisible();
  // The front's slot folds shut (it keeps the picture inside while it folds).
  await expect(page.locator(frontSlot)).toHaveAttribute('data-open', 'false');
  await expect(page.locator(frontPic)).not.toBeVisible();
  // A slot shows its picture while it is open more than a sliver.
  const shows = (x: Frame, sel: string) => (x.s[sel]?.h ?? 0) > 4;
  const both = f.filter((x) => shows(x, frontSlot) && shows(x, backSlot));
  expect(both.map((x) => x.t), 'never both at once').toEqual([]);
  expect(instantEntries(f, backPic), 'the picture comes in on the back with motion').toEqual([]);
  expect(movingFrames(f, frontSlot), 'the front slot folds over frames').toBeGreaterThan(4);
  expect(movingFrames(f, backSlot), 'the back slot opens over frames').toBeGreaterThan(4);
});

test('dropdown: the keyboard reaches the dropdown itself (one Tab stop), opens it, and picks with arrows and Enter', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Keyboard');
  await page.goto('/settings');
  const select = page.getByRole('combobox', { name: 'Recall Mode' });
  const before = await select.inputValue();
  try {
    // From the dropdown before it, one Tab reaches this one: the key inside is not a stop of its own.
    await page.getByRole('combobox', { name: 'Sound Pack' }).focus();
    await page.keyboard.press('Tab');
    await expect(select).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => select.evaluate((el) => !el.classList.contains('dd') || el.matches(':open'))).toBe(true);
    const rich = await select.evaluate((el) => el.classList.contains('dd'));
    test.skip(!rich, 'This browser shows the plain dropdown');
    await page.keyboard.press(before === 'flip' ? 'ArrowDown' : 'ArrowUp');
    await page.keyboard.press('Enter');
    await expect(select).not.toHaveValue(before);
    await expect(select).toBeFocused();
  } finally {
    await page.waitForLoadState('networkidle');
    expect((await page.request.patch('/api/me/preferences', { data: { defaultRecall: before } })).ok()).toBe(true);
  }
});

test('Manual: the card waits while AI Assist is open, and comes back with Manual', async ({ page }) => {
  await withAi(page, null);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await front(page).click();
  await page.keyboard.type('What holds the DNA?');
  await expect(addKey(page)).toBeEnabled();
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await expect(page.getByLabel('Notes or topic')).toBeVisible();
  await page.getByRole('radio', { name: 'Manual' }).click();
  await expect(front(page)).toHaveText('What holds the DNA?');
  await expect(addKey(page)).toBeEnabled();
});

test('AI Assist: a kept draft with an empty front is not counted, not added, and stays in the list', async ({ page }) => {
  await withAi(page, null);
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await page.getByLabel('Notes or topic').fill('Cell organelles and what they do');
  await addKey(page).click();
  await expect(page.locator('.ac-d')).toHaveCount(4);
  await expect(addKey(page)).toHaveText('Add 4 Cards');
  const first = page.locator('.ac-d').first();
  await first.locator('.ac-f').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await expect(addKey(page)).toHaveText('Add 3 Cards');
  await addKey(page).click();
  await expect(page.getByText('1 draft has no front, so it was not added.')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).length).toBe(4);
  // The draft stays, with its back, to be finished.
  await expect(page.locator('.ac-d')).toHaveCount(1);
  await expect(page.locator('.ac-d').first()).toBeVisible();
});

test('Manual: AI Assist opened while a card is being added does not bring the added card back', async ({ page }) => {
  await withAi(page, null);
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await front(page).click();
  await page.keyboard.type('Capital of France');
  // A slow save: AI Assist opens while the card is still being added.
  await page.route('**/api/cards', async (route) => {
    if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await addKey(page).click();
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await expect(page.getByLabel('Notes or topic')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).length).toBe(2);
  await page.getByRole('radio', { name: 'Manual' }).click();
  await expect(front(page)).toHaveText('');
  await expect(addKey(page)).toBeDisabled();
});

test('Manual: back to Manual before AI Assist is in, the card and Add Card stay as they were', async ({ page }) => {
  await withAi(page, null);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await front(page).click();
  await page.keyboard.type('What holds the DNA?');
  await expect(addKey(page)).toBeEnabled();
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await page.getByRole('radio', { name: 'Manual' }).click();
  await expect(front(page)).toHaveText('What holds the DNA?');
  await expect(addKey(page)).toBeEnabled();
});

test('Manual: adding a card from the front keeps the flip motion on the next card', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await front(page).click();
  await page.keyboard.type('First card');
  await addKey(page).click();
  await expect(front(page)).toHaveText('');
  await expect(addKey(page)).toBeDisabled();
  // Flipping to Back on the next card must still animate (transition was not left off by fill()).
  await page.getByRole('radio', { name: 'Back' }).click();
  const animations = await page.locator('.ac-card').evaluate((el) => el.getAnimations().length);
  expect(animations).toBeGreaterThan(0);
});

test('Manual: a slow save finishing after Manual -> AI Assist -> Manual does not wipe the new card', async ({ page }) => {
  await withAi(page, null);
  const stack = await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  await stackKey(page).selectOption(stack.id);
  await front(page).click();
  await page.keyboard.type('First card');
  await page.route('**/api/cards', async (route) => {
    if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 900));
    await route.continue();
  });
  await addKey(page).click();
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await expect(page.getByLabel('Notes or topic')).toBeVisible();
  await page.getByRole('radio', { name: 'Manual' }).click();
  await expect(front(page)).toBeVisible();
  await front(page).click();
  await page.keyboard.type('Second card');
  await expect.poll(async () => (await serverCards(page, stack.id)).length).toBe(2);
  await expect(front(page)).toHaveText('Second card');
  await expect(addKey(page)).toBeEnabled();
});

test('Manual: an image that finishes uploading while AI Assist is open comes back with Manual', async ({ page }) => {
  await withAi(page, null);
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');
  let releaseUpload!: () => void;
  const uploadDone = new Promise<void>((r) => {
    releaseUpload = r;
  });
  await page.route('**/api/media', async (route) => {
    if (route.request().method() === 'POST') await uploadDone;
    await route.continue();
  });
  const imageKey = page.getByRole('button', { name: 'Image', exact: true });
  await choosePicture(page, () => imageKey.click(), file('a.png', PNG_A));
  // Switch to AI Assist while the upload is still in flight.
  await page.getByRole('radio', { name: 'AI Assist' }).click();
  await expect(page.getByLabel('Notes or topic')).toBeVisible();
  // Let the upload finish while AI Assist is open.
  const uploaded = page.waitForResponse((res) => res.url().includes('/api/media') && res.request().method() === 'POST');
  releaseUpload();
  await uploaded;
  // Back to Manual: the uploaded image is attached and Add Card is enabled.
  await page.getByRole('radio', { name: 'Manual' }).click();
  await expect(page.locator('.ac-face.front img.ac-pic')).toBeVisible();
  await expect(addKey(page)).toBeEnabled();
});

test('Manual: Preview button appears only when Markdown is present and shows clear bold contrast', async ({ page }) => {
  await makeStack(page, [{ front: 'x' }]);
  await page.goto('/create');

  const front = page.getByRole('textbox', { name: 'Front' });
  const previewBtn = page.getByRole('button', { name: 'Preview formatting' });
  await front.click();
  await page.keyboard.type('Plain text only');
  await expect(previewBtn).toHaveCount(0);

  await page.keyboard.type(' with **bold** and *italic*');
  await expect(previewBtn).toBeVisible();
  await previewBtn.click();

  const strong = page.locator('.ac-face.front .ac-preview strong');
  const em = page.locator('.ac-face.front .ac-preview em');
  await expect(strong).toHaveText('bold');
  await expect(em).toHaveText('italic');

  const weights = await page.evaluate(() => {
    const p = document.querySelector('.ac-face.front .ac-preview .md-p');
    const b = document.querySelector('.ac-face.front .ac-preview strong');
    return {
      base: p ? Number(getComputedStyle(p).fontWeight) : 0,
      bold: b ? Number(getComputedStyle(b).fontWeight) : 0,
    };
  });
  expect(weights.base).toBeLessThanOrEqual(500);
  expect(weights.bold).toBeGreaterThanOrEqual(700);
});

test('Add Cards: pending New stack can be discarded directly', async ({ page }) => {
  const existing = await makeStack(page, [{ front: 'x' }], `Existing ${Date.now().toString(36)}`);
  await page.goto('/create');
  await stackKey(page).selectOption(existing.id);

  await stackKey(page).selectOption({ label: 'New Stack…' });
  const field = page.getByLabel('New stack name');
  await expect(field).toBeVisible();
  await field.fill('Temp Stack');
  await field.press('Enter');

  const discardBtn = page.getByRole('button', { name: 'Discard new stack' });
  await expect(discardBtn).toBeVisible();
  await discardBtn.click();
  await expect(discardBtn).toBeHidden();
  await expect(keyText(page)).not.toContainText('Temp Stack');
});
