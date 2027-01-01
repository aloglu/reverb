import { expect, test } from '@playwright/test';
import { makeStack, serverCards } from './helpers';

test('History shows a change, opens to the old and new text, and undoes it in place', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'What is an LED?', back: 'A small light.' }]);
  const [card] = await serverCards(page, stack.id);
  const after = 'A small light that only lets current through in one direction.';
  expect((await page.request.patch(`/api/cards/${card.id}`, { data: { back: after } })).ok()).toBe(true);
  expect((await page.request.post('/api/study/review', { data: { cardId: card.id, rating: 3 } })).ok()).toBe(true);

  await page.goto('/settings');
  await page.getByRole('button', { name: 'Open History' }).click();
  const dialog = page.getByRole('dialog', { name: 'History' });
  await expect(dialog.getByRole('heading', { name: 'Today' })).toBeVisible();
  const line = dialog.locator('.history-line').filter({ hasText: 'Edited “What is an LED?”' }).first();
  const undo = line.getByRole('button', { name: /^Undo/ });
  const opener = line.locator('button.history-main');
  const closed = await undo.boundingBox();
  await expect(line.getByText(after)).toBeHidden();
  await opener.click();
  await expect(opener).toHaveAttribute('aria-expanded', 'true');
  await expect(line.locator('.history-parts')).toHaveText('BeforeA small light.After' + after);
  await page.waitForTimeout(400);
  // The key stays where it was: it belongs to the line, not to what opens under it.
  const opened = await undo.boundingBox();
  expect(Math.abs(opened!.x - closed!.x)).toBeLessThan(1);
  const row = await line.boundingBox();
  expect(Math.abs(opened!.y - row!.y - (66 - opened!.height) / 2)).toBeLessThan(3);
  await info.attach('open', { body: await page.screenshot(), contentType: 'image/png' });

  await undo.click();
  await expect(line.getByText('Undone')).toBeVisible();
  await expect(undo).toHaveCount(0);
  expect((await serverCards(page, stack.id))[0].back).toBe('A small light.');
  // A study session has nothing to undo. It can open: the other tests study more stacks in the same session.
  const study = dialog.locator('.history-line').filter({ hasText: 'Studied' }).first();
  await expect(study).toBeVisible();
  await expect(study.getByRole('button', { name: /^Undo/ })).toHaveCount(0);
  // Focus stays in the popup after the key is gone.
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});

test('History filters by who made the change', { tag: '@once' }, async ({ page }) => {
  const line = (id: string, connectionId: string, name: string, summary: string, days: number) => ({
    id, connectionId, name, summary, icon: 'add', parts: [], time: Date.now() - days * 86_400_000, undoable: false, undone: false,
  });
  const own = line('1', '', 'You', 'Added “One” to Maths', 0);
  let activity = [own, line('2', 'c', 'Claude', 'Moved 4 cards to Maths', 1), ...Array.from({ length: 60 }, (_, i) => line('m' + i, '', 'You', 'Added ' + (i + 2) + ' cards to Maths', 3))];
  await page.route('**/api/history', (route) => route.fulfill({ json: { activity } }));
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Open History' }).click();
  const dialog = page.getByRole('dialog', { name: 'History' });
  await expect(dialog.getByRole('heading', { level: 3 })).toHaveCount(3);
  await expect(dialog.locator('.history-line')).toHaveCount(50);
  await dialog.getByRole('button', { name: 'Show More' }).click();
  await expect(dialog.locator('.history-line')).toHaveCount(62);
  await dialog.getByRole('radio', { name: 'Assistants' }).click();
  await expect(dialog.locator('.history-line')).toHaveText([/Moved 4 cards to Maths/]);
  // A line without more to show does not open.
  await expect(dialog.locator('button.history-main')).toHaveCount(0);
  await dialog.getByRole('radio', { name: 'You' }).click();
  await expect(dialog.getByText('Moved 4 cards')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();

  // Without assistants there is nothing to choose.
  activity = [own];
  await page.getByRole('button', { name: 'Open History' }).click();
  await expect(dialog.locator('.history-line')).toHaveCount(1);
  await expect(dialog.getByRole('radio')).toHaveCount(0);
});
