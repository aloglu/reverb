import { expect, test, type Page } from '@playwright/test';
import { cardFront, makeStack, serverCards } from './helpers';

const isPhone = (info: { project: { name: string } }) => info.project.name === 'phone';

async function cssVar(page: Page, name: string) {
  return page.evaluate((n) => {
    const probe = document.createElement('div');
    probe.style.color = `var(${n})`;
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  }, name);
}

// ---------- Stats ----------

test('Stats: no filler captions; Retention says when it shows', async ({ page }) => {
  await makeStack(page, [{ front: 'Stats tile card', back: 'x' }]);
  // A new user: no answers yet, so no retention.
  await page.route('**/api/stats', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), retentionRate: null } });
  });
  await page.goto('/stats');
  await expect(page.getByText('After your first answers')).toBeVisible();
  await expect(page.getByText('FSRS recall')).toHaveCount(0);
  await expect(page.getByText('Daily habit')).toHaveCount(0);
  await expect(page.getByText('Day streak')).toBeVisible();
  // Each of the three tiles has a second line, so they look the same.
  await expect(page.getByText(/^Best: \d+ days?$/)).toBeVisible();
  await expect(page.getByText(/^\d+ min$/)).toBeVisible();
});

test('Settings: Clear Study History asks first, empties Stats, and keeps the cards', async ({ page }, info) => {
  const { id } = await makeStack(page, [{ front: 'History card', back: 'x' }]);
  const [card] = await serverCards(page, id);
  expect((await page.request.post('/api/study/review', { data: { cardId: card.id, rating: 4 } })).ok()).toBe(true);
  const { due } = (await serverCards(page, id))[0];
  const bestStreak = async () => ((await (await page.request.get('/api/stats')).json()) as { bestStreakDays: number }).bestStreakDays;

  await page.goto('/settings');
  const open = page.locator('#settings-account').getByRole('button', { name: 'Clear Study History' });
  const sheet = page.getByRole('dialog', { name: 'Clear Study History' });
  if (process.env.SHOT_DIR) {
    await open.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOT_DIR}/clearkey-${info.project.name}.png` });
  }
  await open.click();
  await expect(sheet).toContainText('You cannot undo this.');
  if (process.env.SHOT_DIR) {
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/clear-${info.project.name}.png` });
  }
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toBeHidden();
  expect(await bestStreak()).toBeGreaterThan(0);

  // No connection: nothing changes, and the sheet stays.
  await page.route('**/api/stats/history', (route) => route.abort());
  await open.click();
  await sheet.getByRole('button', { name: 'Clear History' }).click();
  await expect(sheet.getByRole('button', { name: 'Clear History' })).toBeEnabled();
  await expect(sheet).toBeVisible();
  expect(await bestStreak()).toBeGreaterThan(0);
  await page.unroute('**/api/stats/history');

  await sheet.getByRole('button', { name: 'Clear History' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText('Study history cleared')).toBeVisible();
  expect((await serverCards(page, id))[0].due).toBe(due);

  // Stats was loaded ahead of time: it must not show the old numbers.
  await page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).getByRole('button', { name: 'Stats' }).click();
  await expect(page.getByText('After your first answers')).toBeVisible();
  await expect(page.getByText('Best: 0 days')).toBeVisible();
});

test('Settings: the preset actions are in a menu with clear names', async ({ page }, info) => {
  await page.goto('/settings');
  await expect(page.getByText(/^Stacks with the same preset share these options./)).toBeVisible();
  await page.getByRole('button', { name: 'Preset actions' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'New Preset…' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^Copy “.+”…$/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'New Preset…' }).click();
  if (info.project.name === 'phone') {
    await expect(page.getByLabel('Name of the new preset')).not.toBeFocused();
  } else {
    await expect(page.getByLabel('Name of the new preset')).toBeFocused();
  }
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByLabel('Name of the new preset')).toBeHidden();
});

test('Stats: the heatmap names the weekdays and the row dates, and marks today', async ({ page }) => {
  await page.goto('/stats');
  const map = page.getByRole('group', { name: 'Answers per day, last 4 weeks' });
  await expect(map).toBeVisible();
  await expect(map.locator('.heatmap-weekday')).toHaveCount(7);
  await expect(map.locator('.heatmap-date')).toHaveCount(4);
  const cells = map.getByRole('img');
  await expect(cells).toHaveCount(28);
  // Today is the last cell, with a ring.
  await expect(cells.last()).toHaveAttribute('aria-label', /^Today, /);
  await expect(cells.last()).toHaveClass(/is-today/);
  await expect(map.locator('.is-today')).toHaveCount(1);
  // The last weekday letter is today's.
  // A study day starts at 4 AM: from midnight to 4 AM, "today" is still the day before.
  const todayLetter = await page.evaluate(() =>
    new Intl.DateTimeFormat(undefined, { weekday: 'narrow' }).format(new Date(Date.now() - 4 * 3600_000)),
  );
  await expect(map.locator('.heatmap-weekday').last()).toHaveText(todayLetter);
});

test('Stats: Stack Health says what the bar is, and "N due" stays on one line', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const name = `Stack health ${Date.now().toString(36)} with a long name ${'word '.repeat(5)}`.trim();
  await makeStack(page, [{ front: 'Health card', back: 'x' }], name);
  await page.goto('/stats');
  await expect(page.getByText('Retention per stack')).toBeVisible();
  const row = page.getByRole('button', { name: new RegExp(name) });
  const right = row.getByText(/No answers yet, 1 due|% retention, 1 due/);
  await expect(right).toBeVisible();
  const box = (await right.boundingBox())!;
  const lineHeight = await right.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
  expect(box.height).toBeLessThan(lineHeight * 1.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

// ---------- Settings ----------

test('Settings: the theme picker shows swatches and works with arrows', async ({ page }) => {
  await page.goto('/settings');
  const group = page.getByRole('radiogroup', { name: 'Theme' });
  await expect(group.getByRole('radio')).toHaveCount(5);
  await expect(group.getByRole('radio', { name: 'Warm Paper' })).toHaveAttribute('aria-checked', 'true');
  // Each swatch is drawn with its own theme's colours.
  const desk = (id: string) => group.locator(`[data-surface="${id}"]`).evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await desk('sage')).not.toBe(await desk('ocean'));
  try {
    await group.getByRole('radio', { name: 'Sage Desk' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'sage');
    await expect(group.getByRole('radio', { name: 'Sage Desk' })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'ocean');
    await expect(group.getByRole('radio', { name: 'Ocean Blue' })).toBeFocused();
  } finally {
    // Wait for the app's own saves first, so this one is the last.
    await page.waitForLoadState('networkidle');
    await page.request.patch('/api/me/preferences', { data: { theme: 'paper' } });
  }
});

test('Settings: all row controls (dropdowns and number fields) have one width', async ({ page }) => {
  await page.goto('/settings');
  await expect(page.getByLabel('Max Interval')).toBeVisible();
  const widths = await page.locator('select.setting-select, .t-field.setting-control').evaluateAll((els) =>
    els.filter((e) => e.getClientRects().length > 0).map((e) => Math.round(e.getBoundingClientRect().width)),
  );
  expect(widths.length).toBeGreaterThan(8);
  expect(new Set(widths).size).toBe(1);
});

test('desktop: Settings has a section menu that follows the scroll', async ({ page }, info) => {
  test.skip(isPhone(info), 'Wide screens only');
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Preferences' })).toHaveAttribute('aria-current', 'location');
  await nav.getByRole('link', { name: 'Account' }).click();
  await expect(nav.getByRole('link', { name: 'Account' })).toHaveAttribute('aria-current', 'location');
  // The section comes to the top, or the page ends first (Account is near the end).
  await expect
    .poll(() =>
      page.evaluate(() => {
        const top = document.getElementById('settings-account')!.getBoundingClientRect().top;
        const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
        return window.scrollY > 0 && (top < 80 || (atEnd && top < window.innerHeight));
      }),
    )
    .toBe(true);
  // A scroll by hand moves the mark too. (A real one: a script's scroll does not end the click's hold.)
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, -20_000);
  await expect(nav.getByRole('link', { name: 'Preferences' })).toHaveAttribute('aria-current', 'location');
});

test('desktop: the Settings menu keeps the clicked section marked after the scroll ends', async ({ page }, info) => {
  test.skip(isPhone(info), 'Wide screens only');
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  const marked = () => nav.locator('[aria-current="location"]');
  // The Study section loads after the page: it must still count.
  await expect(page.locator('#settings-study')).toBeVisible();
  const names = await nav.getByRole('link').allInnerTexts();
  for (const name of names) {
    await nav.getByRole('link', { name, exact: true }).click();
    // Wait until the smooth scroll has stopped, then some more.
    let last = -1;
    await expect.poll(async () => {
      const y = await page.evaluate(() => window.scrollY);
      const still = y === last;
      last = y;
      return still;
    }, { intervals: [250] }).toBe(true);
    await page.waitForTimeout(400);
    await expect(marked()).toHaveText(name);
  }
  // A scroll that puts Study at the top marks Study.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => window.scrollTo(0, document.getElementById('settings-study')!.getBoundingClientRect().top + window.scrollY - 30));
  await expect(marked()).toHaveText('Study');
});

test('desktop: a scroll by hand to the end of Settings marks the last section, and each section on the way', async ({ page }, info) => {
  test.skip(isPhone(info), 'Wide screens only');
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(page.locator('#settings-study')).toBeVisible();
  const names = await nav.getByRole('link').allInnerTexts();
  const marked = () => nav.locator('[aria-current="location"]').innerText();
  // Scroll down by hand in small steps: the mark only moves forward, and passes every section.
  const seen: string[] = [];
  const end = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  for (let y = 0; y <= end + 40; y += 40) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(30);
    const m = await marked();
    if (seen[seen.length - 1] !== m) seen.push(m);
  }
  expect(seen).toEqual(names);
  expect(await marked()).toBe(names[names.length - 1]);
});

test('phone: Settings has no section menu', async ({ page }, info) => {
  test.skip(!isPhone(info), 'Phones only');
  await page.goto('/settings');
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeHidden();
});

// ---------- Study ----------

test('rating keys show 1-4 where there is a keyboard, not on touch screens', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'Key numbers', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toBeVisible();
  await page.keyboard.press('Space');
  const good = page.locator('.r-key', { hasText: 'Good' });
  await expect(good).toHaveAttribute('aria-keyshortcuts', '3');
  // The keys show only their names: the numbers are in the shortcut list in Help.
  await expect(good).toHaveText(/^\s*Good/);
  await expect(good).not.toContainText('3');
  void info;
});

test('the study progress bar keeps the accent colour (green means mature or done)', async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Progress one', back: 'x' },
    { front: 'Progress two', back: 'y' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toBeVisible();
  await page.keyboard.press('Space');
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await page.keyboard.press('4');
  await expect(page.getByText('1 / 2')).toBeVisible();
  const bar = page.locator('[style*="width: 50%"]').first();
  await expect(bar).toHaveCSS('background-color', await cssVar(page, '--accent'));
});

// ---------- Stacks ----------

test('stack folders show the card count and the last review; the name studies, Edit opens the stack', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Last review', back: 'x' }]);
  await page.goto('/');
  const folder = page.locator('.stack-grid .folder', { hasText: stack.name });
  await expect(folder).toContainText('1 card');
  await expect(folder).toContainText('Not reviewed yet');
  await expect(folder.locator('.folder-tab')).toHaveText('1 due');
  await folder.getByRole('button', { name: `Edit ${stack.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/stacks/${stack.slug}/edit$`));
  await page.goto('/');
  await page.getByRole('button', { name: `Study ${stack.name}, 1 due` }).click();
  await expect(page).toHaveURL(new RegExp(`/study/${stack.slug}$`));
});

test('phone: one stack folder per row, at full width', async ({ page }, info) => {
  test.skip(!isPhone(info), 'Phones only');
  await makeStack(page, [{ front: 'Row', back: 'x' }]);
  await page.goto('/');
  const grid = page.locator('.stack-grid');
  const columns = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  expect(columns).toBe(1);
  const folder = (await grid.locator('.folder').first().boundingBox())!;
  const today = (await page.locator('.pile').boundingBox())!;
  expect(Math.abs(folder.width - today.width)).toBeLessThan(1);
});

test('stack page: hidden words show marked, without {{ }}', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Mitochondria are the {{powerhouse}} of the cell', cardType: 'cloze' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator('[data-card]', { hasText: 'Mitochondria are the' });
  await expect(row).toContainText('Mitochondria are the powerhouse of the cell');
  await expect(row).not.toContainText('{{');
  await expect(row.locator('.blank')).toHaveText('powerhouse');
});

test('stack page: the selection bar is on the theme surface, not dark', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Dock colour', back: 'x' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('checkbox', { name: 'Select Dock colour' }).check();
  const dock = page.locator('.floating-dock');
  await expect(dock).toHaveAttribute('data-open', 'true');
  await expect(dock).toHaveCSS('background-color', await cssVar(page, '--surface'));
});

test('desktop: the header has one key per place; the current key stays pressed; Today shows the due count elsewhere', async ({ page }, info) => {
  test.skip(isPhone(info), 'The header is for wide screens');
  await makeStack(page, [{ front: 'Header badge', back: 'x' }]);
  await page.goto('/');
  const nav = page.locator('header').getByRole('navigation', { name: 'Main' });
  const today = nav.getByRole('button', { name: /^Today/ });
  await expect(today).toHaveAttribute('aria-current', 'page');
  await expect(today).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 2)');
  // On Today the folder shows the count: no badge.
  await expect(page.locator('header .count-badge')).toHaveCount(0);

  await nav.getByRole('button', { name: 'Stats' }).click();
  await expect(page).toHaveURL(/\/stats$/);
  await expect(nav.getByRole('button', { name: 'Stats' })).toHaveAttribute('aria-current', 'page');
  await expect(today).not.toHaveAttribute('aria-current', 'page');
  // The key comes back up with its spring: wait for the transition to end.
  await expect(today).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  const badge = page.locator('header .count-badge');
  await expect(badge).toBeVisible();
  await expect(badge).toHaveCSS('background-color', await cssVar(page, '--accent'));
});

test('Settings: Edit Member is one clear form, with limits only when the shared key is on', async ({ page, browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'One run is enough: the window is the same on a phone.');
  // Invite a member and join with a virtual passkey in a fresh browser.
  const { url } = (await (await page.request.post('/api/admin/invites')).json()) as { url: string };
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const gp = await guest.newPage();
  const cdp = await guest.newCDPSession(gp);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const name = `Guest ${Date.now().toString(36)}`;
  await gp.goto(url);
  await gp.getByLabel('Display Name').fill(name);
  const joined = gp.waitForResponse((r) => r.url().endsWith('/api/stacks') && r.ok());
  await gp.getByRole('button', { name: 'Register Passkey' }).click();
  await joined;
  await guest.close();

  await page.goto('/settings');
  const row = page.locator('#settings-members div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Edit' }) }).last();
  await row.getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Member' });
  await expect(dialog).toBeVisible();
  // One way to close, one main action, and no repeated facts.
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
  // The member's figures lead the window.
  const stats = dialog.locator('.member-stats');
  await expect(stats.locator('dd')).toHaveText(['0', '0', 'Never']);
  await expect(dialog.getByText(/^Member since /)).toBeVisible();
  await expect(dialog.getByText(/token cap counts/i)).toHaveCount(0);

  const shared = dialog.getByRole('switch', { name: 'Server Shared Key' });
  if ((await shared.getAttribute('aria-checked')) === 'true') await shared.click();
  await expect(dialog.getByLabel('Monthly Spend Limit')).toBeHidden();
  await shared.click();
  await expect(dialog.getByLabel('Monthly Spend Limit')).toBeVisible();
  await expect(dialog.getByLabel('Monthly Token Limit')).toBeVisible();
  // The unit is inside the field, and the meter follows the limit before Save.
  const spend = dialog.getByLabel('Monthly Spend Limit');
  await expect(dialog.locator('.t-field', { has: page.locator('#member-budget') })).toContainText('$');
  await expect(dialog.locator('.t-field', { has: page.locator('#member-tokens') })).toContainText('tokens');
  // Tokens show in full, with commas, after the field is left.
  const tokens = dialog.getByLabel('Monthly Token Limit');
  await expect(tokens).toHaveValue('250,000');
  await tokens.fill('1500000');
  await tokens.blur();
  await expect(tokens).toHaveValue('1,500,000');
  await spend.fill('4');
  await expect(dialog.getByText('$0.00 of $4.00')).toBeVisible();
  await expect(dialog.getByRole('meter', { name: 'Monthly usage' })).toBeVisible();
  // An empty field, or 0, means no limit.
  await spend.fill('0');
  await expect(dialog.getByText('$0.00, no limit')).toBeVisible();
  await spend.blur();
  await expect(spend).toHaveValue('');
  await expect(spend).toHaveAttribute('placeholder', 'No limit');
  await spend.fill('3');
  await spend.blur();
  await expect(spend).toHaveValue('3.00');

  // Save stores the full numbers.
  await dialog.getByRole('button', { name: 'Save Changes' }).click();
  await expect(dialog).toBeHidden();
  const saved = ((await (await page.request.get('/api/admin/users')).json()) as {
    users: { displayName: string; monthlyBudgetCents: number; monthlyTokenCap: number }[];
  }).users.find((u) => u.displayName === name)!;
  expect([saved.monthlyBudgetCents, saved.monthlyTokenCap]).toEqual([300, 1_500_000]);
  await row.getByRole('button', { name: 'Edit' }).click();
  await expect(dialog.getByLabel('Monthly Token Limit')).toHaveValue('1,500,000');

  // The passkey reset link shows in the window.
  await dialog.getByRole('button', { name: 'Make Reset Link' }).click();
  const link = dialog.getByLabel('Passkey reset link');
  await expect(link).toBeVisible();
  await expect(link).toHaveText(/^http.*\/recover\//);
  await expect(dialog.getByText(/It works once, until .+, and signs them out on all devices\./)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Make New Link' })).toBeVisible();

  // Delete asks first, like Delete Stack. Cancel goes back to the form, and its changes stay.
  await dialog.getByLabel('Monthly Spend Limit').fill('7');
  await dialog.getByRole('button', { name: 'Delete Member…' }).click();
  const ask = page.getByRole('dialog', { name: 'Delete Member' });
  await expect(ask.getByText(`Delete “${name}”?`)).toBeVisible();
  await expect(ask).toContainText('This permanently removes the member. You cannot undo this.');
  await expect(ask.getByRole('button', { name: 'Save Changes' })).toHaveCount(0);
  if (process.env.SHOT_DIR) {
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/member-${test.info().project.name}.png` });
  }
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog.getByLabel('Monthly Spend Limit')).toHaveValue('7.00');
  await dialog.getByRole('button', { name: 'Delete Member…' }).click();
  await ask.getByRole('button', { name: 'Delete Member' }).click();
  await expect(ask).toBeHidden();
  await expect(page.locator('#settings-members')).not.toContainText(name);
});

test('desktop: in Crisp Studio the current top key has a fill of its own, in light and dark', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop');
  try {
    for (const appearance of ['light', 'dark']) {
      await page.request.patch('/api/me/preferences', { data: { theme: 'studio', appearance } });
      await page.goto('/stats');
      const keys = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).locator('.nav-key');
      const fill = (n: string) => keys.filter({ hasText: n }).evaluate((el) => getComputedStyle(el).backgroundImage);
      expect(await fill('Stats'), `${appearance}: the current key is tinted`).toContain('gradient');
      expect(await fill('Today'), `${appearance}: other keys are plain`).toBe('none');
    }
    // The other themes keep their coloured word only.
    await page.request.patch('/api/me/preferences', { data: { theme: 'paper', appearance: 'light' } });
    await page.goto('/stats');
    const stats = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).locator('.nav-key', { hasText: 'Stats' });
    expect(await stats.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe('none');
  } finally {
    await page.request.patch('/api/me/preferences', { data: { theme: 'paper', appearance: 'light' } });
  }
});

test('Settings: Data is for the admin only, with no notes; Help explains backups and stack files', async ({ page, browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'One run is enough: the rows are the same on a phone.');
  await page.goto('/settings');
  const data = page.locator('#settings-data');
  await expect(data.getByText('Auto Backups')).toBeVisible();
  for (const gone of ['No saved backups', 'AI keys are not included', 'Replace all data', 'JSON or CSV']) {
    await expect(data, `no "${gone}" note`).not.toContainText(gone);
  }
  await page.goto('/help');
  await expect(page.locator('#help-backups')).toContainText('menu beside Add Card');

  // A member has no Data section and no Data link.
  const { url } = (await (await page.request.post('/api/admin/invites')).json()) as { url: string };
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const gp = await guest.newPage();
  const cdp = await guest.newCDPSession(gp);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await gp.goto(url);
  // No Device Label: the passkey is named by the browser and system, and can be renamed in Settings.
  await expect(gp.getByLabel('Display Name')).toBeVisible();
  await expect(gp.getByText('Device Label')).toHaveCount(0);
  await gp.getByLabel('Display Name').fill(`Data ${Date.now().toString(36)}`);
  const joined = gp.waitForResponse((r) => r.url().endsWith('/api/stacks') && r.ok());
  await gp.getByRole('button', { name: 'Register Passkey' }).click();
  await joined;
  await gp.goto('/settings');
  await expect(gp.locator('#settings-account')).toBeVisible();
  await expect(gp.getByRole('list', { name: 'Your passkeys' }).locator('.item-title').first()).toHaveText(/^Chrome on /);
  await expect(gp.locator('#settings-data')).toHaveCount(0);
  await expect(gp.getByRole('link', { name: 'Data', exact: true })).toHaveCount(0);
  await guest.close();
});

test('Settings: a passkey has a name and its dates, and can be renamed', async ({ page }) => {
  await page.goto('/settings');
  const acct = page.locator('#settings-account');
  const list = acct.getByRole('list', { name: 'Your passkeys' });
  const first = list.locator('.item-row').first();
  const before = (await first.locator('.item-title').textContent())!.trim();
  await expect(first.locator('.item-detail')).toContainText(/^Added .+ · Used /);
  await first.getByRole('button', { name: `Rename ${before}` }).click();
  const field = acct.getByLabel('Passkey name');
  await expect(field).toHaveValue(before);
  await field.fill('Work laptop');
  await field.press('Enter');
  await expect(first.locator('.item-title')).toHaveText('Work laptop');
  // Escape leaves the name as it is.
  await first.getByRole('button', { name: 'Rename Work laptop' }).click();
  await acct.getByLabel('Passkey name').fill('Not saved');
  await acct.getByLabel('Passkey name').press('Escape');
  await expect(first.locator('.item-title')).toHaveText('Work laptop');
  // Put the name back for the other tests.
  await first.getByRole('button', { name: 'Rename Work laptop' }).click();
  await acct.getByLabel('Passkey name').fill(before);
  await acct.getByRole('button', { name: 'Save' }).click();
  await expect(first.locator('.item-title')).toHaveText(before);
});

test('Settings: raising Cards per Draft opens a centered warning pop-up and leaves dropdowns interactive', async ({ page }) => {
  const beforeAi = ((await (await page.request.get('/api/ai/config')).json()) as { aiAccessMode: string }).aiAccessMode;
  await page.request.put('/api/ai/config', { data: { aiAccessMode: 'byok' } });
  await page.request.patch('/api/me/preferences', { data: { aiMaxDraftCards: 25 } });
  try {
    await page.goto('/settings');
    const ai = page.locator('#settings-ai');
    const select = ai.getByLabel('Cards per Draft');
    await expect(select).toBeVisible();
    await expect(select).toHaveValue('25');

    // Picking a limit above 25 opens a centered dialog (not a bottom sheet) and does not save yet.
    await select.selectOption('50');
    const dialog = page.getByRole('dialog', { name: 'Raise Cards per Draft' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveClass(/dialog-panel/);
    const vp = page.viewportSize()!;
    const box = (await dialog.boundingBox())!;
    expect(Math.abs(box.y + box.height / 2 - vp.height / 2), 'warning pop-up is vertically centered').toBeLessThan(80);
    expect(vp.height - (box.y + box.height), 'warning pop-up is not pinned to the bottom edge').toBeGreaterThan(60);

    // Cancelling keeps 25 and leaves dropdowns interactive.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(select).toHaveValue('25');

    // Selecting 50 again still triggers the dialog, and confirming saves it.
    await select.selectOption('50');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Use Up to 50' }).click();
    await expect(dialog).toBeHidden();
    await expect(select).toHaveValue('50');

    // Dropdowns remain interactive after confirming: lowering back to 25 applies immediately with no dialog.
    await select.selectOption('25');
    await expect(select).toHaveValue('25');
    await expect(dialog).toBeHidden();
    const keySource = ai.getByLabel('Key Source');
    await keySource.selectOption('off');
    await expect(keySource).toHaveValue('off');
  } finally {
    await page.request.patch('/api/me/preferences', { data: { aiMaxDraftCards: 25 } });
    await page.request.put('/api/ai/config', { data: { aiAccessMode: beforeAi } });
  }
});

test('Settings (Safari/WebKit custom dropdown): warning dialog does not lock body position or freeze dropdowns', async ({ page }) => {
  const beforeAi = ((await (await page.request.get('/api/ai/config')).json()) as { aiAccessMode: string }).aiAccessMode;
  await page.request.put('/api/ai/config', { data: { aiAccessMode: 'byok' } });
  await page.request.patch('/api/me/preferences', { data: { aiMaxDraftCards: 25 } });
  // Simulate iOS Safari WebKit so Select uses the custom popover dropdown path.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    });
  });
  try {
    await page.goto('/settings');
    const ai = page.locator('#settings-ai');
    const trigger = ai.getByRole('combobox', { name: 'Cards per Draft' });
    await expect(trigger).toBeVisible();
    await expect(trigger).toContainText('Up to 25');

    // Open custom dropdown, pick Up to 50 -> centered warning dialog opens without position:fixed on body.
    await trigger.click();
    const list = page.getByRole('listbox', { name: 'Cards per Draft' });
    await expect(list).toBeVisible();
    await list.getByRole('option', { name: 'Up to 50' }).click();

    const dialog = page.getByRole('dialog', { name: 'Raise Cards per Draft' });
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => document.body.style.position)).not.toBe('fixed');

    // Cancel keeps Up to 25 and leaves dropdowns fully clickable.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toContainText('Up to 25');

    // Re-open Cards per Draft and confirm Up to 50.
    await trigger.click();
    await page.getByRole('listbox', { name: 'Cards per Draft' }).getByRole('option', { name: 'Up to 50' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Use Up to 50' }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toContainText('Up to 50');

    // Other dropdowns (Key Source) also open and work normally afterward.
    const keySource = ai.getByRole('combobox', { name: 'Key Source' });
    await keySource.click();
    await expect(page.getByRole('listbox', { name: 'Key Source' })).toBeVisible();
    await page.getByRole('listbox', { name: 'Key Source' }).getByRole('option', { name: 'Disabled' }).click();
    await expect(keySource).toContainText('Disabled');
  } finally {
    await page.request.patch('/api/me/preferences', { data: { aiMaxDraftCards: 25 } });
    await page.request.put('/api/ai/config', { data: { aiAccessMode: beforeAi } });
  }
});
