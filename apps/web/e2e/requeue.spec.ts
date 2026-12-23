import { expect, test, type Page } from '@playwright/test';
import { cardFront, makeStack } from './helpers';

/** Flip the top card and answer it with a key: 1 Again, 2 Hard, 3 Good, 4 Easy. */
async function answer(page: Page, front: string, key: '1' | '2' | '3' | '4') {
  await expect(cardFront(page)).toContainText(front);
  await page.keyboard.press('Space');
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await page.keyboard.press(key);
}

async function setLearnAhead(page: Page, minutes: number) {
  const res = await page.request.patch('/api/me/preferences', { data: { learnAheadMinutes: minutes } });
  expect(res.ok()).toBe(true);
}

test('Again: the card comes back after the other cards, then Easy ends the session', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Requeue one', back: '1' },
    { front: 'Requeue two', back: '2' },
    { front: 'Requeue three', back: '3' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Requeue');
  // Cards made in the same millisecond have no fixed order: follow the screen.
  const first = (await cardFront(page).textContent())!.match(/Requeue \w+/)![0];

  await answer(page, first, '1');
  // It waits for its 1-minute step while other cards are left; the count shows it.
  await expect(page.getByText('1 / 4')).toBeVisible();
  let previous = first;
  for (let i = 0; i < 2; i++) {
    // Wait until the answered card has left the screen.
    await expect(cardFront(page)).not.toContainText(previous);
    previous = (await cardFront(page).textContent())!.match(/Requeue \w+/)![0];
    expect(previous).not.toBe(first);
    await answer(page, previous, '4');
  }
  await expect(cardFront(page)).not.toContainText(previous);
  // Nothing else is left and the step ends within the learn ahead limit (20 min): shown early.
  await answer(page, first, '4');
  await expect(page.getByText('Session complete')).toBeVisible();
  await expect(page.getByText('4 answers in 1 min')).toBeVisible();
  await expect(page.getByTestId('waiting-note')).toHaveCount(0);
});

test('a waiting card that becomes due goes in front of the next card', { tag: '@once' }, async ({ page }) => {
  await page.clock.install();
  const stack = await makeStack(page, [
    { front: 'Due card one', back: '1' },
    { front: 'Due card two', back: '2' },
    { front: 'Due card three', back: '3' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Due card');
  const first = (await cardFront(page).textContent())!.match(/Due card \w+/)![0];
  await answer(page, first, '1');
  await expect(cardFront(page)).not.toContainText(first);
  const second = (await cardFront(page).textContent())!.match(/Due card \w+/)![0];

  // The 1-minute step ends while the user looks at the second card.
  await page.clock.fastForward('01:05');
  await answer(page, second, '4');
  await expect(cardFront(page)).not.toContainText(second);
  await expect(cardFront(page)).toContainText(first);
  await expect(page.getByText('2 / 4')).toBeVisible();
});

test('Good on a new card: its 10-minute step also comes back in the session', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Ten minute step', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await answer(page, 'Ten minute step', '3');
  await expect(cardFront(page)).toContainText('Ten minute step');
  await expect(page.getByText('1 / 2')).toBeVisible();
  // The rating keys show the intervals for the card's new step.
  await page.keyboard.press('Space');
  await expect(page.locator('.r-key', { hasText: 'Good' })).toContainText(/in \d+d/);
});

test('undo of Again removes the repeat', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Undo repeat', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await answer(page, 'Undo repeat', '1');
  await expect(page.getByText('1 / 2')).toBeVisible();
  // Wait until the repeat is on screen (the front side, not flipped), so it is in the queue.
  await expect(page.locator('.card-flipper.flipped')).toHaveCount(0);
  await expect(cardFront(page)).toContainText('Undo repeat');

  await page.keyboard.press('z');
  await expect(page.getByText('0 / 1')).toBeVisible();
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();
  await expect(page.getByText('1 answer in 1 min')).toBeVisible();
});

test('learn ahead limit 0: the card waits for its step, and the session says when it comes back', { tag: '@once' }, async ({ page }) => {
  await page.clock.install();
  await setLearnAhead(page, 0);
  try {
    const stack = await makeStack(page, [{ front: 'Waits a minute', back: 'x' }]);
    await page.goto(`/study/${stack.slug}`);
    await answer(page, 'Waits a minute', '1');
    await expect(page.getByText('Session complete')).toBeVisible();
    await expect(page.getByTestId('waiting-note')).toContainText('1 card comes back in 1 min');

    // After the step, the card comes back without a reload.
    await page.clock.fastForward('01:05');
    await expect(cardFront(page)).toContainText('Waits a minute');
  } finally {
    await setLearnAhead(page, 20);
  }
});

test('Keep Going: after one stack, study the cards due in the other stacks', { tag: '@once' }, async ({ page }) => {
  const done = await makeStack(page, [{ front: 'Only card here', back: 'x' }]);
  await makeStack(page, [{ front: 'Due elsewhere', back: 'y' }]);
  await page.goto(`/study/${done.slug}`);
  await answer(page, 'Only card here', '4');
  await expect(page.getByText('Session complete')).toBeVisible();

  const keepGoing = page.getByRole('button', { name: /Keep Going · \d+ due in all stacks/ });
  await expect(keepGoing).toBeVisible();
  await keepGoing.click();
  await expect(page).toHaveURL(/\/study$/);
  await expect(cardFront(page)).toBeVisible();
});

test('Settings: the learn ahead limit is saved', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const field = page.getByLabel('Learn Ahead');
  await expect(field).toHaveValue('20');
  try {
    await field.fill('5');
    await field.press('Enter');
    await expect
      .poll(async () => ((await (await page.request.get('/api/auth/status')).json()) as any).user.preferences.learnAheadMinutes)
      .toBe(5);
  } finally {
    await setLearnAhead(page, 20);
  }
});
