import { expect, test, type Page } from '@playwright/test';
import { cardBack, cardFront, makeStack, ratingKey, serverCard, serverCards } from './helpers';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Drag the top card sideways, as a finger or mouse does. */
async function swipe(page: Page, dx: number) {
  const box = (await page.locator('.card-mover').boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x + (dx * i) / 8, y);
  await page.mouse.up();
}

async function openOptions(page: Page) {
  await page.getByRole('button', { name: 'Study options' }).click();
  await expect(page.locator('.sheet-backdrop')).toBeVisible();
}

async function closeOptions(page: Page) {
  await page.locator('.sheet-backdrop').getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.sheet-backdrop')).toHaveCount(0);
}

test('flip with Space, rate with a key, and the server saves the answer', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capital of Peru', back: 'Lima' }]);
  await page.goto(`/study/${stack.slug}`);

  await expect(cardFront(page)).toContainText('Capital of Peru');
  await expect(page.getByText('0 / 1')).toBeVisible();
  await page.keyboard.press('Space');
  await expect(cardBack(page)).toContainText('Lima');
  // Easy: the card leaves the learning steps, so it does not come back in this session.
  await page.keyboard.press('4');

  await expect(page.getByText('Session complete')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, 'Capital of Peru')).isDue).toBe(false);
  // The end screen's button (phones also have the Back icon in the session header).
  await page.getByRole('button', { name: 'Back to Today' }).filter({ hasText: 'Back to Today' }).click();
  await expect(page).toHaveURL(/\/$|\/stacks/);
});

test('buttons: Show Answer, then each rating key shows its next interval', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'H2O', back: 'Water' }]);
  await page.goto(`/study/${stack.slug}`);

  await page.getByRole('button', { name: 'Show Answer' }).click();
  for (const label of ['Again', 'Hard', 'Good', 'Easy'] as const) {
    await expect(ratingKey(page, label)).toContainText(/in \d+(m|h|d|mo|y)/);
  }
  // A new card: Again comes back in minutes, Easy in days.
  await expect(ratingKey(page, 'Again')).toContainText(/in \d+m/);
  await expect(ratingKey(page, 'Easy')).toContainText(/in \d+d/);
  await ratingKey(page, 'Easy').click();
  await expect(page.getByText('Session complete')).toBeVisible();
  await expect
    .poll(async () => (await serverCard(page, stack.id, 'H2O')).due - Date.now())
    .toBeGreaterThan(DAY);
});

test('tap the card to flip it, then swipe right for Easy and left for Again', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Swipe easy', back: 'A' },
    { front: 'Swipe again', back: 'B' },
  ]);
  await page.goto(`/study/${stack.slug}`);

  const first = (await cardFront(page).textContent())!.includes('Swipe easy') ? 'Swipe easy' : 'Swipe again';
  for (const front of [first, first === 'Swipe easy' ? 'Swipe again' : 'Swipe easy']) {
    await expect(cardFront(page)).toContainText(front);
    await page.locator('.card-mover').click();
    await expect(page.locator('.card-flipper.flipped')).toBeVisible();
    await swipe(page, front === 'Swipe easy' ? 170 : -150);
  }
  // Again: the card comes back in the same session (see requeue.spec.ts).
  await expect(cardFront(page)).toContainText('Swipe again');

  const easy = await serverCard(page, stack.id, 'Swipe easy');
  const again = await serverCard(page, stack.id, 'Swipe again');
  expect(easy.due - Date.now()).toBeGreaterThan(DAY);
  expect(again.due - Date.now()).toBeLessThan(10 * MINUTE);
});

test('a short drag does not rate the card', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Short drag', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Short drag');
  await page.keyboard.press('Space');
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await swipe(page, 60);
  await expect(cardFront(page)).toContainText('Short drag');
  await expect(page.getByText('0 / 1')).toBeVisible();
  expect((await serverCard(page, stack.id, 'Short drag')).isDue).toBe(true);
});

test('undo with Z brings the card back and removes the answer on the server', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Undo me', back: '1' },
    { front: 'Second', back: '2' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  const front = (await cardFront(page).textContent())!.includes('Undo me') ? 'Undo me' : 'Second';

  await page.keyboard.press('Space');
  // Easy, so the card does not come back in this session and the count stays at 2.
  await page.keyboard.press('4');
  await expect(page.getByText('1 / 2')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, front)).isDue).toBe(false);

  await page.keyboard.press('z');
  await expect(page.getByText('0 / 2')).toBeVisible();
  await expect(cardFront(page)).toContainText(front);
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, front)).isDue).toBe(true);
  await expect(page.getByRole('button', { name: 'Undo last rating' })).toHaveCount(0);
});

test('Typed recall: a wrong answer shows a diff, a right one shows Matched; the user still rates', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Typed one', back: 'Photosynthesis' },
    { front: 'Typed two', back: 'Photosynthesis' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  await openOptions(page);
  await page.getByRole('button', { name: 'Typed Recall' }).click();
  await closeOptions(page);

  const input = page.getByPlaceholder('Type your recall & press Enter…');
  const flipped = page.locator('.card-flipper.flipped');
  await input.fill('fotosynthesis');
  await input.press('Enter');
  // The card turns after a short pause; rate only after it turns, as a user does.
  await expect(flipped).toBeVisible();
  await expect(cardBack(page)).toContainText('Photosynthesis');
  await expect(cardBack(page)).toContainText(/fotosynthesis|otosynthesis/i);
  await expect(cardBack(page)).not.toContainText('Matched');
  await page.keyboard.press('4');
  await expect(page.getByText('1 / 2')).toBeVisible();

  // Case and punctuation do not matter.
  await input.fill('photosynthesis!');
  await input.press('Enter');
  await expect(flipped).toBeVisible();
  await expect(cardBack(page)).toContainText('✓ Matched');
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();
});

test('Free Practice does not change the schedule', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Practice card', back: 'x' }]);
  const before = await serverCard(page, stack.id, 'Practice card');
  await page.goto(`/study/${stack.slug}`);
  await openOptions(page);
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await closeOptions(page);
  await expect(page.getByText('Free Practice').first()).toBeVisible();

  await page.keyboard.press('Space');
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();
  const after = await serverCard(page, stack.id, 'Practice card');
  expect(after.due).toBe(before.due);
  expect(after.isDue).toBe(true);
});

test('cloze card hides the word on the front and shows it on the back; hints open on request', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Mitochondria are the {{powerhouse}} of the cell', cardType: 'cloze', hint: 'Energy' },
  ]);
  await page.goto(`/study/${stack.slug}`);

  await expect(cardFront(page).locator('[aria-label="blank"]')).toHaveCount(1);
  await expect(cardFront(page)).not.toContainText('powerhouse');
  // A closed hint is hidden from the eye and from screen readers.
  const hintBox = page.locator('.reveal-box', { hasText: 'Energy' });
  await expect(hintBox).toHaveAttribute('data-open', 'false');
  expect(await page.getByRole('main').ariaSnapshot()).not.toContain('Energy');
  await page.getByRole('button', { name: 'Hint' }).click();
  await expect(hintBox).toHaveAttribute('data-open', 'true');
  expect(await page.getByRole('main').ariaSnapshot()).toContain('Energy');

  await page.keyboard.press('Space');
  await expect(cardBack(page)).toContainText('powerhouse');
  await expect(page.getByRole('button', { name: 'Hint' })).toHaveCount(0);
});

test('edit a card during review: the Manual card, saved on its own, and the change shows at once', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capitol of France', back: 'Paris' }]);
  await page.goto(`/study/${stack.slug}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  // The card you write on, as in Add Cards: no Save key.
  await expect(sheet.locator('.ac-stage')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /^Save/ })).toHaveCount(0);
  const front = sheet.getByRole('textbox', { name: 'Front' });
  await expect(front).toHaveText('Capitol of France');
  await front.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Capital of France');
  // A short pause in typing saves it, and says so.
  await expect(sheet.getByText('Saved')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, 'Capital of France')).back).toBe('Paris');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);

  await expect(cardFront(page)).toContainText('Capital of France');
  await expect.poll(async () => (await serverCard(page, stack.id, 'Capital of France')).back).toBe('Paris');
  // Editing is not answering: the card is still to do.
  await expect(page.getByText('0 / 1')).toBeVisible();
});

test('daily limits: 20 new cards by default, and Today only lowers it', async ({ page }) => {
  const cards = Array.from({ length: 22 }, (_, i) => ({ front: `New ${i + 1}`, back: 'x' }));
  const stack = await makeStack(page, cards);
  await page.goto(`/study/${stack.slug}`);
  await expect(page.getByText('0 / 20')).toBeVisible();

  const res = await page.request.patch(`/api/stacks/${stack.id}`, { data: { newLimitToday: 3 } });
  expect(res.ok()).toBe(true);
  await page.reload();
  await expect(page.getByText('0 / 3')).toBeVisible();
});

test('an answer given offline is kept and sent when the connection returns', async ({ page, context }) => {
  const stack = await makeStack(page, [{ front: 'Offline card', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Offline card');

  await context.setOffline(true);
  await page.keyboard.press('Space');
  await page.keyboard.press('3');
  await expect(page.getByText('Session complete')).toBeVisible();
  await context.setOffline(false);

  await expect(page.getByText(/Synced 1 offline review/)).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, 'Offline card')).isDue).toBe(false);
});

test('a stack with nothing due says so and offers Free Practice', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Done soon', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Done soon');
  await page.keyboard.press('Space');
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();

  await page.reload();
  await expect(page.getByText('Nothing due right now')).toBeVisible();
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await expect(cardFront(page)).toContainText('Done soon');
});

test('line breaks show on the card, and an edit keeps them', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'line one\nline two', back: 'answer' }]);
  await page.goto(`/study/${stack.slug}`);
  // Two lines: the second line is lower than the first.
  const box = cardFront(page).getByText('line one');
  await expect(box).toBeVisible();
  const text = await box.evaluate((el) => (el as HTMLElement).innerText);
  expect(text).toBe('line one\nline two');

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  // Type in the field: a one-line field would drop the line break here.
  const field = sheet.getByRole('textbox', { name: 'Front' });
  await field.click();
  await field.press('ControlOrMeta+End');
  await field.pressSequentially('!');
  // Closing saves at once.
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await serverCard(page, stack.id, 'line one\nline two!')).back).toBe('answer');
});

test('an edit made just before Back is still saved', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capitol of France', back: 'Paris' }]);
  await page.goto('/');
  // Into the study page inside the app, so Back stays in the app.
  await page.evaluate((slug) => {
    history.pushState(null, '', `/study/${slug}`);
    dispatchEvent(new PopStateEvent('popstate'));
  }, stack.slug);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  const front = sheet.getByRole('textbox', { name: 'Front' });
  await expect(front).toHaveText('Capitol of France');
  await front.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Capital of France');
  // Back at once, before the short pause that saves.
  await page.goBack();
  await expect(page).not.toHaveURL(/\/study\//);
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => `${c.front}|${c.back}`)).toEqual(['Capital of France|Paris']);
});

test('a card edited to hide a word becomes a cloze card at once: its front hides the word', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'The nucleus holds DNA', back: 'cell part' }]);
  await page.goto(`/study/${stack.slug}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  const front = sheet.getByRole('textbox', { name: 'Front' });
  await front.click();
  await page.evaluate(() => {
    const el = document.querySelector('[role="dialog"] [aria-label="Front"]')!;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = (n.textContent ?? '').indexOf('nucleus');
      if (at < 0) continue;
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + 'nucleus'.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
  });
  await sheet.getByRole('button', { name: 'Hide word' }).click();
  await expect(sheet.getByText('Saved')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(cardFront(page)).not.toContainText('{{');
  await expect(cardFront(page)).not.toContainText('nucleus');
});

test('switching to Typed Recall waits until Study Options closes before focusing the field', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capital of Turkey', back: 'Ankara' }]);
  await page.goto(`/study/${stack.slug}`);

  const showBtn = page.getByRole('button', { name: 'Show Answer' });
  await expect(showBtn).toBeVisible();
  const box = (await showBtn.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);

  await page.getByRole('button', { name: 'Study options' }).click();
  const sheet = page.getByRole('dialog', { name: 'Study Options' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Typed Recall' }).click();

  const typed = page.getByPlaceholder(/Type your recall/i);
  await expect(typed).not.toBeFocused();

  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(typed).toBeFocused();
});
