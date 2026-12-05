import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { cardFront, makeStack, serverCards } from './helpers';

const phoneOnly = (info: { project: { name: string } }) =>
  test.skip(info.project.name !== 'phone', 'The bottom bar is for phones');
const desktopOnly = (info: { project: { name: string } }) =>
  test.skip(info.project.name !== 'desktop', 'The side panels are for wide screens');

function mainNav(page: Page) {
  return page.getByRole('navigation', { name: 'Main' });
}

/** Total cards due, as the server says. */
async function totalDue(page: Page) {
  return ((await (await page.request.get('/api/stacks')).json()) as { totalDue: number }).totalDue;
}

// ---------- Phone: bottom tab bar ----------

test('phone: the bottom bar goes to each screen and marks the current one', async ({ page }, info) => {
  phoneOnly(info);
  await makeStack(page, [{ front: 'Nav card', back: 'x' }]);
  await page.goto('/');
  const nav = mainNav(page);
  await expect(page.locator('header')).toBeHidden();
  await expect(nav.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-current', 'page');

  await nav.getByRole('button', { name: 'Stats' }).click();
  await expect(page).toHaveURL(/\/stats$/);
  await expect(page.getByRole('heading', { name: 'Stats' })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Stats' })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('button', { name: /Today/ })).not.toHaveAttribute('aria-current', 'page');

  await nav.getByRole('button', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(nav.getByRole('button', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');

  await nav.getByRole('button', { name: /Today/ }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
});

test('phone: the Today tab shows the due count away from Today; a session has no bar', async ({ page }, info) => {
  phoneOnly(info);
  await makeStack(page, [{ front: 'Badge card', back: 'x' }]);
  await page.goto('/stats');
  const due = await totalDue(page);
  const todayTab = mainNav(page).getByRole('button', { name: /Today/ });
  await expect(todayTab).toContainText(String(due));

  // On Today the folder shows the count, so the tab does not.
  await todayTab.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(mainNav(page).locator('.bottom-bar-badge')).toHaveCount(0);

  await page.getByRole('button', { name: /^Start review: / }).click();
  await expect(page).toHaveURL(/\/study$/);
  await expect(cardFront(page)).toBeVisible();
  // The session has the whole screen: no tab bar, and its own Back.
  await expect(mainNav(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to Today' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(mainNav(page)).toBeVisible();
});

test('phone: Add opens Create, which has no bar; Back returns', async ({ page }, info) => {
  phoneOnly(info);
  await makeStack(page, [{ front: 'Add card', back: 'x' }]);
  await page.goto('/stats');
  await mainNav(page).getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Cards' }).click();
  await expect(page).toHaveURL(/\/create/);
  await expect(page.locator('#create-front')).toBeVisible();
  await expect(mainNav(page)).toHaveCount(0);
});

test('phone: the bar does not cover the page end or the messages', async ({ page }, info) => {
  phoneOnly(info);
  const stack = await makeStack(page, [{ front: 'Toast card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const barTop = async () => (await mainNav(page).boundingBox())!.y;

  // The batch dock sits above the bar.
  await page.getByRole('checkbox', { name: 'Select Toast card' }).check();
  const dock = page.getByRole('button', { name: /^Delete/ }).last();
  await expect(dock).toBeVisible();
  await expect.poll(async () => (await dock.boundingBox())!.y + (await dock.boundingBox())!.height).toBeLessThanOrEqual(await barTop());
  await page.getByRole('checkbox', { name: 'Select Toast card' }).uncheck();

  // A message (toast) sits above the bar.
  await page.getByText('Toast card').click();
  await page.getByRole('dialog', { name: 'Edit Card' }).getByRole('button', { name: 'Save Changes' }).click();
  const toast = page.getByText('Card updated');
  await expect(toast).toBeVisible();
  const box = (await toast.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(await barTop());
});

// ---------- Home: the Today folder ----------

test('home: the Today folder shows the cards due and studies all stacks', async ({ page }) => {
  await makeStack(page, [{ front: 'Review key card', back: 'x' }]);
  await page.goto('/');
  const due = await totalDue(page);
  const today = page.locator('.pile');
  await expect(today).toHaveAttribute('data-state', 'due');
  await expect(today.locator('.pile-num')).toHaveText(String(due));
  await expect(today.getByText('Start Review')).toBeVisible();
  await page.getByRole('button', { name: new RegExp(`^Start review: ${due} card`) }).click();
  await expect(page).toHaveURL(/\/study$/);
  await expect(cardFront(page)).toBeVisible();
});

test('home: with nothing due, the Today folder is clear and offers Free Practice', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Nothing due', back: 'x' }]);
  const nextDueAt = Date.now() + 3 * 3600_000;
  await page.route('**/api/stacks', async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as { stacks: { dueCount: number }[] };
    await route.fulfill({
      response: res,
      json: {
        ...json,
        totalDue: 0,
        stacks: json.stacks.map((s) => ({ ...s, dueCount: 0 })),
        today: { reviewed: 4, msPerCard: 6000, nextDueAt, limitReached: false },
      },
    });
  });
  await page.goto('/');
  await expect(page.getByText(stack.name)).toBeVisible();
  const today = page.locator('.pile');
  await expect(today).toHaveAttribute('data-state', 'clear');
  await expect(today.locator('.pile-tag')).toHaveText('clear');
  await expect(today).toContainText('All clear');
  await expect(today).toContainText('You reviewed 4 today');
  await expect(today).toContainText('Next card');
  await expect(page.getByRole('button', { name: /^Start review/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'All clear. Practice anyway' }).click();
  await expect(page).toHaveURL(/\/study$/);
  // Free Practice: the answers do not change the schedule.
  await expect(page.getByText('Free Practice').first()).toBeVisible();
});

// ---------- Stack page ----------

test('stack page: Study starts this stack, Add Card opens Create for it', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Stack action card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('button', { name: 'Study 1', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/study/${stack.slug}$`));
  await expect(cardFront(page)).toContainText('Stack action card');

  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('button', { name: 'Add Card', exact: true }).click();
  await expect(page).toHaveURL(/\/create/);
  await expect(page.getByLabel('Stack', { exact: true })).toHaveValue(stack.id);
});

test('stack page: Delete Card asks first, as the other edit windows do', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Keep this card', back: 'x' },
    { front: 'Delete this card', back: 'y' },
  ]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByText('Delete this card').click();
  await page.getByRole('button', { name: 'Delete Card' }).click();
  // The first click only asks, in place of the Save row.
  await expect(page.getByText('Delete this card?')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save Changes' })).toHaveCount(0);
  expect((await serverCards(page, stack.id)).length).toBe(2);
  // Keep goes back without a change.
  await page.getByRole('button', { name: 'Keep', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save Changes' })).toBeVisible();
  expect((await serverCards(page, stack.id)).length).toBe(2);
  await page.getByRole('button', { name: 'Delete Card' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Card deleted')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['Keep this card']);
  await expect(page.getByText('Delete this card', { exact: true })).toHaveCount(0);
});

test('stack page: the ⋯ menu works with the keyboard', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Menu card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const more = page.getByRole('button', { name: 'More stack actions' });
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'More stack actions' });
  await expect(menu).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitem', { name: 'Delete Stack…' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();

  // A click outside closes it.
  await more.click();
  await expect(menu).toBeVisible();
  await page.getByRole('heading', { name: stack.name }).click();
  await expect(menu).toHaveCount(0);
});

test('stack page: Delete Stack from the menu asks first', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Doomed card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('button', { name: 'More stack actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete Stack…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete Stack' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /Delete/ }).last().click();
  await expect(page).toHaveURL(/\/$/);
  const list = (await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string }[] };
  expect(list.stacks.some((s) => s.id === stack.id)).toBe(false);
});

test('stack page: export, then import the file into another stack', async ({ page }, info) => {
  desktopOnly(info); // Phones share the file instead of a download.
  const from = await makeStack(page, [{ front: 'Round trip', back: 'there and back' }]);
  const to = await makeStack(page, [{ front: 'Already here', back: 'x' }]);
  await page.goto(`/stacks/${from.slug}/edit`);
  await page.getByRole('button', { name: 'More stack actions' }).click();
  const downloadP = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Export as JSON' }).click();
  const download = await downloadP;
  const file = await download.path();
  const content = await readFile(file!);

  await page.goto(`/stacks/${to.slug}/edit`);
  await page.locator('input[aria-label="Import file"]').setInputFiles({ name: 'cards.json', mimeType: 'application/json', buffer: content });
  await expect(page.getByText('Imported 1 card')).toBeVisible();
  await expect(page.getByText('Round trip')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, to.id)).length).toBe(2);
});

test('Help: JSON and CSV transfer points to the stack menu', async ({ page }) => {
  await page.goto('/help');
  await expect(page.locator('#help-backups').getByText(/use the menu beside Add Card/)).toBeVisible();
});

test('desktop: a card opens in a panel beside the list, not over it', async ({ page }, info) => {
  desktopOnly(info);
  const stack = await makeStack(page, [
    { front: 'Panel one', back: 'a' },
    { front: 'Panel two', back: 'b' },
  ]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByText('Panel one').click();
  const panel = page.getByRole('region', { name: 'Edit Card' });
  await expect(panel).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('#index-front')).toHaveValue('Panel one');

  // The list stays usable: a click on another card shows it in the panel.
  const listBox = (await page.getByText('Panel two').boundingBox())!;
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox.x).toBeGreaterThan(listBox.x + listBox.width);
  await page.getByText('Panel two').click();
  await expect(page.locator('#index-front')).toHaveValue('Panel two');

  await page.locator('#index-back').fill('b, changed');
  await panel.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByText('Card updated')).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect.poll(async () => (await serverCards(page, stack.id)).find((c) => c.front === 'Panel two')?.back).toBe('b, changed');
});

test('phone: a card opens in a sheet', async ({ page }, info) => {
  phoneOnly(info);
  const stack = await makeStack(page, [{ front: 'Sheet card', back: 'a' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByText('Sheet card').click();
  await expect(page.getByRole('dialog', { name: 'Edit Card' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Edit Card' })).toHaveCount(0);
});

// ---------- Create: live preview ----------

test('desktop: Create shows a live preview that follows the field in use', async ({ page }, info) => {
  desktopOnly(info);
  await makeStack(page, [{ front: 'x', back: 'y' }]);
  await page.goto('/create');
  const preview = page.getByRole('complementary', { name: 'Card preview' });
  await expect(preview).toBeVisible();
  await expect(preview.locator('.card-front')).toContainText('Your card');

  await page.locator('#create-front').fill('The {{heart}} pumps blood');
  // Front side: the hidden word is a blank, as in study.
  await expect(preview.locator('.card-front .cloze-slot')).toHaveCount(1);
  await expect(preview.locator('.card-front')).not.toContainText('heart');

  await page.locator('#create-back').fill('Circulation');
  await expect(preview.locator('.card-flipper')).toHaveClass(/flipped/);
  await expect(preview.locator('.card-back')).toContainText('heart');
  await expect(preview.locator('.card-back')).toContainText('Circulation');

  // The Front switch turns it back.
  await preview.getByRole('button', { name: 'Front', exact: true }).click();
  await expect(preview.locator('.card-flipper')).not.toHaveClass(/flipped/);
});

test('phone: Create has no preview (the form needs the space)', async ({ page }, info) => {
  phoneOnly(info);
  await makeStack(page, [{ front: 'x', back: 'y' }]);
  await page.goto('/create');
  await expect(page.locator('#create-front')).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Card preview' })).toHaveCount(0);
});

// ---------- Page widths ----------

test('desktop: wide pages line up with the header', async ({ page }, info) => {
  desktopOnly(info);
  const stack = await makeStack(page, [{ front: 'Width card', back: 'x' }]);
  const headerLeft = async () => (await page.locator('header').boundingBox())!.x;
  for (const path of ['/', '/stats', `/stacks/${stack.slug}/edit`, '/create']) {
    await page.goto(path);
    const section = page.locator('main section').first();
    await expect(section).toBeVisible();
    await expect.poll(async () => Math.round((await section.boundingBox())!.x), { message: path }).toBe(Math.round(await headerLeft()));
    await expect.poll(async () => Math.round((await section.boundingBox())!.width), { message: path }).toBe(
      Math.round((await page.locator('header').boundingBox())!.width),
    );
  }
});

test('desktop: no bottom bar and no phone Back button; the header serves', async ({ page }, info) => {
  desktopOnly(info);
  const stack = await makeStack(page, [{ front: 'Desktop nav', back: 'x' }]);
  await page.goto('/');
  await expect(page.locator('header')).toBeVisible();
  await expect(page.locator('.bottom-bar')).toBeHidden();
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back to Today' })).toBeHidden();
});

test('phone: at the end of a long page, the last control is above the bar', async ({ page }, info) => {
  phoneOnly(info);
  await page.goto('/settings');
  const last = page.locator('main button:visible').last();
  await expect(last).toBeVisible();
  // Parts of Settings load later and make the page longer: scroll to the end on each try.
  await expect
    .poll(async () => {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const b = (await last.boundingBox())!;
      return b.y + b.height <= (await mainNav(page).boundingBox())!.y;
    })
    .toBe(true);
});

test('phone: the bar steps aside while the keyboard is open', async ({ page }, info) => {
  phoneOnly(info);
  const stack = await makeStack(page, [{ front: 'Keyboard card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const nav = mainNav(page);
  await expect(nav).toHaveAttribute('data-hidden', 'false');
  await page.getByPlaceholder(/Search/).tap();
  await expect(nav).toHaveAttribute('data-hidden', 'true');
  // A checkbox is not a text field: the bar comes back.
  await page.getByRole('checkbox', { name: 'Select Keyboard card' }).tap();
  await expect(nav).toHaveAttribute('data-hidden', 'false');
});

test('desktop: a batch action on the open card closes the panel, so Save cannot undo it', async ({ page }, info) => {
  desktopOnly(info);
  const stack = await makeStack(page, [{ front: 'Batch open card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByText('Batch open card').click();
  const panel = page.getByRole('region', { name: 'Edit Card' });
  await expect(panel).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select Batch open card' }).check();
  await page.getByRole('button', { name: /^Delete/ }).last().click();
  await page.getByRole('dialog', { name: 'Delete Cards' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Updated 1 card')).toBeVisible();
  await expect(panel).toHaveCount(0);
});

test('the Add key opens a stack of Cards and Stack, and closes it the way it opened', async ({ page }) => {
  await makeStack(page, [{ front: 'Add menu', back: 'x' }]);
  await page.goto('/stats');
  const add = mainNav(page).getByRole('button', { name: 'Add', exact: true });
  await add.click();
  await expect(add).toHaveAttribute('aria-expanded', 'true');
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText(['Cards', 'Stack']);
  // Escape folds the menu back: it stays for its exit, then leaves.
  // The exit is short, so a page observer records the classes the menu takes.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __menuClasses: string[] }).__menuClasses = seen;
    new MutationObserver(() => {
      const el = document.querySelector('[role=menu]');
      if (el) seen.push(el.className);
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  const classes = await page.evaluate(() => (window as unknown as { __menuClasses: string[] }).__menuClasses);
  expect(classes.some((c) => c.includes('add-stack-out'))).toBe(true);
  await expect(add).toBeFocused();
  // Stack opens the New Stack sheet.
  await add.click();
  await page.getByRole('menuitem', { name: 'Stack' }).click();
  await expect(page.getByRole('dialog', { name: 'New Stack' })).toBeVisible();
  // Home has no separate New Stack key any more.
  await page.keyboard.press('Escape');
  await page.goto('/');
  await expect(page.locator('main').getByRole('button', { name: 'New Stack' })).toHaveCount(0);
});

test('confirmations leave with an exit, not at once', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Exit check', back: 'x' }]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('button', { name: /Exit check/ }).click();
  await page.getByRole('button', { name: 'Delete Card' }).click();
  await expect(page.getByText('Delete this card?')).toBeVisible();
  await page.getByRole('button', { name: 'Keep' }).click();
  // The question plays its exit first (Swap), then the buttons come back.
  await expect(page.locator('.swap-layer[data-leaving]', { hasText: 'Delete this card?' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Delete Card' })).toBeVisible();
  await expect(page.getByText('Delete this card?')).toHaveCount(0);
});
