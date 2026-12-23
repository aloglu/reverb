import { expect, test, type Page } from '@playwright/test';
import { aiOff, aiOn, modelGot, modelWrites } from './ai';
import { cardBack, cardFront, forgotten, makeStack, ratingKey, serverCard, serverCards } from './helpers';
import { instantEntries, startRecording, stopRecording } from './motion';

// A card that is forgotten too often (a leech): the AI model suggests what to put in its place.

const LIVER = { front: 'What does the liver do?', back: 'Makes bile, stores glycogen, breaks down toxins' };
const PARTS = [
  { cardType: 'basic', front: 'Which fluid does the liver make?', back: 'Bile' },
  { cardType: 'basic', front: 'In what form does the liver store glucose?', back: 'Glycogen' },
  { cardType: 'basic', front: 'Which organ breaks down toxins?', back: 'The liver' },
];
const sheet = (page: Page) => page.getByRole('dialog', { name: 'Rewrite Card' });
const suggested = (page: Page) => sheet(page).locator('.rw-new .ac-d');

test.beforeEach(({ page }) => aiOn(page));
test.afterEach(({ page }) => aiOff(page));

test('on the stack page: leave one suggestion out, change one, and the rest take the place of the card', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [LIVER, { front: 'Largest organ?', back: 'The skin' }]);
  const { id } = await serverCard(page, stack.id, LIVER.front);
  forgotten(id, 9);
  await modelWrites(page, { cards: PARTS, gapMs: 250 });
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator(`[data-card="${id}"]`);
  await expect(row.locator('.ix-leech')).toBeVisible();
  // A card that is not a leech has no such key.
  const other = page.locator('.ix-row', { hasText: 'Largest organ?' });
  await other.locator('.ac-f').click();
  await expect(other.getByRole('button', { name: 'Pause card' })).toBeVisible();
  await expect(other.getByRole('button', { name: 'Rewrite' })).toHaveCount(0);

  await row.locator('.ac-f').click();
  await startRecording(page, ['.rw-new .ac-d']);
  await row.getByRole('button', { name: 'Rewrite' }).click();
  // The card as it is now stays in view.
  await expect(sheet(page).locator('.rw-old')).toContainText(LIVER.front);
  await expect(suggested(page)).toHaveCount(3);
  await page.waitForTimeout(700);
  expect(instantEntries(await stopRecording(page), '.rw-new .ac-d'), 'the suggestions come in with motion').toEqual([]);
  expect(await modelGot(page)).toContain('forgotten this card 9 times');
  await expect(sheet(page).getByRole('button', { name: 'Replace with 3 Cards' })).toBeVisible();

  await suggested(page).nth(2).getByRole('button', { name: 'Leave this draft out' }).click();
  await expect(sheet(page).getByRole('button', { name: 'Replace with 2 Cards' })).toBeVisible();
  await suggested(page).nth(1).locator('.ac-b').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (in the liver)');
  // Escape leaves the line, not the sheet.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await expect(sheet(page)).toBeVisible();
  expect((await serverCards(page, stack.id)).length, 'nothing is saved yet').toBe(2);

  await sheet(page).getByRole('button', { name: 'Replace with 2 Cards' }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.locator('.toast-pill')).toContainText('Card replaced with 2 cards');
  await expect(row.locator('.ac-f')).toHaveText(PARTS[0].front);
  await expect(row.locator('.ix-leech')).toHaveCount(0);
  await expect(page.locator('.ix-row')).toHaveCount(3);
  const cards = await serverCards(page, stack.id);
  expect(cards.map((c) => c.back).sort()).toEqual(['Bile', 'Glycogen (in the liver)', 'The skin']);
  expect(cards.find((c) => c.id === id)?.front, 'the card itself is the first one').toBe(PARTS[0].front);
});

test('in Study: the leech message offers it, and the card comes back in its new words', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [LIVER, { front: 'Largest organ?', back: 'The skin' }]);
  const { id } = await serverCard(page, stack.id, LIVER.front);
  forgotten(id, 7);
  await modelWrites(page, { cards: PARTS.slice(0, 1) });
  await page.goto(`/study/${stack.slug}`);
  // The leech and the new card come in either order.
  if (!(await cardFront(page).textContent())?.includes(LIVER.front)) {
    await cardFront(page).click();
    await ratingKey(page, 'Easy').click();
  }
  await expect(cardFront(page)).toContainText(LIVER.front);
  await cardFront(page).click();
  await ratingKey(page, 'Again').click();
  const toast = page.locator('.toast-pill');
  await expect(toast).toContainText('you forgot this card 8 times');
  await toast.getByRole('button', { name: 'Rewrite' }).click();
  await expect(suggested(page)).toHaveCount(1);
  await sheet(page).getByRole('button', { name: 'Replace Card' }).click();
  await expect(sheet(page)).toHaveCount(0);
  // Its last answer was to the old words: there is nothing to undo any more.
  await expect(page.getByRole('button', { name: 'Undo last rating' })).toHaveCount(0);

  if ((await cardFront(page).textContent())?.includes('Largest organ?')) {
    await cardFront(page).click();
    await ratingKey(page, 'Easy').click();
  }
  await expect(cardFront(page)).toContainText(PARTS[0].front, { timeout: 10_000 });
  await cardFront(page).click();
  await expect(cardBack(page)).toContainText('Bile');
  expect((await serverCards(page, stack.id)).length).toBe(2);
});

test('a problem shows in the sheet; Try Again asks for something else; closing changes nothing', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [LIVER]);
  const { id } = await serverCard(page, stack.id, LIVER.front);
  forgotten(id, 8);
  await modelWrites(page, { cards: [], status: 402, error: 'Insufficient credits' });
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator(`[data-card="${id}"]`);
  await row.locator('.ac-f').click();
  await row.getByRole('button', { name: 'Rewrite' }).click();
  await expect(sheet(page).getByRole('alert')).toContainText('no credit left');
  await expect(sheet(page).getByRole('button', { name: 'Replace Card' })).toBeDisabled();

  await modelWrites(page, { cards: PARTS.slice(0, 1) });
  await sheet(page).getByRole('button', { name: 'Try Again' }).click();
  await expect(suggested(page)).toHaveCount(1);
  await modelWrites(page, { cards: PARTS.slice(1, 2) });
  await sheet(page).getByRole('button', { name: 'Try Again' }).click();
  await expect(suggested(page).locator('.ac-b')).toHaveText('Glycogen');
  expect(await modelGot(page)).toContain('<refused_suggestions>\nFront: Which fluid does the liver make?');

  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(row.locator('.ac-f')).toHaveText(LIVER.front);
  // Closed while the model writes: it stops, and the next request does not find it busy.
  await modelWrites(page, { cards: PARTS, gapMs: 3000 });
  await row.locator('.ac-f').click();
  await row.getByRole('button', { name: 'Rewrite' }).click();
  await expect(sheet(page).getByRole('status')).toBeVisible();
  await page.waitForTimeout(300);
  await sheet(page).getByRole('button', { name: 'Close' }).click();
  await expect(sheet(page)).toHaveCount(0);
  await modelWrites(page, { cards: PARTS.slice(0, 1) });
  await row.locator('.ac-f').click();
  await row.getByRole('button', { name: 'Rewrite' }).click();
  await expect(suggested(page)).toHaveCount(1);
});

test('without AI there is no Rewrite key', { tag: '@once' }, async ({ page }) => {
  await aiOff(page);
  const stack = await makeStack(page, [LIVER]);
  const { id } = await serverCard(page, stack.id, LIVER.front);
  forgotten(id, 8);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator(`[data-card="${id}"]`);
  await expect(row.locator('.ix-leech')).toBeVisible();
  await row.locator('.ac-f').click();
  await expect(row.getByRole('button', { name: 'Pause card' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Rewrite' })).toHaveCount(0);
});
