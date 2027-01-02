import { expect, test, type Page } from '@playwright/test';
import { cardFront, makeStack, serverCards, openList } from './helpers';

const isPhone = (info: { project: { name: string } }) => info.project.name === 'phone';

// ---------- Stats ----------

test('Stats: before the first answers, Retention says when it shows', { tag: '@once' }, async ({ page }) => {
  await makeStack(page, [{ front: 'Stats tile card', back: 'x' }]);
  // A new user: no answers yet, so no retention.
  await page.route('**/api/stats', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), retentionRate: null } });
  });
  await page.goto('/stats');
  await expect(page.getByText('After your first answers')).toBeVisible();
  await expect(page.getByText('Day streak')).toBeVisible();
  await expect(page.getByText(/^Best: \d+ days?$/)).toBeVisible();
  await expect(page.getByText(/^\d+ min$/)).toBeVisible();
});

test('Settings: Clear Study History asks first, empties Stats, and keeps the cards', { tag: '@once' }, async ({ page }, info) => {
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
  // The whole menu is inside the card, which cuts off what leaves it.
  const [m, card] = await Promise.all([menu.boundingBox(), page.locator('#settings-study > div').last().boundingBox()]);
  expect(m!.x).toBeGreaterThanOrEqual(card!.x);
  expect(m!.x + m!.width).toBeLessThanOrEqual(card!.x + card!.width);
  await expect(menu.getByRole('menuitem', { name: /^Copy “.+”…$/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'New Preset…' }).click();
  const add = page.getByRole('dialog', { name: 'New Preset' });
  const field = add.getByRole('textbox', { name: 'Name' });
  await expect(field).toBeVisible();
  if (info.project.name === 'phone') {
    await expect(field).not.toBeFocused();
  } else {
    await expect(field).toBeFocused();
  }
  await add.getByRole('button', { name: 'Cancel' }).click();
  await expect(add).toHaveCount(0);
});

test('Settings: a preset is added, copied and renamed in a popup', { tag: '@once' }, async ({ page }) => {
  const name = `Slow ${Date.now().toString(36)}`;
  await page.goto('/settings');
  const open = async (item: string) => {
    await page.getByRole('button', { name: 'Preset actions' }).click();
    await page.getByRole('menuitem', { name: item }).click();
  };
  const selected = page.locator('#preset-select option:checked');

  await open('New Preset…');
  let box = page.getByRole('dialog', { name: 'New Preset' });
  await expect(box.getByRole('button', { name: 'Add Preset' })).toBeDisabled();
  await box.getByRole('textbox', { name: 'Name' }).fill(name);
  await box.getByRole('button', { name: 'Add Preset' }).click();
  await expect(box).toHaveCount(0);
  await expect(selected).toContainText(name);

  await open(`Copy “${name}”…`);
  box = page.getByRole('dialog', { name: `Copy “${name}”` });
  await expect(box.getByRole('textbox', { name: 'Name' })).toHaveValue(`${name} copy`);
  await box.getByRole('button', { name: 'Copy Preset' }).click();
  await expect(box).toHaveCount(0);
  await expect(selected).toContainText(`${name} copy`);

  await open('Rename…');
  box = page.getByRole('dialog', { name: 'Rename Preset' });
  await box.getByRole('textbox', { name: 'Name' }).fill(`${name} two`);
  await box.getByRole('button', { name: 'Rename' }).click();
  await expect(box).toHaveCount(0);
  await expect(selected).toContainText(`${name} two`);

  const { presets } = (await (await page.request.get('/api/presets')).json()) as { presets: { id: string; name: string }[] };
  for (const p of presets.filter((p) => p.name.startsWith(name))) await page.request.delete(`/api/presets/${p.id}`);
});

test('Stats: the heatmap names the weekdays and the row dates, and marks today', { tag: '@once' }, async ({ page }) => {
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

test('Stats: Stack Health says what the bar is, and "N due" stays on one line', { tag: '@once' }, async ({ page }) => {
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
  // Account can reach the top before the browser finishes scrolling.
  // Wait for that scroll to end before sending a separate wheel gesture.
  let previousY = -1;
  await expect.poll(async () => {
    const y = await page.evaluate(() => window.scrollY);
    const settled = y === previousY;
    previousY = y;
    return settled;
  }, { intervals: [200] }).toBe(true);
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

// ---------- Stacks ----------

test('stack folders show the card count and the last review; the name studies, the icons practise and edit', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Last review', back: 'x' }]);
  await page.goto('/');
  const folder = page.locator('.stack-grid .folder', { hasText: stack.name });
  await expect(folder).toContainText('1 card');
  await expect(folder).toContainText('Not started');
  await expect(folder.locator('.folder-tab')).toHaveText('1 due');
  await folder.getByRole('button', { name: `Edit ${stack.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/stacks/${stack.slug}/edit$`));
  await page.goto('/');
  await page.getByRole('button', { name: `Study ${stack.name}, 1 due` }).click();
  await expect(page).toHaveURL(new RegExp(`/study/${stack.slug}$`));
  await expect(page.locator('.practice-badge')).toHaveCount(0);
  await page.goto('/');
  await folder.getByRole('button', { name: `Free Practice with ${stack.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/study/${stack.slug}$`));
  await expect(page.locator('.practice-badge')).toHaveText('Free Practice');
});

test('a stack that is done says when the next review is; an empty one is marked empty', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Done today', back: 'x' }]);
  const none = await makeStack(page, []);
  const { cards } = (await (await page.request.get(`/api/cards?stackId=${stack.id}`)).json()) as { cards: { id: string }[] };
  expect((await page.request.post('/api/study/review', { data: { cardId: cards[0].id, rating: 4 } })).ok()).toBe(true);
  await page.goto('/');
  const done = page.locator('.stack-grid .folder', { hasText: stack.name });
  await expect(done.locator('.folder-tab')).toHaveText('done');
  await expect(done).toContainText(/Due (tomorrow|[A-Z])/);
  const empty = page.locator('.stack-grid .folder', { hasText: none.name });
  await expect(empty.locator('.folder-tab')).toHaveText('empty');
  await expect(empty).toContainText('0 cards');
  await expect(empty.getByRole('button', { name: /^Free Practice/ })).toHaveCount(0);
});

test('Today says when the daily limit holds cards back', { tag: '@once' }, async ({ page }) => {
  await makeStack(page, [{ front: 'Limit', back: 'x' }]);
  await page.route('**/api/stacks', async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as { stacks: { dueCount: number }[] };
    await route.fulfill({ response: res, json: { ...json, totalDue: 8, stacks: json.stacks.map((s, i) => ({ ...s, dueCount: i === 0 ? 20 : 0 })) } });
  });
  await page.goto('/');
  await expect(page.locator('.pile')).toContainText('Daily limit (20 due)');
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

test('stack page: hidden words show marked, without {{ }}', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Mitochondria are the {{powerhouse}} of the cell', cardType: 'cloze' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator('[data-card]', { hasText: 'Mitochondria are the' });
  await expect(row).toContainText('Mitochondria are the powerhouse of the cell');
  await expect(row).not.toContainText('{{');
  await expect(row.locator('.blank')).toHaveText('powerhouse');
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
  await expect(today.locator('.count-badge')).toHaveCount(0);

  await nav.getByRole('button', { name: 'Stats' }).click();
  await expect(page).toHaveURL(/\/stats$/);
  await expect(nav.getByRole('button', { name: 'Stats' })).toHaveAttribute('aria-current', 'page');
  await expect(today).not.toHaveAttribute('aria-current', 'page');
  // The key comes back up with its spring: wait for the transition to end.
  await expect(today).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
  const badge = today.locator('.count-badge');
  await expect(badge).toBeVisible();
});

test('Settings: a member has one row for each thing the admin can do, and a reset link that works once', async ({ page, browser }, info) => {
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

  const mcpOn = (await (await page.request.get('/api/connections')).json()).enabled as boolean;
  await page.goto('/settings');
  const members = await openList(page, 'Members');
  await members.getByRole('button', { name: `Edit ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Member' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name })).toBeVisible();
  await expect(dialog.getByText(/^Member since /)).toBeVisible();
  // What an admin comes for is first; Delete is last, beside what it deletes.
  await expect(dialog.locator('.member-row > span:first-child')).toHaveText(
    mcpOn ? ['Passkey', 'MCP Access', 'Name', 'Last Review', 'Library', 'Account'] : ['Passkey', 'Name', 'Last Review', 'Library', 'Account'],
  );
  await expect(dialog.getByText('0 stacks, 0 cards')).toBeVisible();

  // The reset link has a view of its own. Each press makes a new one.
  const resetView = page.getByRole('dialog', { name: 'Reset Link' });
  const link = resetView.locator('.link-address');
  await dialog.getByRole('button', { name: 'Make Reset Link' }).click();
  await expect(link).toHaveText(/^http.*\/recover\//);
  await expect(resetView.getByText(/It works once, until .+, and signs them out on all other devices\./)).toBeVisible();

  // Recover on a new device. The old session and the other link must stop working.
  const oldLink = await link.innerText();
  await resetView.getByRole('button', { name: `Back to ${name}` }).click();
  await dialog.getByRole('button', { name: 'Make Reset Link' }).click();
  await expect(link).toHaveText(/^http.*\/recover\//);
  await expect(link).not.toHaveText(oldLink);
  const recovery = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const reset = await recovery.newPage();
  const device = await recovery.newCDPSession(reset);
  await device.send('WebAuthn.enable');
  await device.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await reset.goto(await link.innerText());
  await reset.getByRole('checkbox').check();
  const recovered = reset.waitForResponse((r) => r.url().endsWith('/api/stacks') && r.ok());
  await reset.getByRole('button', { name: 'Register Passkey' }).click();
  await recovered;
  expect((await gp.request.get(new URL('/api/stacks', url).href)).status()).toBe(401);
  expect((await page.request.get('/api/auth/token/' + oldLink.split('/').pop())).status()).toBe(404);
  const keys = await reset.request.get(new URL('/api/auth/passkeys', url).href);
  expect((await keys.json()).passkeys).toHaveLength(1);
  await recovery.close();
  await guest.close();

  // A new name saves in its row. Escape ends the rename, not the popup.
  await resetView.getByRole('button', { name: `Back to ${name}` }).click();
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Not this');
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('heading', { name })).toBeVisible();
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill(`${name} II`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('heading', { name: `${name} II` })).toBeVisible();

  // Delete asks first, like Delete Stack. Cancel goes back to the member.
  await dialog.getByRole('button', { name: `Delete ${name} II` }).click();
  const ask = page.getByRole('dialog', { name: 'Delete Member' });
  await expect(ask.getByText(`Delete “${name} II”?`)).toBeVisible();
  await expect(ask).toContainText('This permanently removes the member. You cannot undo this.');
  if (process.env.SHOT_DIR) {
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/member-${test.info().project.name}.png` });
  }
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await dialog.getByRole('button', { name: `Delete ${name} II` }).click();
  await ask.getByRole('button', { name: 'Delete Member' }).click();
  await expect(ask).toBeHidden();
  // Back in the list, without the member.
  await expect(members).toBeVisible();
  await expect(members).not.toContainText(name);
});

test('Settings: Data is for the admin only; a member has no Data section', async ({ page, browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'One run is enough: the rows are the same on a phone.');
  await page.goto('/settings');
  const data = page.locator('#settings-data');
  await expect(data.getByText('Auto Backups')).toBeVisible();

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
  await openList(gp, 'Passkeys');
  await expect(gp.getByRole('list', { name: 'Your passkeys' }).locator('.item-title').first()).toHaveText(/^Chrome on /);
  await expect(gp.locator('#settings-data')).toHaveCount(0);
  await expect(gp.getByRole('link', { name: 'Data', exact: true })).toHaveCount(0);
  await guest.close();
});

test('Settings: a passkey has a name and its dates, and can be renamed', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const acct = await openList(page, 'Passkeys');
  const list = acct.getByRole('list', { name: 'Your passkeys' });
  const first = list.locator('.item-row').first();
  const before = (await first.locator('.item-title').textContent())!.trim();
  await expect(first.locator('.item-detail')).toContainText(/^Added .+ · Used /);
  await first.getByRole('button', { name: `Edit ${before}` }).click();
  const field = acct.getByLabel('Passkey name');
  await expect(field).toHaveValue(before);
  await field.fill('Work laptop');
  await field.press('Enter');
  await expect(first.locator('.item-title')).toHaveText('Work laptop');
  // Escape leaves the name as it is.
  await first.getByRole('button', { name: 'Edit Work laptop' }).click();
  await acct.getByLabel('Passkey name').fill('Not saved');
  await acct.getByLabel('Passkey name').press('Escape');
  await expect(acct, 'Escape ends the rename, not the popup').toBeVisible();
  await expect(first.locator('.item-title')).toHaveText('Work laptop');
  // Put the name back for the other tests.
  await first.getByRole('button', { name: 'Edit Work laptop' }).click();
  await acct.getByLabel('Passkey name').fill(before);
  await acct.getByRole('button', { name: 'Save' }).click();
  await expect(first.locator('.item-title')).toHaveText(before);
});

test('a late reset link never appears in another member’s popup', { tag: '@once' }, async ({ page }) => {
  const users = ['First member', 'Second member'].map((displayName, i) => ({
    id: 'member' + i, displayName, role: 'member', cardCount: 0, stackCount: 0, lastReviewAt: null, createdAt: Date.now(),
  }));
  await page.route('**/api/admin/users', (route) => route.fulfill({ json: { users } }));
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/admin/users/member0/recovery', async (route) => {
    await wait;
    await route.fulfill({ json: { url: 'https://example.test/recover/first', expiresAt: Date.now() + 60000 } });
  });
  await page.goto('/settings');
  const list = await openList(page, 'Members');
  const dialog = page.getByRole('dialog', { name: 'Edit Member' });
  await list.getByRole('button', { name: 'Edit First member' }).click();
  await dialog.getByRole('button', { name: 'Make Reset Link' }).click();
  await dialog.getByRole('button', { name: 'Back to Members' }).click();
  await list.getByRole('button', { name: 'Edit Second member' }).click();
  await expect(dialog.getByRole('heading', { name: 'Second member' })).toBeVisible();
  const reset = dialog.getByRole('button', { name: 'Make Reset Link' });
  await expect(reset).toBeDisabled();
  release();
  await expect(reset).toBeEnabled();
  await expect(page.getByRole('dialog', { name: 'Reset Link' })).toHaveCount(0);
});

test('Settings: an invite waits in the member list until it is used or canceled', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const members = await openList(page, 'Members');
  const waiting = members.getByRole('button', { name: 'Cancel invite' });
  const before = ((await (await page.request.get('/api/admin/invites')).json()) as { invites: unknown[] }).invites.length;
  await expect(waiting).toHaveCount(before);
  await members.getByRole('button', { name: '+ Invite Member' }).click();
  const view = page.getByRole('dialog', { name: 'Invite Link' });
  const url = await view.locator('.link-address').innerText();
  const token = '/api/auth/token/' + url.split('/').pop();
  expect((await page.request.get(token)).ok()).toBe(true);
  await view.getByRole('button', { name: 'Back to Members' }).click();
  await expect(waiting).toHaveCount(before + 1);
  await waiting.last().click();
  await expect(waiting).toHaveCount(before);
  expect((await page.request.get(token)).status()).toBe(404);
});

test('Settings: what is hard to take back asks in a popup, and Cancel changes nothing', { tag: '@once' }, async ({ page }) => {
  const now = Date.now();
  let calls: string[] = [];
  await page.route('**/api/auth/passkeys**', (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: { passkeys: ['Phone', 'Laptop'].map((deviceLabel) => ({ id: deviceLabel, deviceLabel, createdAt: now, lastUsedAt: now })) },
      });
    calls.push(route.request().method() + ' ' + new URL(route.request().url()).pathname);
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/auth/sessions/sign-out-others', (route) => {
    calls.push('sign out others');
    return route.fulfill({ json: { ok: true, signedOut: 1 } });
  });
  const made = await page.request.post('/api/presets', { data: { name: `Preset ${now.toString(36)}` } });
  const { preset } = (await made.json()) as { preset: { id: string; name: string } };
  await page.goto('/settings');

  const cases = [
    {
      open: () => page.getByRole('button', { name: 'Sign Out Others…' }).click(),
      dialog: 'Sign Out Others', key: 'Sign Out Others', call: 'sign out others',
    },
    {
      open: async () => {
        if (!(await page.getByRole('dialog', { name: 'Passkeys' }).isVisible())) await openList(page, 'Passkeys');
        await page.getByRole('button', { name: 'Remove Phone' }).click();
      },
      dialog: 'Remove Passkey', key: 'Remove Passkey', call: 'DELETE /api/auth/passkeys/Phone',
    },
  ];
  for (const c of cases) {
    const ask = page.getByRole('dialog', { name: c.dialog });
    await c.open();
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toHaveCount(0);
    expect(calls).toEqual([]);
    await c.open();
    await ask.getByRole('button', { name: c.key, exact: true }).click();
    await expect(ask).toHaveCount(0);
    expect(calls).toEqual([c.call]);
    calls = [];
  }
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // A study preset.
  const exists = async () =>
    ((await (await page.request.get('/api/presets')).json()) as { presets: { id: string }[] }).presets.some((p) => p.id === preset.id);
  await page.locator('#preset-select').selectOption(preset.id);
  const ask = page.getByRole('dialog', { name: 'Delete Preset' });
  for (const key of ['Cancel', 'Delete Preset']) {
    await page.getByRole('button', { name: 'Preset actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await expect(ask.getByText(`Delete “${preset.name}”?`)).toBeVisible();
    expect(await exists()).toBe(true);
    await ask.getByRole('button', { name: key, exact: true }).click();
    await expect(ask).toHaveCount(0);
  }
  expect(await exists()).toBe(false);
});

test('Settings: dropdowns share one width, number fields fit their value, and a row name does not open its field', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  // The page fills in after it loads.
  await expect.poll(() => page.locator('.dd-setting').count()).toBeGreaterThan(4);
  const widths = await page.locator('.dd-setting').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
  expect(new Set(widths).size, `one width: ${widths}`).toBe(1);
  // The longest number each field takes is not cut off.
  for (const [name, value] of [['Learn Ahead', '1440'], ['Daily Reviews', '9999'], ['Max Interval', '36500']]) {
    const field = page.getByRole('spinbutton', { name });
    const before = await field.inputValue();
    await field.fill(value);
    expect(await field.evaluate((el) => el.scrollWidth - el.clientWidth), name).toBeLessThanOrEqual(0);
    expect((await field.boundingBox())!.width, name).toBeLessThan(widths[0]);
    // The number ends at the right, with room for the caret after its last digit.
    const room = await field.evaluate((el: HTMLInputElement) => {
      const s = getComputedStyle(el);
      const c = document.createElement('canvas').getContext('2d')!;
      c.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
      return el.getBoundingClientRect().width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) - c.measureText('0'.repeat(el.value.length)).width;
    });
    expect(room, name).toBeGreaterThan(2);
    expect(room, name).toBeLessThan(9);
    await field.fill(before);
  }
  const row = page.locator('#settings-study > div').last();
  for (const name of ['Preset', 'Retention']) {
    await row.getByText(name, { exact: true }).first().click();
    await expect(page.locator('select:open, [role="listbox"]:visible')).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.matches('select, input, [role="combobox"]')), name).toBe(false);
  }
});

/** Opens Settings → Theme, and gives the popup and what is in view in it. */
async function openThemes(page: Page) {
  await page.goto('/settings');
  await page.locator('#settings-preferences').getByRole('button', { name: 'Open', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Theme' });
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(450);
  const inView = dialog.locator('.theme-page:not([inert])');
  return { dialog, inView, filter: (name: string) => dialog.getByRole('radio', { name, exact: true }) };
}
const setTheme = async (page: Page, theme: string) => expect((await page.request.patch('/api/me/preferences', { data: { theme } })).ok()).toBe(true);

test('Settings: themes are sorted in the popup, filters narrow them, and a choice is kept', async ({ page }) => {
  await setTheme(page, 'glow-trans');
  try {
    const { dialog, inView, filter } = await openThemes(page);
    await expect(filter('All')).toBeChecked();
    await expect(inView).toHaveCount(1);
    await expect(inView.locator('.theme-tile')).toHaveCount(26);
    await expect(inView.getByRole('radio', { name: 'Trans' })).toBeInViewport({ ratio: 1 });
    const sorted = async () => {
      for (const grid of await inView.locator('.theme-grid').all()) {
        const names = await grid.locator('.theme-name').allTextContents();
        expect(names).toEqual([...names].sort());
      }
    };
    await sorted();
    const filters = await dialog.locator('.theme-filter .seg-tab').allTextContents();
    expect(filters).toEqual(['All', ...filters.slice(1).sort()]);
    // All of the popup is on the screen, and no filter name is cut off.
    const size = page.viewportSize()!;
    for (const key of await dialog.locator('.theme-filter .seg-tab').all()) {
      const box = (await key.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    }
    // Each tile is drawn with its own theme's colours.
    const room = (id: string) => inView.locator(`[data-surface="${id}"]`).evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(new Set(await Promise.all(['viridian', 'indigo', 'glow-dusk', 'glow-ayshe'].map(room))).size).toBe(4);
    const seen = new Set<string>();
    for (const name of filters.slice(1)) {
      await filter(name).click();
      await expect(filter(name)).toBeChecked();
      await expect(inView).toHaveCount(1);
      await expect(inView).toHaveAttribute('aria-label', `Theme, ${name}`);
      await sorted();
      for (const t of await inView.locator('.theme-name').allTextContents()) seen.add(t);
    }
    expect(seen.size).toBe(26);
    await filter('Calm').click();
    await expect(inView).toHaveAttribute('aria-label', 'Theme, Calm');
    // At rest first: a click that Playwright tries again scrolls the tile to an edge, and that turns the page.
    await expect.poll(() => dialog.locator('.theme-pages').evaluate((el) => el.scrollLeft / el.clientWidth)).toBe(1);
    await inView.getByRole('radio', { name: 'Indigo' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'indigo');
    await expect(filter('Calm')).toBeChecked();
    await inView.getByRole('radio', { name: 'Indigo' }).press('ArrowRight');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'teal');
    await expect(inView.getByRole('radio', { name: 'Teal' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('#settings-preferences .row-count').first()).toHaveText('Teal');
    await expect.poll(async () => (await (await page.request.get('/api/auth/status')).json()).user.preferences.theme).toBe('teal');
  } finally {
    await setTheme(page, 'prism');
  }
});

test('Settings: a sideways swipe or trackpad move changes the theme filter, one at a time', async ({ page }, info) => {
  const { dialog, inView, filter } = await openThemes(page);
  const box = (await dialog.locator('.theme-pages').boundingBox())!;
  const y = Math.min(box.y + 220, page.viewportSize()!.height - 60);
  const cdp = await page.context().newCDPSession(page);
  /** Left is negative. */
  const swipe = async (dx: number, dy = 0) => {
    const x = box.x + box.width / 2 - dx / 2;
    if (isPhone(info)) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let i = 1; i <= 10; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + (dx * i) / 10, y: y + (dy * i) / 10 }] });
        await page.waitForTimeout(12);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      // A trackpad: many small steps that fade out.
      await page.mouse.move(box.x + box.width / 2, y);
      for (const k of [0.03, 0.1, 0.17, 0.2, 0.17, 0.12, 0.08, 0.05, 0.03, 0.02, 0.01, 0.01, 0.01]) {
        await page.mouse.wheel(-dx * k, -dy * k);
        await page.waitForTimeout(16);
      }
    }
    await page.waitForTimeout(700);
  };
  const at = async (name: string) => {
    await expect(filter(name)).toBeChecked();
    await expect(inView).toHaveAttribute('aria-label', `Theme, ${name}`);
    // The thumb lies under the chosen filter.
    const off = () => dialog.locator('.theme-filter').evaluate((el) => Math.abs(el.querySelector('.seg-thumb')!.getBoundingClientRect().left - el.querySelector('.active')!.getBoundingClientRect().left));
    await expect.poll(off).toBeLessThan(1.5);
  };
  const far = box.width * 0.55;
  await at('All');
  for (const name of ['Calm', 'Dreamy', 'Fresh', 'Neutral', 'Warm', 'Warm']) {
    await swipe(-far);
    await at(name);
  }
  await swipe(far);
  await at('Neutral');
  // Something stops the slide on its way, such as a tile that the browser scrolls into view: it still arrives.
  for (const name of ['All', 'Fresh']) {
    await filter(name).click();
    await dialog.locator('.theme-pages').evaluate(async (el) => {
      await new Promise((r) => setTimeout(r, 60));
      el.scrollTo({ left: el.scrollLeft, behavior: 'instant' });
    });
    await expect.poll(() => dialog.locator('.theme-pages').evaluate((el) => Math.round((el.scrollLeft / el.clientWidth) * 100) / 100)).toBe(name === 'All' ? 0 : 3);
    await at(name);
  }
  await filter('All').click();
  await page.waitForTimeout(700);
  await swipe(0, -150);
  await at('All');
  expect(await inView.evaluate((el) => el.scrollTop)).toBeGreaterThan(40);
  await swipe(far);
  await at('All');
  if (!isPhone(info)) {
    // A second push while the page still slides goes on to the next page, never back.
    const order = await dialog.locator('.theme-pages').evaluate(async (el) => {
      const seen: string[] = [];
      const note = () => {
        const name = el.querySelector('.theme-page:not([inert])')!.getAttribute('aria-label')!.slice(7);
        if (seen.at(-1) !== name) seen.push(name);
      };
      const watch = new MutationObserver(note);
      watch.observe(el, { subtree: true, attributes: true, attributeFilter: ['inert'] });
      const push = async () => {
        for (const k of [0.04, 0.12, 0.16, 0.05, 0.03]) {
          el.dispatchEvent(new WheelEvent('wheel', { deltaX: el.clientWidth * k, bubbles: true, cancelable: true }));
          await new Promise(requestAnimationFrame);
        }
      };
      await push();
      await push();
      await new Promise((r) => setTimeout(r, 900));
      watch.disconnect();
      return seen;
    });
    expect(order).toEqual(['Calm', 'Dreamy']);
    await at('Dreamy');
    // Focus in a page that leaves goes to the filter, and Tab goes on to the page in view.
    await inView.getByRole('radio', { name: 'Rose' }).focus();
    await swipe(far);
    await at('Calm');
    await expect(filter('Calm')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Tab');
    await at('Dreamy');
    expect(await inView.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  // None of it chose a theme or closed the popup.
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'prism');
  await expect(dialog).toBeVisible();
});

test('a tap outside an open dropdown or menu only closes it', async ({ page }, info) => {
  const press = (l: import('@playwright/test').Locator) => (isPhone(info) ? l.tap({ force: true }) : l.click({ force: true }));
  await page.goto('/settings');
  const intervals = page.getByRole('button', { name: 'Toggle next interval labels' });
  const ahead = page.getByRole('spinbutton', { name: 'Learn Ahead' });
  const recall = page.getByRole('combobox', { name: 'Recall Mode' });
  const open = page.locator('select:open');
  await expect(intervals).toBeVisible();
  const was = (await intervals.getAttribute('class'))!;
  for (const target of [intervals, ahead, page.getByRole('combobox', { name: 'Reduce Motion' }), page.locator('#settings-preferences').getByRole('button', { name: 'Open', exact: true })]) {
    await press(recall);
    await expect(open).toHaveCount(1);
    await press(target);
    await expect(open).toHaveCount(0);
    await page.waitForTimeout(150);
    await expect(open, 'no other dropdown opened').toHaveCount(0);
  }
  await expect(recall).toHaveValue('flip');
  await expect(intervals).toHaveClass(was);
  await expect(ahead).not.toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The next tap acts as usual.
  await press(ahead);
  await expect(ahead).toBeFocused();

  const st = await makeStack(page, [{ front: 'Dismiss card', back: 'Dismiss back' }]);
  await page.goto(`/study/${st.slug}`);
  await expect(cardFront(page)).toBeVisible();
  await press(page.getByRole('button', { name: /^More for / }));
  await expect(page.getByRole('menu')).toBeVisible();
  await page.waitForTimeout(400);
  // The finger rests on a key outside: the key does not look pressed.
  const answer = page.getByRole('button', { name: 'Show Answer' });
  const look = () => answer.evaluate((el) => [getComputedStyle(el).transform, getComputedStyle(el).boxShadow]);
  const rest = await look();
  const at = (await answer.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(250);
  expect(await answer.evaluate((el) => el.matches(':active'))).toBe(true);
  expect(await look()).toEqual(rest);
  await page.mouse.up();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.locator('.card-flipper.flipped')).toHaveCount(0);
  // Dismissing a menu must also release the keyboard during the exit animation.
  await press(page.getByRole('button', { name: /^More for / }));
  await expect(page.getByRole('menuitem', { name: 'Edit Card' })).toBeFocused();
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await press(page.getByRole('button', { name: 'Show Answer' }));
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
});

test('phone: a sheet follows the finger down and closes; a short pull lets it come back', async ({ page }, info) => {
  test.skip(!isPhone(info), 'Touch');
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Clear Study History' }).click();
  const sheet = page.getByRole('dialog', { name: 'Clear Study History' });
  await expect(sheet).toHaveAttribute('data-state', 'open');
  await page.waitForTimeout(450);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 200, y }] });
  const pull = async (by: number) => {
    const box = (await sheet.boundingBox())!;
    const y = box.y + 30;
    await touch('touchStart', y);
    for (let i = 1; i <= 8; i++) {
      await touch('touchMove', y + (by * i) / 8);
      await page.waitForTimeout(25);
    }
    expect((await sheet.boundingBox())!.y - box.y, 'it follows the finger').toBeGreaterThan(by - 4);
    // The finger rests, so it is not a flick.
    await page.waitForTimeout(150);
    await touch('touchEnd');
    return box.y;
  };
  const rest = await pull(40);
  await expect.poll(async () => Math.abs((await sheet.boundingBox())!.y - rest)).toBeLessThan(1);
  await pull(170);
  await expect(sheet).toHaveCount(0);
});

test('Escape closes a custom dropdown in a sheet before the sheet itself', { tag: '@once' }, async ({ page }) => {
  // Exercise the non-native dropdown used on Safari.
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (property: string, value?: string) =>
      property === 'appearance' && value === 'base-select' ? false : value ? supports(property, value) : supports(property);
  });
  const stack = await makeStack(page, [{ front: 'Options', back: 'Yes' }]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByRole('button', { name: `More for ${stack.name}` }).click();
  await page.getByRole('menuitem', { name: 'Edit Stack' }).click();
  const sheet = page.getByRole('dialog');
  const field = sheet.getByRole('combobox').first();
  await field.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(field).toBeFocused();
  await field.press('ArrowDown');
  await expect(page.getByRole('option', { selected: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(field).toBeFocused();
  await expect(sheet).toBeVisible();
});

test('a late passkey rename leaves the next edit alone', { tag: '@once' }, async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/auth/passkeys/*', async (route) => {
    await gate;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto('/settings');
  const dialog = await openList(page, 'Passkeys');
  const edit = dialog.getByRole('button', { name: /^Edit / }).first();
  const name = dialog.getByLabel('Passkey name');
  await edit.click();
  await name.fill('First');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  await openList(page, 'Passkeys');
  await edit.click();
  await name.fill('Second');
  const refreshed = page.waitForResponse('**/api/auth/passkeys');
  release();
  await refreshed;
  await expect(dialog.locator('[data-leaving]')).toHaveCount(0);
  await expect(name).toBeEditable();
  await expect(name).toHaveValue('Second');
});

test('MCP Permissions: one choice for every action, with Undo', async ({ page }) => {
  const read = async () => (await (await page.request.get('/api/connections')).json()) as { enabled: boolean; policy: { rights: Record<string, string> } | null };
  const { enabled } = await read();
  await page.request.patch('/api/connections/admin', { data: { enabled: true } });
  const rights = async () => (await read()).policy!.rights;
  const before = await rights();
  await page.goto('/settings');
  await page.locator('#settings-connections .lib-line').filter({ hasText: 'Permissions' }).getByRole('button', { name: 'Edit' }).click();
  const sheet = page.getByRole('dialog', { name: 'MCP Permissions' });
  const all = sheet.getByRole('radiogroup', { name: 'All permissions' });
  // The actions have different choices: none is chosen for all.
  await expect(all.getByRole('radio', { checked: true })).toHaveCount(0);
  // Every row is equally high.
  const heights = await sheet.locator('.seg-rail').evaluateAll((rails) => rails.map((r) => r.getBoundingClientRect().height));
  expect(new Set(heights).size).toBe(1);

  await all.getByRole('radio', { name: 'Ask' }).click();
  await expect(all.getByRole('radio', { name: 'Ask' })).toBeChecked();
  await expect.poll(async () => (await rights()).library).toBe('ask');
  // Adding cards directly cannot ask.
  const { create, ...others } = await rights();
  expect(create).toBe('off');
  expect(new Set(Object.values(others))).toEqual(new Set(['ask']));
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeVisible();
  await expect(page.locator('[role="status"][aria-live="polite"]').filter({ has: undo })).not.toBeEmpty();
  await sheet.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(undo).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(sheet.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(undo).toBeFocused();
  await page.waitForTimeout(5100); // Longer than the normal Undo timeout.
  await expect(undo).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sheet).toBeFocused();
  await expect.poll(rights).toEqual(before);
  await expect(all.getByRole('radio', { checked: true })).toHaveCount(0);

  await all.getByRole('radio', { name: 'Off' }).click();
  await expect.poll(async () => new Set(Object.values(await rights()))).toEqual(new Set(['off']));
  await all.getByRole('radio', { name: 'Allow' }).click();
  await expect.poll(async () => new Set(Object.values(await rights()))).toEqual(new Set(['allow']));

  const now = await (await page.request.get('/api/connections')).json();
  await page.request.patch('/api/connections/permissions', { data: { rights: before, revision: now.policy.revision } });
  await page.request.patch('/api/connections/admin', { data: { enabled } });
});
