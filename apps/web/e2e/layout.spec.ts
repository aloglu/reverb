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

  // A message (toast) sits above the bar.
  await page.getByRole('toolbar', { name: 'Selected cards' }).getByRole('button', { name: 'Pause' }).click();
  const toast = page.getByText('Paused 1 card');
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

test('stack page: Delete asks first, in place of the row keys', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Keep this card', back: 'x' },
    { front: 'Delete this card', back: 'y' },
  ]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator('[data-card]', { hasText: 'Delete this card' });
  await row.getByText('Delete this card').click();
  await row.getByRole('button', { name: 'Delete card' }).click();
  // The first click only asks: the question takes the place of the keys.
  await expect(row.getByText('Delete this card?')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Pause card' })).toHaveCount(0);
  expect((await serverCards(page, stack.id)).length).toBe(2);
  // Cancel goes back without a change.
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Pause card' })).toBeVisible();
  expect((await serverCards(page, stack.id)).length).toBe(2);
  await row.getByRole('button', { name: 'Delete card' }).click();
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Card deleted')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['Keep this card']);
  await expect(page.locator('[data-card]', { hasText: 'Delete this card' })).toHaveCount(0);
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

test('stack page: a card changes in its own row, with no window, and saves on its own', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Row one', back: 'a' },
    { front: 'Row two', back: 'b' },
  ]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator('[data-card]', { hasText: 'Row two' });
  await row.getByText('b', { exact: true }).click();
  await expect(row).toHaveClass(/\bfocus\b/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Edit Card' })).toHaveCount(0);
  await page.keyboard.press('End');
  await page.keyboard.type(', changed');
  // A short pause in typing saves it, and the row says so where its due tag is.
  await expect(row.getByText('Saved')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).find((c) => c.front === 'Row two')?.back).toBe('b, changed');
  // Another row opens; the first one closes.
  await page.locator('[data-card]', { hasText: 'Row one' }).getByText('Row one').click();
  await expect(row).not.toHaveClass(/\bfocus\b/);
});

test('stack page: a front left empty is not saved; the old front comes back', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Never empty', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  // The row is found by its place: its words change during the test.
  const front = page.locator('[data-card]').first().getByRole('textbox', { name: 'Front' });
  await front.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Delete');
  await expect(front).toHaveText('');
  await page.keyboard.press('Escape');
  await expect(page.getByText('The front was empty, so the card kept its old front.')).toBeVisible();
  await expect(front).toHaveText('Never empty');
  expect((await serverCards(page, stack.id))[0].front).toBe('Never empty');
});

test('stack page: Pause in a row is an icon key that stays pressed', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Pause me', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator('[data-card]', { hasText: 'Pause me' });
  await row.getByText('Pause me').click();
  const pause = row.getByRole('button', { name: 'Pause card' });
  await expect(pause).toHaveText('');
  await pause.click();
  await expect(pause).toHaveAttribute('aria-pressed', 'true');
  await expect(row.getByText('paused', { exact: true })).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id))[0].suspended).toBe(true);
  // The keys in the row have one gap between every two of them.
  const gaps = await row.locator('.ac-rk').evaluate((rk) => {
    const keys = Array.from(rk.querySelectorAll('button'));
    return keys.slice(1).map((k, i) => {
      const prev = keys[i].getBoundingClientRect();
      return Math.round(k.getBoundingClientRect().left - prev.right);
    });
  });
  expect(gaps.filter((g) => g < 20)).toEqual([6, 6, 6]);
});

// ---------- Add Cards: one column ----------

test('desktop: Add Cards is one column, with the card at study size in the middle', async ({ page }, info) => {
  desktopOnly(info);
  await makeStack(page, [{ front: 'x', back: 'y' }]);
  await page.goto('/create');
  const card = page.locator('.ac-stage');
  await expect(card).toBeVisible();
  const box = (await card.boundingBox())!;
  // Centred under the header (the page keeps room for a scroll bar, so not the window's centre).
  const header = (await page.locator('header').boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(600);
  expect(Math.abs(box.x + box.width / 2 - (header.x + header.width / 2))).toBeLessThan(2);
  // The screen is no taller than the window: nothing to scroll.
  // (Polled: while the page rises in, its motion adds a few pixels.)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
  await expect(page.getByRole('complementary', { name: 'Card preview' })).toHaveCount(0);
});

// ---------- Page widths ----------

test('desktop: wide pages line up with the header', async ({ page }, info) => {
  desktopOnly(info);
  const stack = await makeStack(page, [{ front: 'Width card', back: 'x' }]);
  const headerLeft = async () => (await page.locator('header').boundingBox())!.x;
  // Add Cards is a one-column view of its own (600px), so it is not in this list.
  for (const path of ['/', '/stats', `/stacks/${stack.slug}/edit`]) {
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

test('phone: the bar stays visible when using fields and dropdowns', async ({ page }, info) => {
  phoneOnly(info);
  const stack = await makeStack(page, [{ front: 'Keyboard card', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const nav = mainNav(page);
  const inViewport = async () => {
    const box = await nav.boundingBox();
    const vp = page.viewportSize()!;
    return !!box && box.y >= 0 && box.y + box.height <= vp.height + 1;
  };
  await expect.poll(inViewport).toBe(true);
  expect(await nav.evaluate((el) => el.parentElement === document.body)).toBe(true);

  await page.getByPlaceholder(/Search/).tap();
  await expect.poll(inViewport).toBe(true);

  await page.goto('/settings');
  await page.getByLabel('Appearance').focus();
  await expect.poll(inViewport).toBe(true);

  // Closing an inline rename input keeps the bar visible.
  await page.locator('#settings-account').getByRole('button', { name: /Rename/i }).first().click();
  await page.keyboard.press('Escape');
  await expect.poll(inViewport).toBe(true);
});

test('stack page: a batch action saves the open row first', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Open row', back: 'x' },
    { front: 'Other row', back: 'y' },
  ]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator('[data-card]', { hasText: 'Open row' });
  await row.getByText('Open row').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' typed');
  await page.getByRole('checkbox', { name: 'Select Other row' }).check();
  await page.getByRole('toolbar', { name: 'Selected cards' }).getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('Paused 1 card')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => `${c.front}|${c.suspended}`).sort()).toEqual([
    'Open row typed|false',
    'Other row|true',
  ]);
});

test('stack page: batch Move has an Undo; batch Delete asks in the bar', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Batch one', back: 'x' },
    { front: 'Batch two', back: 'y' },
  ]);
  const other = await makeStack(page, [{ front: 'Elsewhere', back: 'z' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const bar = page.getByRole('toolbar', { name: 'Selected cards' });
  await page.getByRole('checkbox', { name: 'Select Batch one' }).check();
  // The count shows once: in the list header, not in the bar.
  await expect(page.getByText('1 of 2 selected')).toBeVisible();
  await expect(bar).not.toContainText('selected');

  await bar.getByRole('button', { name: 'Move' }).click();
  await page.getByRole('menu', { name: 'Move to stack' }).getByRole('menuitem', { name: other.name }).click();
  await expect(page.getByText(`Moved 1 card to ${other.name}`)).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['Batch two']);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front).sort()).toEqual(['Batch one', 'Batch two']);
  await expect(page.locator('[data-card]', { hasText: 'Batch one' })).toBeVisible();

  await page.getByRole('checkbox', { name: 'Select Batch two' }).check();
  await bar.getByRole('button', { name: 'Delete' }).click();
  await expect(bar.getByText('Delete 1 card?')).toBeVisible();
  expect((await serverCards(page, stack.id)).length).toBe(2);
  await bar.getByRole('button', { name: 'Cancel' }).click();
  await bar.getByRole('button', { name: 'Delete' }).click();
  await bar.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Deleted 1 card')).toBeVisible();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['Batch one']);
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
  await page.getByText('Exit check').click();
  await page.getByRole('button', { name: 'Delete card' }).click();
  await expect(page.getByText('Delete this card?')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  // The question plays its exit first (Swap), then the keys come back.
  await expect(page.locator('.swap-layer[data-leaving]', { hasText: 'Delete this card?' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Delete card' })).toBeVisible();
  await expect(page.getByText('Delete this card?')).toHaveCount(0);
});

test('toasts stay above an open modal on phone and desktop', async ({ page }) => {
  await page.goto('/settings');
  await page.locator('#settings-members').getByRole('button', { name: 'Edit' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Edit Member' });
  await expect(dialog).toBeVisible();

  const shared = dialog.getByRole('switch', { name: 'Server Shared Key' });
  if ((await shared.getAttribute('aria-checked')) !== 'true') await shared.click();
  await dialog.locator('#member-tokens').fill('200000000');
  await dialog.getByRole('button', { name: 'Save Changes' }).click();

  const toast = page.locator('.toast-pill');
  await expect(toast).toContainText('Enter a token limit from 0 to 100,000,000');
  await expect(toast).toHaveAttribute('data-state', 'open');

  const stacking = await page.evaluate(() => {
    const t = document.querySelector('.toast-pill');
    const s = document.querySelector('.sheet-backdrop');
    if (!t || !s) return null;
    return {
      toastParentIsBody: t.parentElement === document.body,
      toastZ: Number(getComputedStyle(t).zIndex),
      sheetZ: Number(getComputedStyle(s).zIndex),
    };
  });
  expect(stacking).not.toBeNull();
  expect(stacking!.toastParentIsBody).toBe(true);
  expect(stacking!.toastZ).toBeGreaterThan(stacking!.sheetZ);
});

test('opening a sheet locks background scroll and restores scroll position on close', async ({ page }) => {
  await page.goto('/settings');
  await expect(page.locator('#settings-members')).toBeVisible();
  await expect(page.locator('.screen-layer-clip')).toHaveCount(0);
  const editBtn = page.locator('#settings-members').getByRole('button', { name: 'Edit' }).first();
  await editBtn.scrollIntoViewIfNeeded();
  const beforeY = await page.evaluate(() => window.scrollY);
  expect(beforeY).toBeGreaterThan(200);

  await editBtn.click();
  const dialog = page.getByRole('dialog', { name: 'Edit Member' });
  await expect(dialog).toBeVisible();

  const locked = await page.evaluate(() => ({
    bodyPosition: document.body.style.position,
    bodyOverflow: document.body.style.overflow,
    htmlOverflow: document.documentElement.style.overflow,
  }));
  expect(locked.bodyPosition).toBe('fixed');
  expect(locked.bodyOverflow).toBe('hidden');
  expect(locked.htmlOverflow).toBe('hidden');

  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  const afterY = await page.evaluate(() => window.scrollY);
  expect(Math.abs(afterY - beforeY)).toBeLessThanOrEqual(2);
});

test('landscape guard shows on short phone landscape viewports and stays hidden on tablet and desktop', async ({ page }, info) => {
  await page.goto('/');
  const guard = page.locator('.landscape-guard');
  await expect(guard).toBeHidden();

  if (info.project.name === 'phone') {
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(guard).toBeVisible();
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(guard).toBeHidden();
  }
});

test('Stats opens immediately from cache on revisit', async ({ page }, info) => {
  await page.goto('/');
  const nav = info.project.name === 'phone' ? page.locator('nav.bottom-bar') : page.locator('header nav');
  await nav.getByRole('button', { name: 'Stats' }).click();
  await expect(page.getByText('7-Day Forecast')).toBeVisible();

  const todayBtn = nav.getByRole('button', { name: /Today/ });
  await todayBtn.click();
  await expect(todayBtn).toHaveAttribute('aria-current', 'page');

  await nav.getByRole('button', { name: 'Stats' }).click();
  await expect(page.getByText('Loading stats…')).toHaveCount(0);
  await expect(page.getByText('7-Day Forecast')).toBeVisible();
});

test('Today, Stats, and Settings headings share the same 28px size', async ({ page }) => {
  await makeStack(page, [{ front: 'Heading check', back: 'x' }]);
  const sizes: number[] = [];
  for (const [url, name] of [
    ['/', 'Today'],
    ['/stats', 'Stats'],
    ['/settings', 'Settings'],
  ] as const) {
    await page.goto(url);
    const h1 = page.getByRole('heading', { name, level: 1 });
    await expect(h1).toBeVisible();
    sizes.push(await h1.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)));
  }
  expect(sizes).toEqual([28, 28, 28]);
});

test('Settings labels stay on one line on a 375px phone and backup rows stack vertically', async ({ page }, info) => {
  if (info.project.name !== 'phone') test.skip();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/settings');
  await expect(page.locator('#settings-data')).toBeVisible();

  for (const label of ['Recall Mode', 'Auto Backups', 'New per Day', 'Daily Reviews', 'Retention', 'Max Interval', 'Learn Ahead', 'Reduce Motion']) {
    const el = page.locator('#settings-preferences, #settings-study, #settings-data').getByText(label, { exact: true }).first();
    await expect(el).toBeVisible();
    const box = (await el.boundingBox())!;
    expect(box.height, `${label} must fit on one line`).toBeLessThanOrEqual(24);
  }

  // Ensure at least one backup exists and verify its date/time and details stack vertically.
  const data = page.locator('#settings-data');
  if ((await data.locator('.item-list .item-row').count()) === 0) {
    await data.getByRole('button', { name: 'Export Backup' }).click();
    await expect(data.locator('.item-list .item-row').first()).toBeVisible();
  }
  const row = data.locator('.item-list .item-row').first();
  const titleBox = (await row.locator('.item-title').boundingBox())!;
  const detailBox = (await row.locator('.item-detail').boundingBox())!;
  expect(detailBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 1);
});

test('desktop Settings sidebar marks Preferences immediately when opening from Today', async ({ page }, info) => {
  if (info.project.name !== 'desktop') test.skip();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await page.locator('header nav').getByRole('button', { name: 'Settings' }).click();
  const nav = page.locator('nav.settings-nav');
  await expect(nav).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Preferences' })).toHaveAttribute('aria-current', 'location');
  await expect(nav.getByRole('link', { name: 'AI' })).not.toHaveAttribute('aria-current', 'location');
});

test('Add Cards stack dropdown aligns stack name and card count vertically', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Align', back: 'x' }]);
  await page.goto('/create');
  await page.getByRole('combobox', { name: 'Stack' }).selectOption(stack.id);
  const nm = page.locator('select.dd-stack .dd-val .dd-nm');
  const ct = page.locator('select.dd-stack .dd-val .dd-ct');
  if ((await nm.count()) === 0) test.skip();
  await expect(nm).toBeVisible();
  // The browser copies the chosen option into the key again when the options change,
  // so for a moment the text may not be there: measure until both parts are.
  await expect(async () => {
    const [nmBox, ctBox] = await Promise.all([nm.boundingBox({ timeout: 500 }), ct.boundingBox({ timeout: 500 })]);
    expect(nmBox && ctBox, 'both parts are there').toBeTruthy();
    expect(Math.abs(nmBox!.y + nmBox!.height / 2 - (ctBox!.y + ctBox!.height / 2))).toBeLessThanOrEqual(2.5);
  }).toPass({ timeout: 5_000 });
});
