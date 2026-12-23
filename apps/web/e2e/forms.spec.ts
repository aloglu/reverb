import { expect, test, type Page } from '@playwright/test';
import { makeStack, studyMenu } from './helpers';

/** The elements whose right edge is past the screen edge. */
async function overflowing(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((els) =>
    els
      .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5)
      .map((el) => el.outerHTML.slice(0, 80)),
  );
}

test('phone: form fields are at least 16px, so iPhone Safari does not zoom in', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'The rule applies to phone widths');
  await makeStack(page, [{ front: 'Zoom check', back: 'b' }]);
  await page.goto('/create');
  await expect(page.locator('#create-front')).toBeVisible();
  const sizes = await page
    .locator('input:not([type=checkbox]):not([type=color]):not([type=file]), textarea, select, [contenteditable]:not([contenteditable=false])')
    .evaluateAll((els) =>
      els
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => ({ el: el.id || el.className, size: parseFloat(getComputedStyle(el).fontSize) })),
    );
  expect(sizes.length).toBeGreaterThan(3);
  expect(sizes.filter((s) => s.size < 16)).toEqual([]);
});

test('Create: a long stack name stays inside the screen', async ({ page }) => {
  const long = `A very long stack name for the picker ${'x'.repeat(40)}`;
  await makeStack(page, [{ front: 'f', back: 'b' }], long);
  await page.goto('/create');
  await expect(page.getByRole('combobox', { name: 'Stack' })).toBeVisible();
  expect(await overflowing(page, 'select, input, textarea, button')).toEqual([]);
});

test('Create: on a fresh page load the picker shows a stack, not "+ New Stack…"', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'f', back: 'b' }]);
  await page.goto('/create');
  const picker = page.getByRole('combobox', { name: 'Stack' });
  await expect(picker).not.toHaveValue('__new__');
  await expect(page.getByLabel('New stack name')).toHaveCount(0);

  // After a save to a stack, the next visit starts at that stack.
  await picker.selectOption(stack.id);
  await page.locator('#create-front').fill('Remember me');
  await page.getByRole('button', { name: 'Add Card' }).click();
  await expect(page.locator('#create-front')).toBeEmpty();
  await expect.poll(async () => (await (await page.request.get(`/api/cards?stackId=${stack.id}`)).json()).cards.length).toBe(2);
  await page.goto('/create');
  await expect(page.getByRole('combobox', { name: 'Stack' })).toHaveValue(stack.id);
});

test('Study edit sheet: a named dialog with the card in it, focus kept inside', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Sheet card', back: 'Sheet back', hint: 'Sheet hint' }]);
  await page.goto(`/study/${stack.slug}`);
  const opener = page.getByRole('button', { name: 'More', exact: true });
  await studyMenu(page, 'Edit Card');

  const dialog = page.getByRole('dialog', { name: 'Edit Card' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(dialog.getByRole('textbox', { name: 'Front' })).toHaveText('Sheet card');
  await expect(dialog.getByRole('textbox', { name: 'Back' })).toHaveText('Sheet back');
  await expect(dialog.getByRole('textbox', { name: 'Hint' })).toHaveValue('Sheet hint');

  // Focus moves into the dialog and Tab does not leave it.
  await expect.poll(() => dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press(i % 3 === 0 ? 'Shift+Tab' : 'Tab');
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }

  // Escape closes it, and focus goes back to the button that opened it.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('checkboxes: theme colour when checked, and a 44px tap area', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Check one', back: 'b' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const box = page.getByRole('checkbox', { name: 'Select Check one' });
  const hit = box.locator('xpath=..');
  const area = (await hit.boundingBox())!;
  expect(area.width).toBeGreaterThanOrEqual(43.9); // 43.9: the phone's pixel ratio rounds the size
  expect(area.height).toBeGreaterThanOrEqual(43.9);

  // A tap near the box, inside the tap area, checks it.
  await page.mouse.click(area.x + 3, area.y + 3);
  await expect(box).toBeChecked();
  const accent = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.color = 'var(--accent)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  // The colour changes with a short transition: wait for it to end.
  await expect.poll(() => box.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(accent);
});

test.describe('small phone, 320px wide', () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test('navigation: every button is inside the screen, also with a 4-digit due count', async ({ page }) => {
    // A four-digit due count makes the badge wider.
    // The daily limit for new cards keeps a test stack at 20 due, so the test sets the count.
    await makeStack(page, [{ front: 'f', back: 'b' }]);
    await page.route('**/api/stacks', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), totalDue: 9999 } });
    });
    // The badge shows away from Today: the Today screen shows the count itself.
    await page.goto('/stats');
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
    await expect(nav).toContainText('999+');
    expect(await overflowing(page, 'nav button, nav span, main button')).toEqual([]);
  });

  test('a long stack name stays inside the screen on the home and stack pages', async ({ page }) => {
    const long = `A very long stack name ${'x'.repeat(50)}`;
    const stack = await makeStack(page, [{ front: 'f', back: 'b' }], long);
    for (const path of ['/', `/stacks/${stack.slug}/edit`]) {
      await page.goto(path);
      await expect(page.getByText(long).first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(320);
      expect(await overflowing(page, 'main button, main h1, nav button'), path).toEqual([]);
    }
  });

  test('Settings: the Account row shows Sign Out in full', async ({ page }) => {
    // A longer name, as real users have: with "Tester" the row fits by chance.
    const status = (await (await page.request.get('/api/auth/status')).json()) as { user: { id: string; displayName: string } };
    const rename = (displayName: string) =>
      page.request.patch(`/api/admin/users/${status.user.id}`, { data: { displayName } });
    expect((await rename('Alexandra Montgomery-Whitfield')).ok()).toBe(true);
    try {
      await checkSignOut(page);
    } finally {
      await rename(status.user.displayName);
    }
  });
});

/** Sign Out is not cut off, and the user name does not run into the buttons. */
async function checkSignOut(page: Page) {
  await page.goto('/settings');
  const signOut = page.getByRole('button', { name: 'Sign Out', exact: true }).first();
  await expect(signOut).toBeVisible();
  const clipped = await signOut.evaluate((el) => {
    const r = el.getBoundingClientRect();
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const p = parent.getBoundingClientRect();
      if (getComputedStyle(parent).overflow !== 'visible' && (r.left < p.left - 0.5 || r.right > p.right + 0.5)) return true;
    }
    return r.right > document.documentElement.clientWidth + 0.5;
  });
  expect(clipped).toBe(false);
  const name = (await page.getByText('Alexandra Montgomery-Whitfield').first().boundingBox())!;
  const add = (await page.getByRole('button', { name: '+ Add Passkey' }).boundingBox())!;
  const overlap = name.x < add.x + add.width && add.x < name.x + name.width && name.y < add.y + add.height && add.y < name.y + name.height;
  expect(overlap).toBe(false);
}

test('New Stack: a closed, unsaved sheet does not keep its name or colour', async ({ page }) => {
  await page.goto('/');
  await page.waitForTimeout(800);
  const nav = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true });
  const open = async () => {
    await nav.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Stack' }).click();
    await expect(page.getByLabel('Name', { exact: true })).toBeVisible();
  };
  await open();
  await page.getByLabel('Name', { exact: true }).fill('Not saved');
  const second = page.getByRole('button', { name: /^Tag color / }).nth(1);
  await second.click();
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await open();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('');
  await expect(second).toHaveAttribute('aria-pressed', 'false');
});
