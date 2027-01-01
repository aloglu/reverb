import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { makeStack, serverCards, openList } from './helpers';

const button = (page: Page, name: string) =>
  (name === 'Edit' ? page.locator('#settings-connections') : page).getByRole('button', { name, exact: true });
async function checkSheet(page: Page) {
  const panel = page.getByRole('dialog');
  await expect(panel).toBeVisible();
  // A click during the slide can miss its button.
  await expect.poll(() => panel.evaluate((el) => el.getAnimations().length)).toBe(0);
  await expect.poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true);
}

async function prepareSignIn(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.goto('/settings');
  await openList(page, 'Passkeys');
  await button(page, '+ Add Passkey').click();
  await expect(page.getByText('Passkey added', { exact: true })).toBeVisible();
  await page.context().clearCookies();
}

async function registerAssistant(page: Page, baseURL: string) {
  const resource = baseURL + '/mcp';
  const redirect_uri = 'http://127.0.0.1:51345/return';
  const client_id = 'https://assistant.example/client.json';
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const url =
    '/oauth/authorize?' +
    new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri,
      resource,
      code_challenge,
      code_challenge_method: 'S256',
    });
  await page.route(redirect_uri + '*', (route) => route.fulfill({ body: 'Connected' }));
  return { url, resource, redirect_uri, code_verifier, client_id };
}

async function finishConnection(page: Page, registration: Awaited<ReturnType<typeof registerAssistant>>) {
  const { resource, redirect_uri, code_verifier, client_id } = registration;
  await button(page, 'Connect').click();
  await page.waitForURL(redirect_uri + '*');
  const code = new URL(page.url()).searchParams.get('code')!;
  const token = await page.request.post('/oauth/token', {
    form: { code, resource, client_id, code_verifier, redirect_uri, grant_type: 'authorization_code' },
  });
  const { access_token } = await token.json();
  const version = '2026-07-28';
  const headers = {
    authorization: 'Bearer ' + access_token,
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': version,
    'mcp-method': 'tools/call',
    'mcp-name': 'create_cards',
  };
  const _meta = {
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  async function sendTool(name: string, args: object) {
    const response = await page.request.post('/mcp', {
      headers: { ...headers, 'mcp-name': name },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { _meta, name, arguments: { requestId: randomUUID(), ...args } },
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
    const result = (await response.json()).result;
    expect(result.isError).toBeFalsy();
    return result.structuredContent;
  }
  return { sendTool, headers };
}

test(
  'standalone consent survives passkey sign-in and declines only once',
  { tag: '@once' },
  async ({ page, baseURL }) => {
    await page.request.patch('/api/connections/admin', { data: { enabled: true } });
    const { url, redirect_uri } = await registerAssistant(page, baseURL!);
    await prepareSignIn(page);
    await page.goto(url);
    await expect(button(page, 'Connect')).toHaveCount(0);
    await button(page, 'Sign in with Passkey').click();
    await expect(button(page, 'Connect')).toBeVisible();
    const consent = page.url();
    await expect(page.getByText('Signed in as Tester')).toBeVisible();
    await expect(page.getByText('127.0.0.1:51345')).toBeVisible();
    await expect(page.locator('dl')).toContainText('Read all stacks, cards and study history.');
    // A Settings change in another tab must require a fresh review.
    const { policy } = await (await page.request.get('/api/connections')).json();
    const changed = await page.request.patch('/api/connections/permissions', {
      data: { revision: policy.revision, rights: { ...policy.rights, progress: 'off' } },
    });
    expect(changed.ok()).toBe(true);
    await button(page, 'Connect').click();
    await expect(page.getByRole('alert')).toContainText('Permissions changed');
    await page.reload();
    await expect(page.locator('dl')).not.toContainText('Read all stacks, cards and study history.');
    await expect(page.locator('dl > div').filter({ hasText: 'Off' })).toContainText('Read progress and review history');
    const restore = await page.request.patch('/api/connections/permissions', {
      data: { revision: (await changed.json()).revision, rights: policy.rights },
    });
    expect(restore.ok()).toBe(true);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
    await page.setViewportSize({ width: 320, height: 640 });
    await button(page, 'Show all 20').click();
    await expect(page.getByRole('listitem')).toHaveCount(20);
    expect(await page.locator('dd').evaluateAll((rows) => rows.every((row) => row.getAnimations().length === 0))).toBe(
      true,
    );
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
    await button(page, 'Decline').click();
    await page.waitForURL(redirect_uri + '*');
    const callback = new URL(page.url());
    expect(callback.searchParams.get('error')).toBe('access_denied');
    expect(callback.searchParams.has('code')).toBe(false);
    await page.goto(consent);
    await expect(page.getByRole('alert')).toContainText('expired');
    await expect(button(page, 'Connect')).toHaveCount(0);
    await page.request.patch('/api/connections/admin', { data: { enabled: false } });
  },
);

test('connect a client, approve a change in reverb, undo and revoke', async ({ page, baseURL }) => {
  test.setTimeout(60_000);
  const stack = await makeStack(page, []);
  await page.goto('/settings');
  const server = page.getByRole('switch', { name: 'MCP Server' });
  if (!(await server.isChecked())) await server.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const permissions = async () => (await (await page.request.get('/api/connections')).json()).policy.rights;
  await button(page, 'Edit').click();
  const permissionsSheet = page.getByRole('dialog', { name: 'MCP Permissions' });
  await checkSheet(page);
  await expect(
    permissionsSheet.getByRole('radiogroup', { name: 'Submit drafts' }).getByRole('radio', { name: 'Allow' }),
  ).toBeChecked();
  const direct = permissionsSheet.getByRole('radiogroup', { name: 'Add cards directly' });
  await expect(direct.getByRole('radio')).toHaveText(['Off', 'On']);
  await expect(direct.getByRole('radio', { name: 'Off' })).toBeChecked();
  const move = permissionsSheet.getByRole('radiogroup', { name: 'Move cards', exact: true });
  await move.getByRole('radio', { name: 'Off' }).click();
  await expect.poll(permissions).toMatchObject({ move: 'off' });
  await permissionsSheet.getByRole('button', { name: 'Close' }).click();
  await expect(button(page, 'Copy')).toBeVisible();
  const registration = await registerAssistant(page, baseURL!);
  await page.goto(registration.url);
  await expect(button(page, 'Connect')).toBeVisible();
  await expect(page).toHaveURL(/\/connect\?authorize=/);
  await expect(page.getByRole('heading', { name: 'Connect Test assistant?' })).toBeInViewport();
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  const off = page.locator('dl > div').filter({ hasText: 'Off' });
  await expect(off).toContainText('Move cards');
  const details = page.locator('#permissions');
  const collapsedHeight = await details.evaluate((el) => el.clientHeight);
  await button(page, 'Show all 20').click();
  await expect(page.getByRole('listitem')).toHaveCount(20);
  await expect.poll(() => details.evaluate((el) => el.clientHeight)).toBeGreaterThan(collapsedHeight);
  await expect(off.getByText('Move cards', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  await button(page, 'Show summary').click();
  await expect(page.getByRole('listitem')).toHaveCount(0);
  await expect.poll(() => details.evaluate((el) => el.clientHeight)).toBe(collapsedHeight);
  const { sendTool, headers } = await finishConnection(page, registration);
  // The assistant sends a batch while the owner is typing a different card.
  await page.goto('/create?stack=' + stack.slug);
  const editor = page.locator('#create-front');
  const manual = 'Manual ' + randomUUID().slice(0, 8);
  const title = 'Proposed ' + randomUUID().slice(0, 8);
  await editor.fill(manual);
  const batch = await sendTool('submit_drafts', {
    stackId: stack.id,
    title,
    drafts: [{ front: 'Assistant suggestion' }],
  });
  expect(batch.received).toBe(1);
  expect(batch.reviewUrl).toBe(baseURL + '/drafts/' + batch.batchId);
  await expect(editor).toHaveText(manual);
  await expect(editor).toBeFocused();
  expect(await serverCards(page, stack.id)).toEqual([]);

  await page.goto(batch.reviewUrl);
  await expect(page.locator('.ac-dl')).toContainText('Assistant suggestion');
  await expect(page.locator('#create-front')).toHaveCount(0);
  await page.goto('/settings');
  await button(page, 'Edit').click();
  await move.getByRole('radio', { name: 'Ask' }).click();
  await expect.poll(permissions).toMatchObject({ move: 'ask' });
  await permissionsSheet.getByRole('button', { name: 'Close' }).click();
  const draft = await sendTool('create_cards', { stackId: stack.id, cards: [{ front: 'For review' }] });
  expect(draft.reviewUrl).toBe(baseURL + '/drafts/' + draft.batchId);
  expect(await serverCards(page, stack.id)).toEqual([]);
  await button(page, 'Edit').click();
  await direct.getByRole('radio', { name: 'On' }).click();
  await expect.poll(permissions).toMatchObject({ create: 'allow' });
  await permissionsSheet.getByRole('button', { name: 'Close' }).click();
  const added = await sendTool('create_cards', { stackId: stack.id, cards: [{ front: 'Direct' }] });
  expect(added.ids).toHaveLength(1);
  const editTarget = await makeStack(page, [{ front: 'Before' }]);
  const [card] = await serverCards(page, editTarget.id);
  const proposed = await sendTool('edit_cards', { cards: [{ id:card.id, front:'Approved' }] });
  await page.goto(proposed.url);
  await expect(button(page, 'Approve')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Review request' })).toBeInViewport();
  const nav = page.getByRole('navigation', { name: 'Main' });
  const folder = page.locator('.folder-words').filter({ hasText: stack.name });
  const activityOpen = button(page, 'Open History');
  const refresh = () => page.waitForResponse((r) => r.url().endsWith('/api/stacks') && r.ok());
  await expect(nav).toHaveCount(0);
  await expect(page.locator('pre.connection-details')).toContainText('Approved');
  await button(page, 'Approve').click();
  await expect(page.getByRole('heading', { name: 'Request approved' })).toBeVisible();
  await page.goto('/settings');
  await expect(activityOpen).toBeVisible();
  await nav.getByRole('button', { name: /Today/ }).click();
  await expect(folder).toContainText('1 card');
  await nav.getByRole('button', { name: 'Settings' }).click();
  await activityOpen.click();
  const activityDialog = page.getByRole('dialog', { name: 'History' });
  await checkSheet(page);
  const undo = activityDialog.getByRole('button', { name: `Undo: Added “Direct” to ${stack.name}` });
  await Promise.all([refresh(), undo.click()]);
  await expect.poll(() => serverCards(page, stack.id)).toEqual([]);
  await activityDialog.getByRole('button', { name: 'Close' }).click();
  await expect(activityDialog).toHaveCount(0);
  await nav.getByRole('button', { name: /Today/ }).click();
  await expect(folder).toContainText('Add cards to start');

  // While Today is open an external client creates a stack and targets it.
  const created = await sendTool('create_stack', { name: 'Camera ' + randomUUID().slice(0, 8) });
  await sendTool('submit_drafts', { stackId: created.id, title: created.name, drafts: [{ front: 'F-stop?' }] });
  await nav.getByRole('button', { name: /Drafts/ }).click();
  await page.locator('.draft-inbox').getByText(created.name, { exact: true }).click();
  await expect(page.getByLabel('Stack', { exact: true })).toHaveValue(created.id);
  await expect(page.locator('.ac-main')).toBeEnabled();
  await button(page, 'Back').click();
  await nav.getByRole('button', { name: /Today/ }).click();
  await expect(page.locator('.folder-words').filter({ hasText: created.name })).toContainText('Add cards to start');
  const external = await sendTool('create_stack', { name: 'External ' + randomUUID().slice(0, 8) });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.folder-words').filter({ hasText: external.name })).toContainText('Add cards to start');
  await button(page, 'Edit ' + external.name).click();
  await expect(page.getByText('No cards in this stack yet.')).toBeVisible();
  const change = await sendTool('create_cards', { stackId: external.id, cards: [{ front: 'Added remotely' }] });
  expect(change.ids).toHaveLength(1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Added remotely', { exact: true })).toBeVisible();
  await button(page, 'Back').click();
  await nav.getByRole('button', { name: 'Stats' }).click();
  const health = page.getByRole('button');
  await expect(health.getByText(external.name, { exact: true })).toBeVisible();
  const another = await sendTool('create_stack', { name: 'Stats ' + randomUUID().slice(0, 8) });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(health.getByText(another.name, { exact: true })).toBeVisible();
  await nav.getByRole('button', { name: 'Settings' }).click();
  await button(page, 'Edit').click();
  await direct.getByRole('radio', { name: 'Off' }).click();
  await expect.poll(permissions).toMatchObject({ create: 'off' });
  await permissionsSheet.getByRole('button', { name: 'Close' }).click();
  await expect(permissionsSheet).toHaveCount(0);
  const assistantsRow = page.locator('#settings-connections .lib-line').filter({ hasText: 'Assistants' });
  await expect(assistantsRow).toBeVisible();
  await assistantsRow.getByRole('button', { name: 'Open' }).click();
  const assistantsDialog = page.getByRole('dialog', { name: 'Assistants' });
  await checkSheet(page);
  await assistantsDialog.getByRole('button', { name: 'Disconnect Test assistant' }).click();
  await checkSheet(page);
  const disconnect = page.getByRole('dialog', { name: 'Disconnect Assistant' });
  await expect(disconnect.getByText('Disconnect “Test assistant”?')).toBeVisible();
  await disconnect.getByRole('button', { name: 'Cancel' }).click();
  await expect(assistantsDialog.getByRole('button', { name: 'Disconnect Test assistant' })).toBeVisible();
  await checkSheet(page);
  await assistantsDialog.getByRole('button', { name: 'Disconnect Test assistant' }).click();
  await disconnect.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(assistantsDialog.getByText('No assistants connected.')).toBeVisible();
  await checkSheet(page);
  await assistantsDialog.getByRole('button', { name: 'Close' }).click();
  await expect(assistantsDialog).toHaveCount(0);
  await expect(assistantsRow).toHaveCount(0);
  await expect(button(page, 'Edit')).toBeFocused();
  expect((await page.request.get('/mcp', { headers })).status()).toBe(401);
  await server.click();
  await page.getByRole('dialog', { name: 'Turn Off MCP Server' }).getByRole('button', { name: 'Turn Off' }).click();
  await expect(server).not.toBeChecked();

  // A submitted batch belongs to the account, even after disconnection.
  await page.goto('/');
  const { batches } = await (await page.request.get('/api/library/drafts')).json();
  const waiting = batches.reduce((n: number, b: { count: number }) => n + b.count, 0);
  expect(waiting).toBeGreaterThan(0);
  await expect(nav.getByRole('button', { name: /Drafts/ })).toContainText(String(waiting));
  await nav.getByRole('button', { name: /Drafts/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(manual, { exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 640 });
  const edit = button(page, 'Edit ' + title);
  const position = await edit.evaluate((el) =>
    Array.from(el.closest('.draft-inbox')!.children).indexOf(el.closest('.ix-rw')!),
  );
  await edit.click();
  const field = page.getByLabel('Batch title');
  await expect(field).toBeFocused();
  await field.press('Escape');
  await edit.click();
  const long = title.padEnd(80, 'a');
  await field.fill(long);
  await button(page, 'Confirm rename').click();
  await expect(button(page, 'Edit ' + long)).toBeInViewport();
  await expect(page.locator('.draft-inbox > .ix-rw').nth(position)).toContainText(long);
  await expect(button(page, 'Discard ' + long)).toBeInViewport();
  await button(page, 'Discard ' + long).click();
  const discard = page.getByRole('dialog', { name: 'Move to Trash?' });
  await expect(discard).toContainText(long);
  await checkSheet(page);
  await discard.getByRole('button', { name: 'Cancel' }).click();
  await expect(discard).toHaveCount(0);
  await button(page, 'Discard ' + long).click();
  await discard.getByRole('button', { name: 'Discard' }).click();
  await expect(button(page, 'Edit ' + long)).toHaveCount(0);
  await nav.getByRole('button', { name: 'Settings' }).click();
  await page.locator('button[aria-haspopup="dialog"]').filter({ hasText: 'Trash' }).click();
  await checkSheet(page);
  await button(page, 'Restore ' + long).click();
  await expect(button(page, 'Restore')).toBeInViewport();
  await checkSheet(page);
  await button(page, 'Restore').click();
  await expect(button(page, 'Restore')).toHaveCount(0);
  await expect(button(page, 'Restore ' + long)).toHaveCount(0);
  await button(page, 'Close').click();
  await nav.getByRole('button', { name: /Drafts/ }).click();
  await page.locator('.draft-inbox').getByText(long, { exact: true }).click();
  await expect(page.locator('.ac-dl')).toContainText('Assistant suggestion');
  await page.locator('.ac-main').click();
  await expect
    .poll(async () => (await serverCards(page, stack.id)).map((c) => c.front))
    .toEqual(['Assistant suggestion']);
});

test('the whole writing surface focuses the visible side of the card', async ({ page }) => {
  const stack = await makeStack(page, []);
  await page.goto('/create?stack=' + stack.slug);
  for (const side of ['front', 'back']) {
    if (side === 'back') await page.getByRole('radio', { name: 'Back' }).click();
    const editor = page.locator('#create-' + side);
    const paper = page.locator('.ac-face.' + side);
    await editor.evaluate((el) => (el as HTMLElement).blur());
    await paper.click({ position: { x: 24, y: 25 } });
    await expect(editor).toBeFocused();
    const center = await editor.evaluate((el) => {
      const r = el.getBoundingClientRect(),
        face = el.closest('.ac-face')!.getBoundingClientRect();
      return Math.hypot(r.x + r.width / 2 - face.x - face.width / 2, r.y + r.height / 2 - face.y - face.height / 2);
    });
    expect(center).toBeLessThan(1);
    await page.keyboard.type(side);
    await expect(editor).toHaveText(side);
    await paper.click({ position: { x: 80, y: 60 } });
    await page.keyboard.type('!');
    await expect(editor).toHaveText(side + '!');
  }
});

test('Drafts and Trash settings save on blur and Enter without an extra step', async ({ page }) => {
  await page.goto('/settings');
  const limits = page.locator('#settings-library');
  const batches = limits.getByLabel('Batch limit');
  const days = limits.getByLabel('Keep in Trash');
  await expect(limits.getByRole('button')).toHaveCount(0);
  await expect(batches).toHaveClass(/no-spinner/);
  await batches.fill('101');
  await days.fill('32');
  await days.press('Enter');
  const get = async () => (await page.request.get('/api/library/settings')).json();
  await expect.poll(get).toMatchObject({ maxBatches: 101, retention: 32 });
  await page.reload();
  await expect(batches).toHaveValue('101');
  await expect(days).toHaveValue('32');
  await batches.fill('100');
  await days.fill('30');
  await days.press('Enter');
  await expect.poll(get).toMatchObject({ maxBatches: 100, retention: 30 });
});

async function reviewFixture(page: Page, fronts: string[]) {
  const response = await page.request.post('/api/library/drafts/copy', {
    data: {
      requestId: randomUUID(),
      notes: '',
      style: 'mixed',
      stackId: null,
      newStackName: null,
      drafts: fronts.map((front) => ({
        front,
        back: 'Answer',
        hint: '',
        hintOn: false,
        off: false,
        frontImageId: null,
        backImageId: null,
      })),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).id as string;
}

test('Drafts and draft review use the same heading style and margins as Stats', async ({ page }) => {
  const id = await reviewFixture(page, ['Sample card']);
  const heading = async (path: string) => {
    await page.goto(path);
    const title = page.locator('.screen-layer:not(.screen-layer-clip, .screen-layer-pending) h1');
    await expect(title).toBeVisible();
    return title.evaluate((el) => {
      const style = getComputedStyle(el);
      const row = el.closest('.ac-top') ?? el;
      return {
        left: row.getBoundingClientRect().left,
        top: el.getBoundingClientRect().top,
        font: style.font,
        spacing: style.letterSpacing,
      };
    });
  };
  const stats = await heading('/stats');
  expect(await heading('/drafts')).toEqual(stats);
  expect(await heading('/drafts/' + id)).toEqual(stats);
});

test('closing draft editors repeatedly returns Add Cards to its original position', async ({ page, isMobile }) => {
  await page.setViewportSize({ width: isMobile ? 390 : 1280, height: 980 });
  const id = await reviewFixture(page, ['One', 'Two', 'Three', 'Four', 'Five']);
  await page.goto('/drafts/' + id);
  const add = button(page, 'Add 5 Cards');
  await expect(add).toBeVisible();
  await page.waitForTimeout(600);
  const start = (await add.boundingBox())!.y;
  for (const front of ['One', 'One', 'Three']) {
    const row = page.locator('[data-draft]', { hasText: front });
    await row.getByText(front, { exact: true }).click();
    await expect(row).toHaveClass(/\bfocus\b/);
    await page.waitForTimeout(650);
    await page.locator('.ac-top h1').click();
    await expect(row).not.toHaveClass(/\bfocus\b/);
    await page.waitForTimeout(650);
    expect((await add.boundingBox())!.y).toBeCloseTo(start, 0);
    expect(await page.locator('.ac-tail').evaluate((el) => el.clientHeight)).toBe(0);
  }
});

test('closing the last draft in a long list preserves scroll until the user scrolls up', async ({ page }) => {
  const id = await reviewFixture(
    page,
    Array.from({ length: 20 }, (_, i) => 'Question ' + i),
  );
  await page.goto('/drafts/' + id);
  const last = page.getByText('Question 19', { exact: true });
  await expect(last).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await last.click();
  await page.waitForTimeout(650);
  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(0);
  await page.mouse.click(5, 200);
  await expect(page.locator('[data-draft].focus')).toHaveCount(0);
  await page.waitForTimeout(650);
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - before)).toBeLessThanOrEqual(1);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('.ac-tail')).toHaveCSS('height', '0px');
});

test('an unassigned batch needs a destination and Later survives adding other cards', async ({ page }) => {
  const stack = await makeStack(page, []);
  const id = await reviewFixture(page, ['One', 'Two']);
  await page.goto('/drafts/' + id);
  await expect(page.locator('.ac-main')).toBeDisabled();
  await page.getByLabel('Stack', { exact: true }).selectOption(stack.id);
  await page.getByText('Two', { exact: true }).click();
  await button(page, 'Later').click();
  await expect(page.locator('.ac-main')).toHaveText('Add 1 Card');
  await page.locator('.ac-main').click();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['One']);
  await page.reload();
  await expect(page.locator('.ac-dl')).not.toContainText('One');
  await page.getByText('Two', { exact: true }).click();
  await button(page, 'Kept for later').click();
  await page.locator('.ac-main').click();
  await expect(page).toHaveURL(/\/drafts$/);
  expect((await serverCards(page, stack.id)).map((c) => c.front).sort()).toEqual(['One', 'Two']);
});

test('draft review follows the stack chosen on another device', async ({ page }) => {
  const first = await makeStack(page, []);
  const second = await makeStack(page, []);
  const id = await reviewFixture(page, ['Owl']);
  const path = '/api/library/drafts/' + id;
  const choose = async (stackId: string | null, newStackName: string | null) => {
    const { revision } = await (await page.request.get(path)).json();
    expect((await page.request.patch(path + '/target', { data: { stackId, newStackName, revision } })).ok()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  await choose(first.id, null);
  await page.goto('/drafts/' + id);
  const stack = page.getByLabel('Stack', { exact: true });
  await expect(stack).toHaveValue(first.id);
  await choose(null, 'New bird stack');
  await expect(stack.locator('.dd-key')).toContainText('New bird stack');
  await choose(second.id, null);
  await expect(stack).toHaveValue(second.id);
  await page.locator('.ac-main').click();
  await expect.poll(async () => (await serverCards(page, second.id)).map((c) => c.front)).toEqual(['Owl']);
  expect(await serverCards(page, first.id)).toHaveLength(0);
});

test('Later protects a draft when the chosen stack already has its front', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capital?', back: 'Madrid' }]);
  const id = await reviewFixture(page, ['Capital?', 'New card']);
  await page.goto('/drafts/' + id);
  await page.getByText('Capital?', { exact: true }).click();
  await button(page, 'Later').click();
  await page.getByLabel('Stack', { exact: true }).selectOption(stack.id);
  await expect(page.locator('.ac-main')).toHaveText('Add 1 Card');
  await page.locator('.ac-main').click();
  await expect(page.locator('.ac-dl')).not.toContainText('New card');
  await page.reload();
  await expect(page.locator('.ac-dl')).toContainText('Answer');
  await page.getByText('Capital?', { exact: true }).click();
  await button(page, 'Kept for later').click();
  await button(page, 'Put this draft back').click();
  await page.locator('.ac-main').click();
  await expect(page).toHaveURL(/\/drafts$/);
  expect((await serverCards(page, stack.id)).map((c) => c.back).sort()).toEqual(['Answer', 'Answer', 'Madrid']);
});

test('a concurrent edit can be recovered without overwriting the other device', async ({ page }) => {
  const id = await reviewFixture(page, ['Original']);
  const path = '/api/library/drafts/' + id;
  await page.goto('/drafts/' + id);
  await expect(page.locator('.ac-dl')).toContainText('Original');
  const get = async () => (await page.request.get(path)).json();
  const [row] = (await get()).drafts;
  const changed = await page.request.patch(path + '/items/' + row.id, {
    data: { revision: row.revision, front: 'Newer edit' },
  });
  expect(changed.ok()).toBe(true);
  await button(page, 'Leave this draft out').click();
  await button(page, 'Save a separate copy').click();
  await expect(page).toHaveURL(/\/drafts$/);
  expect((await get()).drafts[0].front).toBe('Newer edit');
  const list = await (await page.request.get('/api/library/drafts')).json();
  const copy = list.batches[0];
  expect(copy.id).not.toBe(id);
  expect((await (await page.request.get('/api/library/drafts/' + copy.id)).json()).drafts[0]).toMatchObject({
    front: 'Original',
    off: true,
  });
});

test('a deleted stack and its cards return from Settings', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Return this card', back: 'Answer' }]);
  await page.goto('/stacks/' + stack.slug + '/edit');
  await button(page, 'More for ' + stack.name).click();
  await page.getByRole('menuitem', { name: /Delete Stack/i }).click();
  await button(page, 'Delete Stack').click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto('/settings');
  await page.locator('button[aria-haspopup="dialog"]').filter({ hasText: 'Trash' }).click();
  await button(page, 'Restore ' + stack.name).click();
  await expect(page.getByText('Return this card', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(0);
  await button(page, 'Restore').click();
  await expect(button(page, 'Restore')).toHaveCount(0);
  await expect(button(page, 'Restore ' + stack.name)).toHaveCount(0);
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['Return this card']);
});

test('signing in from a review link returns to that batch', { tag: '@once' }, async ({ page }) => {
  const id = await reviewFixture(page, ['Behind the passkey']);
  await prepareSignIn(page);
  await page.goto('/drafts/' + id);
  await expect(page.getByText('Behind the passkey')).toHaveCount(0);
  await button(page, 'Sign in with Passkey').click();
  await expect(page.locator('.ac-dl')).toContainText('Behind the passkey');
  await expect(page).toHaveURL(new RegExp('/drafts/' + id + '$'));
});

test('draft edits retry after a connection loss', { tag: '@once' }, async ({ page }) => {
  const id = await reviewFixture(page, ['Waiting']);
  await page.goto('/drafts/' + id);
  await page.route('**/api/library/drafts/' + id + '/items/*', (route) => route.abort(), { times: 1 });
  await button(page, 'Leave this draft out').click();
  const status = page.getByText(/Waiting for connection/);
  await expect(status).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(status).toHaveCount(0);
  await page.reload();
  await expect(button(page, 'Put this draft back')).toBeVisible();
});

test('a long card front can be restored without sending it as a stack name', async ({ page }) => {
  const front = 'Long question ' + randomUUID().repeat(3);
  const stack = await makeStack(page, [{ front, back: 'Answer' }]);
  const [card] = await serverCards(page, stack.id);
  const result = await page.request.delete('/api/cards/' + card.id);
  expect(result.ok()).toBe(true);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/settings');
  await page.locator('button[aria-haspopup="dialog"]').filter({ hasText: 'Trash' }).click();
  await button(page, 'Restore ' + front.slice(0, 100)).click();
  await expect(button(page, 'Restore')).toBeInViewport();
  await checkSheet(page);
  await button(page, 'Restore').click();
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => c.front)).toEqual([front]);
});

test('Trash and MCP Permissions keep Settings in position and use one sheet entrance', async ({ page }, info) => {
  test.setTimeout(45_000);
  const desktop = info.project.name === 'desktop';
  if (!desktop) await page.setViewportSize({ width: 320, height: 680 });
  await page.goto('/settings');
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  const server = page.getByRole('switch', { name: 'MCP Server' });
  const enabled = await server.isChecked();
  if (!enabled) await server.click();
  await expect(button(page, 'Edit')).toBeVisible();
  for (const [section, trigger, title] of [
    ['History and Trash', 'Open Trash', 'Trash'],
    ['Connections', 'Edit', 'MCP Permissions'],
  ]) {
    const link = nav.getByRole('link', { name: section, exact: true });
    if (desktop) {
      await link.click();
      await expect(link).toHaveAttribute('aria-current', 'location');
      await expect(page.getByRole('heading', { name: section, exact: true })).toBeInViewport();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    await button(page, trigger).scrollIntoViewIfNeeded();
    await page.waitForTimeout(800);
    const y = await page.evaluate(() => window.scrollY);
    const before = desktop ? await nav.boundingBox() : null;
    await page.evaluate(() => {
      const frames: { scale: number; top: number; height: number; sidebar?: number }[] = [];
      Object.assign(window, { sheetFrames: frames });
      const start = performance.now();
      const sample = () => {
        const panel = document.querySelector('[role=dialog]');
        const rect = panel?.getBoundingClientRect();
        if (panel && rect)
          frames.push({
            scale: new DOMMatrix(getComputedStyle(panel).transform).a,
            top: rect.top,
            height: rect.height,
            sidebar: document.querySelector('.settings-nav')?.getBoundingClientRect().top,
          });
        if (performance.now() - start < 800) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await button(page, trigger).click();
    const sheet = page.getByRole('dialog', { name: title });
    await expect(sheet).toBeVisible();
    await checkSheet(page);
    await page.waitForTimeout(850);
    const frames = await page.evaluate(
      () => (window as any).sheetFrames as { scale: number; top: number; height: number; sidebar: number }[],
    );
    expect(frames.length).toBeGreaterThan(5);
    expect(frames.every((f) => f.scale === 1)).toBe(true);
    expect(new Set(frames.map((f) => Math.round(f.top))).size).toBeGreaterThan(3);
    // Fractional translations can put identical heights on either side of a half pixel.
    const heights = frames.map((f) => f.height);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(0.01);
    if (desktop) {
      expect(frames.every((f) => Math.abs(f.sidebar - before!.y) < 1)).toBe(true);
      await expect(link).toHaveAttribute('aria-current', 'location');
    }
    if (section === 'Connections') {
      const group = sheet.getByRole('radiogroup', { name: 'Move cards' });
      await expect(sheet.getByRole('combobox')).toHaveCount(0);
      const thumb = group.locator('.seg-thumb');
      await group.scrollIntoViewIfNeeded();
      const start = await thumb.boundingBox();
      await page.route('**/api/connections/permissions', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 450));
        await route.continue();
      });
      const off = group.getByRole('radio', { name: 'Off' });
      await off.click();
      await expect(off).toBeChecked();
      await expect.poll(() => thumb.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0);
      await expect.poll(async () => (await thumb.boundingBox())!.x).toBeLessThan(start!.x - 1);
      await off.press('ArrowRight');
      await expect(group.getByRole('radio', { name: 'Ask' })).toBeChecked();
      await expect.poll(async () => (await thumb.boundingBox())!.x).toBeCloseTo(start!.x, 0);
      await expect(button(page, trigger)).not.toHaveAttribute('aria-disabled', 'true');
      expect((await (await page.request.get('/api/connections')).json()).policy.rights.move).toBe('ask');
    }
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - y)).toBeLessThanOrEqual(1);
    if (desktop) await expect(button(page, trigger)).toBeFocused();
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button(page, 'Edit').click();
  const panel = page.getByRole('dialog', { name: 'MCP Permissions' });
  await expect(panel).toHaveAttribute('data-state', 'open');
  await expect(panel).toHaveCSS('transform', 'none');
  expect(
    await panel
      .locator('.seg-thumb')
      .first()
      .evaluate((el) => parseFloat(getComputedStyle(el).transitionDuration)),
  ).toBeLessThan(0.001);
  await panel.getByRole('button', { name: 'Close' }).click();
  await expect(panel).toHaveCount(0);
  if (!enabled) {
    await server.click();
    await page.getByRole('dialog', { name: 'Turn Off MCP Server' }).getByRole('button', { name: 'Turn Off' }).click();
    await expect(server).not.toBeChecked();
  }
});

test('Trash gives each deletion its own confirmation view and Back preserves the selection', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Remove this card' }, { front: 'Keep this card' }]);
  expect((await page.request.delete('/api/stacks/' + stack.id)).ok()).toBe(true);
  await page.goto('/settings');
  const dialog = page.getByRole('dialog', { name: 'Trash' });
  const restore = button(page, 'Restore ' + stack.name);
  const remove = button(page, 'Permanently delete ' + stack.name);
  const back = dialog.getByRole('button', { name: 'Back', exact: true });
  const confirm = dialog.getByRole('button', { name: 'Delete', exact: true });
  const empty = button(page, 'Empty Trash');
  const card = dialog.getByRole('checkbox', { name: 'Remove this card' });
  await button(page, 'Open Trash').click();
  await remove.click();
  await expect(confirm).toBeVisible();
  await expect(restore).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await checkSheet(page);
  await back.click();
  await restore.click();
  await expect(button(page, 'Restore all')).toBeVisible();
  await card.check();
  await expect(button(page, 'Restore 1')).toBeVisible();
  await button(page, 'Delete selected permanently').click();
  await expect(confirm).toBeVisible();
  await expect(card).toHaveCount(0);
  await back.click();
  await expect(card).toBeChecked();
  await button(page, 'Delete selected permanently').click();
  await confirm.click();
  await restore.click();
  await expect(dialog.getByRole('checkbox', { name: 'Keep this card' })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(button(page, 'Restore')).toBeVisible();
  await back.click();
  await remove.click();
  await confirm.click();
  await expect(dialog.locator('.trash-rows')).toBeVisible();
  await expect(restore).toHaveCount(0);

  const other = await makeStack(page, [{ front: 'Empty Trash test' }]);
  expect((await page.request.delete('/api/stacks/' + other.id)).ok()).toBe(true);
  await button(page, 'Close').click();
  await expect(dialog).toHaveCount(0);
  await button(page, 'Open Trash').click();
  await empty.click();
  await expect(dialog.getByText('Empty Trash permanently?')).toBeVisible();
  await expect(dialog.locator('.trash-rows')).toHaveCount(0);
  await back.click();
  await expect(button(page, 'Restore ' + other.name)).toBeVisible();
  await empty.click();
  await confirm.click();
  await expect(dialog.getByText('Trash is empty.')).toBeVisible();
});

test('restoring a stack with a reused name keeps both stacks without a rename field', async ({ page }) => {
  const original = await makeStack(page, [{ front: 'Original card' }]);
  expect((await page.request.delete('/api/stacks/' + original.id)).ok()).toBe(true);
  const replacement = await makeStack(page, [], original.name);
  await page.goto('/settings');
  await button(page, 'Open Trash').click();
  await button(page, 'Restore ' + original.name).click();
  await expect(button(page, 'Restore')).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(0);
  await button(page, 'Restore').click();
  await expect
    .poll(async () => (await (await page.request.get('/api/stacks')).json()).stacks)
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: original.id, name: original.name + ' (2)' }),
        expect.objectContaining({ id: replacement.id, name: original.name }),
      ]),
    );
});

test.describe('Popup text at fractional display scaling', () => {
  test.use({ deviceScaleFactor: 1.25 });
  test('the last frame and the resting permissions panel render identical text', async ({ page }) => {
    await page.goto('/settings');
    const server = page.getByRole('switch', { name: 'MCP Server' });
    const enabled = await server.isChecked();
    if (!enabled) await server.click();
    // Geometry alone misses the browser repainting glyphs as a transform ends.
    await page.evaluate(() => {
      function pause(event: TransitionEvent) {
        const panel = event.target;
        if (!(panel instanceof HTMLElement) || !panel.matches('.sheet-panel')) return;
        if (!['top', 'transform'].includes(event.propertyName)) return;
        document.removeEventListener('transitionrun', pause);
        const slide = panel
          .getAnimations()
          .find((a) => a instanceof CSSTransition && a.transitionProperty === event.propertyName)!;
        slide.pause();
        slide.currentTime = Number(slide.effect!.getTiming().duration) - 10;
      }
      document.addEventListener('transitionrun', pause);
    });
    await button(page, 'Edit').click();
    const sheet = page.getByRole('dialog', { name: 'MCP Permissions' });
    await expect
      .poll(() => sheet.evaluate((el) => el.getAnimations().some((a) => a.playState === 'paused')))
      .toBe(true);
    await page.waitForTimeout(400);
    const { x, y, width, height } = (await sheet.boundingBox())!;
    const clip = {
      x: Math.ceil(x) + 16,
      y: Math.ceil(y) + 16,
      width: Math.floor(width) - 32,
      height: Math.floor(height) - 32,
    };
    const before = await page.screenshot({ clip });
    await sheet.evaluate((el) =>
      el
        .getAnimations()
        .find((a) => a.playState === 'paused')!
        .finish(),
    );
    await page.waitForTimeout(350);
    const after = await page.screenshot({ clip });
    expect(after.equals(before)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    if (!enabled) {
      await server.click();
      await page.getByRole('dialog', { name: 'Turn Off MCP Server' }).getByRole('button', { name: 'Turn Off' }).click();
      await expect(server).not.toBeChecked();
    }
  });
});

test('standalone approval shows a card and reveals all cards in a stack before trashing', async ({ page, baseURL }) => {
  await page.request.patch('/api/connections/admin', { data: { enabled: true } });
  const registration = await registerAssistant(page, baseURL!);
  await page.goto(registration.url);
  const { sendTool } = await finishConnection(page, registration);
  const stack = await makeStack(
    page,
    Array.from({ length: 24 }, (_, i) => ({
      front: 'Planet ' + (i + 1),
      back: 'Venus',
    })),
    'Astronomy ' + randomUUID().slice(0, 6),
  );
  const [card] = await serverCards(page, stack.id);
  const first = await sendTool('trash_cards', { cardIds: [card.id] });
  await page.goto('/settings');
  await page.getByRole('link', { name: /Review · Test assistant/ }).click();
  await expect(page).toHaveURL(first.url);
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Move this card to Trash?' })).toBeVisible();
  await expect(page.locator('dl')).toContainText(card.front);
  await expect(page.locator('dl')).toContainText('Venus');
  await expect(page.locator('time')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await button(page, 'Decline').click();
  await expect(page.getByRole('heading', { name: 'Request declined' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('already handled');
  expect(await serverCards(page, stack.id)).toHaveLength(24);

  const next = await sendTool('trash_cards', { cardIds: [card.id] });
  await prepareSignIn(page);
  await page.goto(next.url);
  await button(page, 'Sign in with Passkey').click();
  await expect(page).toHaveURL(next.url);
  await button(page, 'Move to Trash').click();
  await expect(page.getByRole('heading', { name: 'Card moved to Trash' })).toBeVisible();
  expect(await serverCards(page, stack.id)).toHaveLength(23);

  const second = await sendTool('trash_stack', { stackId: stack.id });
  await page.goto(second.url);
  await expect(page.getByRole('heading', { name: 'Move this stack to Trash?' })).toBeVisible();
  await expect(page.locator('dl')).toContainText(stack.name);
  const list = page.locator('#card-reveal');
  await expect(list).toHaveAttribute('inert', '');
  const open = button(page, 'Show all');
  const duration = await open.evaluate(async (el) => {
    (el as HTMLButtonElement).click();
    await Promise.resolve();
    return document.getElementById('card-reveal')!.getAnimations()[0]?.effect?.getTiming().duration;
  });
  expect(duration).toBe(320);
  await expect(list.getByRole('listitem')).toHaveCount(23);
  await expect.poll(() => list.evaluate((el) => el.getAnimations().length)).toBe(0);
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  await button(page, 'Hide').click();
  await expect.poll(() => list.evaluate((el) => el.clientHeight)).toBe(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
  await open.click();
  expect(await list.evaluate((el) => el.getAnimations().length)).toBe(0);
  await button(page, 'Move to Trash').click();
  await expect(page.getByRole('heading', { name: 'Stack moved to Trash' })).toBeVisible();
  expect((await (await page.request.get('/api/stacks')).json()).stacks).not.toContainEqual(
    expect.objectContaining({ id: stack.id }),
  );
  await page.goto('/settings');
  await page.locator('#settings-connections .lib-line').filter({ hasText: 'Assistants' }).getByRole('button', { name: 'Open' }).click();
  const assistants = page.getByRole('dialog', { name: 'Assistants' });
  await assistants.getByRole('button', { name: 'Disconnect Test assistant' }).click();
  await page.getByRole('dialog', { name: 'Disconnect Assistant' }).getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(assistants.getByText('No assistants connected.')).toBeVisible();
});

test('assistant newStackName shows in Drafts and review, can be changed, and merges matching batches into one stack', { tag: '@once' }, async ({ page, baseURL }) => {
  await page.request.patch('/api/connections/admin', { data: { enabled: true } });
  const registration = await registerAssistant(page, baseURL!);
  await page.goto(registration.url);
  const { sendTool } = await finishConnection(page, registration);

  const stackName = 'Japanese ' + randomUUID().slice(0, 6);
  await sendTool('submit_drafts', {
    newStackName: stackName,
    title: 'Batch one ' + stackName,
    drafts: [{ front: 'Neko', back: 'Cat' }],
  });
  await sendTool('submit_drafts', {
    newStackName: '  ' + stackName.toLowerCase() + '  ',
    title: 'Batch two ' + stackName,
    drafts: [{ front: 'Inu', back: 'Dog' }],
  });

  // Neither batch has created the stack yet.
  const beforeStacks = ((await (await page.request.get('/api/stacks')).json()) as { stacks: { name: string }[] }).stacks;
  expect(beforeStacks.some((s) => s.name === stackName)).toBe(false);

  await page.goto('/drafts');
  const row1 = page.locator('.draft-inbox .batch-title', { hasText: 'Batch one ' + stackName });
  await expect(row1).toContainText(stackName);
  await row1.click();

  // Review pre-fills the proposed new stack name (textbox when no stacks exist yet, or Stack combobox with "New").
  const stackPicker = page.getByRole('combobox', { name: 'Stack' });
  if (beforeStacks.length === 0) {
    await expect(page.getByRole('textbox', { name: 'New stack name' })).toHaveValue(stackName);
  } else {
    await expect(stackPicker.locator('.dd-key')).toContainText(stackName);
    await expect(stackPicker.locator('.dd-key .dd-tag')).toHaveText('New');
  }

  await page.locator('.ac-main').click();
  await expect(page).toHaveURL(/\/drafts$/);

  // Opening the second batch resolves to the newly created stack (no "New" tag) and adds to the same stack.
  const row2 = page.locator('.draft-inbox .batch-title', { hasText: 'Batch two ' + stackName });
  await row2.click();
  await expect(stackPicker.locator('.dd-key')).toContainText(stackName);
  await expect(stackPicker.locator('.dd-key .dd-tag')).toHaveCount(0);
  await page.locator('.ac-main').click();
  await expect(page).toHaveURL(/\/drafts$/);

  const afterStacks = ((await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string; name: string; totalCards: number }[] }).stacks;
  const matching = afterStacks.filter((s) => s.name.toLowerCase() === stackName.toLowerCase());
  expect(matching).toHaveLength(1);
  expect(matching[0].totalCards).toBe(2);

  // A proposed new stack name can also be changed to another stack in review.
  const customName = 'Renameable ' + randomUUID().slice(0, 6);
  await sendTool('submit_drafts', {
    newStackName: customName,
    title: 'Batch three ' + customName,
    drafts: [{ front: 'Tori', back: 'Bird' }],
  });
  await page.goto('/drafts');
  await page.locator('.draft-inbox .batch-title', { hasText: 'Batch three ' + customName }).click();
  await expect(stackPicker).toContainText(customName);
  await stackPicker.selectOption(matching[0].id);
  await expect(stackPicker).toContainText(stackName);
  await page.locator('.ac-main').click();
  await expect(page).toHaveURL(/\/drafts$/);
  const finalStacks = ((await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string; name: string; totalCards: number }[] }).stacks;
  expect(finalStacks.some((s) => s.name === customName)).toBe(false);
  expect(finalStacks.find((s) => s.id === matching[0].id)?.totalCards).toBe(3);

  await page.goto('/settings');
  await page.locator('#settings-connections .lib-line').filter({ hasText: 'Assistants' }).getByRole('button', { name: 'Open' }).click();
  const assistants = page.getByRole('dialog', { name: 'Assistants' });
  await assistants.getByRole('button', { name: 'Disconnect Test assistant' }).click();
  await page.getByRole('dialog', { name: 'Disconnect Assistant' }).getByRole('button', { name: 'Disconnect', exact: true }).click();
});

test('Assistants and History popups scroll under a sticky heading and keep action buttons compact on small phones', { tag: '@once' }, async ({ page }) => {
  const now = Date.now();
  const connections = Array.from({ length: 14 }, (_, i) => ({
    id: `conn_${i}`,
    name: `Assistant ${i + 1}`,
    domain: `assistant-${i + 1}.example.com`,
    createdAt: now - i * 86_400_000,
    clientId: `https://assistant-${i + 1}.example.com/client.json`,
  }));
  const activity = Array.from({ length: 16 }, (_, i) => ({
    id: `act_${i}`,
    name: i % 2 === 0 ? 'Claude' : 'ChatGPT',
    connectionId: 'conn_0',
    icon: 'edit',
    parts: [{ label: 'Cards', value: 'One, Two' }],
    summary: `Edited ${i + 1} cards in Stack ${i + 1}`,
    time: now - i * 3_600_000,
    undoable: i < 4,
    undone: i >= 4,
  }));
  await page.route('**/api/connections', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        allowed: true,
        url: 'https://reverb.example.com/mcp',
        connections,
        policy: {
          revision: 1,
          rights: {
            library: 'allow',
            progress: 'allow',
            submit: 'allow',
            edit_drafts: 'ask',
            other_drafts: 'off',
            create: 'off',
            edit_cards: 'ask',
            move: 'ask',
            suspend: 'ask',
            create_stack: 'ask',
            manage_stack: 'ask',
            study_options: 'ask',
            trash: 'ask',
            undo: 'ask',
            media: 'ask',
            transfer: 'ask',
            free_study: 'allow',
            rate: 'ask',
            auto_grade: 'off',
          },
        },
        blocked: [],
      },
    }),
  );
  await page.route('**/api/history', (route) => route.fulfill({ json: { activity } }));

  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto('/settings');
  const conn = page.locator('#settings-connections');
  await expect(conn.getByText('Member access')).toHaveCount(0);

  for (const [openBtn, title, btnName, row] of [
    [conn.locator('.lib-line').filter({ hasText: 'Assistants' }).getByRole('button', { name: 'Open' }), 'Assistants', 'Disconnect Assistant 1', 'lib-line'],
    [button(page, 'Open History'), 'History', 'Undo: Edited 1 cards in Stack 1', 'history-row'],
  ] as const) {
    await openBtn.click();
    const dialog = page.getByRole('dialog', { name: title });
    await checkSheet(page);
    const actionBtn = dialog.getByRole('button', { name: btnName }).first();
    const [rowBox, btnBox] = await Promise.all([
      actionBtn.locator('xpath=ancestor::div[contains(@class,"' + row + '")]').boundingBox(),
      actionBtn.boundingBox(),
    ]);
    // Compact button at the right, not full-width.
    expect(btnBox!.width).toBeLessThan(rowBox!.width * 0.5);
    expect(btnBox!.x + btnBox!.width).toBeGreaterThan(rowBox!.x + rowBox!.width - 16);

    // Long list scrolls inside popup while heading stays sticky.
    const metrics = await dialog.evaluate((panel) => {
      const heading = panel.querySelector('.sheet-heading')!;
      const scrollable = panel.scrollHeight > panel.clientHeight;
      panel.scrollTop = 100;
      const midTop = heading.getBoundingClientRect().top;
      panel.scrollTop = 240;
      const afterTop = heading.getBoundingClientRect().top;
      const panelTop = panel.getBoundingClientRect().top;
      return { scrollable, scrollTop: panel.scrollTop, midTop, afterTop, panelTop };
    });
    expect(metrics.scrollable).toBe(true);
    expect(metrics.scrollTop).toBeGreaterThan(100);
    expect(Math.abs(metrics.afterTop - metrics.midTop)).toBeLessThan(2);
    expect(metrics.afterTop).toBeGreaterThanOrEqual(metrics.panelTop - 2);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});

test('MCP Access in Edit Member asks before it turns off and agrees with MCP Server', { tag: '@once' }, async ({ page, browser }) => {
  // Invite a member and join with a virtual passkey.
  const { url } = (await (await page.request.post('/api/admin/invites')).json()) as { url: string };
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const gp = await guest.newPage();
  const cdp = await guest.newCDPSession(gp);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const memberName = `McpMember ${Date.now().toString(36)}`;
  await gp.goto(url);
  await gp.getByLabel('Display Name').fill(memberName);
  const joined = gp.waitForResponse((r) => r.url().endsWith('/api/stacks') && r.ok());
  await gp.getByRole('button', { name: 'Register Passkey' }).click();
  await joined;
  await guest.close();

  const initialMcp = (await (await page.request.get('/api/connections')).json()).enabled as boolean;
  try {
    await page.request.patch('/api/connections/admin', { data: { enabled: false } });
    await page.goto('/settings');

    const memberRow = page.getByRole('dialog', { name: 'Members' });

    // When MCP Server is off, Edit Member hides MCP Access.
    await openList(page, 'Members');
    await memberRow.getByRole('button', { name: `Edit ${memberName}` }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Member' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('switch', { name: 'MCP Access' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // Turn MCP Server on in Connections -> Edit Member shows MCP Access (enabled by default).
    const mcpServerSwitch = page.getByRole('switch', { name: 'MCP Server' });
    await mcpServerSwitch.click();
    await expect(mcpServerSwitch).toBeChecked();

    await openList(page, 'Members');
    await memberRow.getByRole('button', { name: `Edit ${memberName}` }).click();
    await expect(dialog).toBeVisible();
    const mcpAccess = dialog.getByRole('switch', { name: 'MCP Access' });
    await expect(mcpAccess).toBeChecked();

    // Turning off asks first, like the other warnings.
    const ask = page.getByRole('dialog', { name: 'Turn Off MCP Access' });
    await mcpAccess.click();
    await expect(ask.getByText(`Turn off MCP access for ${memberName}?`)).toBeVisible();
    await checkSheet(page);
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(mcpAccess).toBeChecked();
    await checkSheet(page);

    await mcpAccess.click();
    await ask.getByRole('button', { name: 'Turn Off' }).click();
    await expect(mcpAccess).not.toBeChecked();
    await checkSheet(page);

    // Closing and reopening Edit Member still agrees with the server (off).
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await openList(page, 'Members');
    await memberRow.getByRole('button', { name: `Edit ${memberName}` }).click();
    await expect(dialog.getByRole('switch', { name: 'MCP Access' })).not.toBeChecked();

    // Turning on works immediately without confirmation.
    await dialog.getByRole('switch', { name: 'MCP Access' }).click();
    await expect(dialog.getByRole('switch', { name: 'MCP Access' })).toBeChecked();
    await expect(ask).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // A second admin tab changes MCP. Opening Edit Member refreshes both views.
    await page.request.patch('/api/connections/admin', { data: { enabled: false } });
    await openList(page, 'Members');
    await memberRow.getByRole('button', { name: `Edit ${memberName}` }).click();
    await expect(mcpAccess).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(mcpServerSwitch).not.toBeChecked();
    await mcpServerSwitch.click();
    await expect(mcpServerSwitch).toBeChecked();

    // Turning MCP Server off hides MCP Access again.
    await mcpServerSwitch.click();
    await page.getByRole('dialog', { name: 'Turn Off MCP Server' }).getByRole('button', { name: 'Turn Off' }).click();
    await expect(mcpServerSwitch).not.toBeChecked();
    await openList(page, 'Members');
    await memberRow.getByRole('button', { name: `Edit ${memberName}` }).click();
    await expect(dialog.getByRole('switch', { name: 'MCP Access' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();
  } finally {
    await page.request.patch('/api/connections/admin', { data: { enabled: initialMcp } });
    // Clean up test member.
    const usersRes = (await (await page.request.get('/api/admin/users')).json()) as { users: { id: string; displayName: string }[] };
    const created = usersRes.users.find((u) => u.displayName === memberName);
    if (created) await page.request.delete(`/api/admin/users/${created.id}`);
  }
});

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

async function uploadTinyPng(page: Page) {
  const res = await page.request.post('/api/media', {
    multipart: { file: { name: 'dot.png', mimeType: 'image/png', buffer: TINY_PNG } },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

test('moving an image between front and back keeps the image in Stack Index', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, []);
  const mediaId = await uploadTinyPng(page);
  const created = await page.request.post('/api/cards', {
    data: { stackId: stack.id, front: 'Pic front', back: 'Pic back', frontImageId: mediaId },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id: cardId } = (await created.json()) as { id: string };

  await page.goto(`/stacks/${stack.slug}/edit`);
  const row = page.locator(`[data-card="${cardId}"]`);
  const frontPic = row.locator('.ac-pw[data-side="0"] img');
  const backPic = row.locator('.ac-pw[data-side="1"] img');
  await expect(frontPic).toBeVisible();

  const movedToBack = page.waitForResponse(
    (r) => r.url().includes(`/api/cards/${cardId}`) && r.request().method() === 'PATCH' && r.ok(),
  );
  await frontPic.click();
  await page.getByRole('menuitem', { name: 'Move to Back' }).click();
  await movedToBack;
  await expect(backPic).toBeVisible();
  await expect(frontPic).toBeHidden();

  await page.reload();
  await expect(backPic).toBeVisible();
  await expect(frontPic).toHaveCount(0);
  expect((await page.request.get(`/api/media/${mediaId}`)).status()).toBe(200);
  const afterBack = (await (await page.request.get(`/api/cards?stackId=${stack.id}`)).json()).cards.find(
    (c: { id: string }) => c.id === cardId,
  );
  expect([afterBack.frontImageId, afterBack.backImageId]).toEqual([null, mediaId]);

  const movedToFront = page.waitForResponse(
    (r) => r.url().includes(`/api/cards/${cardId}`) && r.request().method() === 'PATCH' && r.ok(),
  );
  await backPic.click();
  await page.getByRole('menuitem', { name: 'Move to Front' }).click();
  await movedToFront;
  await expect(frontPic).toBeVisible();
  await expect(backPic).toBeHidden();

  await page.reload();
  await expect(frontPic).toBeVisible();
  await expect(backPic).toHaveCount(0);
  expect((await page.request.get(`/api/media/${mediaId}`)).status()).toBe(200);
  const afterFront = (await (await page.request.get(`/api/cards?stackId=${stack.id}`)).json()).cards.find(
    (c: { id: string }) => c.id === cardId,
  );
  expect([afterFront.frontImageId, afterFront.backImageId]).toEqual([mediaId, null]);
});

test('moving an image between front and back keeps the image in Drafts', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, []);
  const mediaId = await uploadTinyPng(page);
  const copyRes = await page.request.post('/api/library/drafts/copy', {
    data: {
      requestId: randomUUID(),
      notes: '',
      style: 'mixed',
      stackId: stack.id,
      newStackName: null,
      drafts: [
        {
          front: 'Draft pic front',
          back: 'Draft pic back',
          hint: '',
          hintOn: false,
          frontImageId: mediaId,
          backImageId: null,
          off: false,
          later: false,
        },
      ],
    },
  });
  expect(copyRes.ok(), await copyRes.text()).toBe(true);
  const { id: batchId } = (await copyRes.json()) as { id: string };

  await page.goto(`/drafts/${batchId}`);
  const row = page.locator('.ac-d').first();
  const frontPic = row.locator('.ac-pw[data-side="0"] img');
  const backPic = row.locator('.ac-pw[data-side="1"] img');
  await expect(frontPic).toBeVisible();

  const savedBack = page.waitForResponse(
    (r) => r.url().includes(`/api/library/drafts/${batchId}/items/`) && r.request().method() === 'PATCH' && r.ok(),
  );
  await frontPic.click();
  await page.getByRole('menuitem', { name: 'Move to Back' }).click();
  // Trigger a save immediately via visibilitychange/pagehide while the animation may still be running.
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await savedBack;
  await expect(backPic).toBeVisible();

  await page.reload();
  await expect(backPic).toBeVisible();
  expect((await page.request.get(`/api/media/${mediaId}`)).status()).toBe(200);
  const boardAfterBack = await (await page.request.get(`/api/library/drafts/${batchId}`)).json();
  expect([boardAfterBack.drafts[0].frontImageId, boardAfterBack.drafts[0].backImageId]).toEqual([null, mediaId]);

  const savedFront = page.waitForResponse(
    (r) => r.url().includes(`/api/library/drafts/${batchId}/items/`) && r.request().method() === 'PATCH' && r.ok(),
  );
  await backPic.click();
  await page.getByRole('menuitem', { name: 'Move to Front' }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await savedFront;
  await expect(frontPic).toBeVisible();

  await page.reload();
  await expect(frontPic).toBeVisible();
  expect((await page.request.get(`/api/media/${mediaId}`)).status()).toBe(200);
  const boardAfterFront = await (await page.request.get(`/api/library/drafts/${batchId}`)).json();
  expect([boardAfterFront.drafts[0].frontImageId, boardAfterFront.drafts[0].backImageId]).toEqual([mediaId, null]);
});

test('approval page handles a 0-card duplicate direct add and returns duplicates on approve', { tag: '@once' }, async ({ page, baseURL }) => {
  const stack = await makeStack(page, [{ front: 'Already here', back: 'Answer' }]);
  const before = await (await page.request.get('/api/connections')).json();
  try {
    if (!before.enabled) await page.request.patch('/api/connections/admin', { data: { enabled: true } });
    const registration = await registerAssistant(page, baseURL!);
    await page.goto(registration.url);
    const { sendTool, headers } = await finishConnection(page, registration);

    const { policy } = await (await page.request.get('/api/connections')).json();
    await page.request.patch('/api/connections/permissions', {
      data: { revision: policy.revision, rights: { ...policy.rights, create: 'allow', library: 'ask' } },
    });

    const pending = await sendTool('create_cards', {
      stackId: stack.id,
      cards: [{ front: 'Already here', back: 'Answer' }],
    });
    expect(pending.status).toBe('pending');

    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(pending.url);
    await expect(page.getByRole('heading', { name: 'Review request' })).toBeVisible();
    await expect(page.locator('.approval-count')).toHaveText('0');
    await button(page, 'Approve').click();
    await expect(page.getByRole('heading', { name: 'Request approved' })).toBeVisible();
    expect(errors).toEqual([]);

    const statusRes = await page.request.post('/mcp', {
      headers: { ...headers, 'mcp-name': 'get_request_status' },
      data: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          _meta: {
            'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          name: 'get_request_status',
          arguments: { approvalId: pending.approvalId },
        },
      },
    });
    const finalResult = (await statusRes.json()).result.structuredContent;
    expect(finalResult.ids).toEqual([]);
    expect(finalResult.duplicates).toEqual(['Already here']);
  } finally {
    const cur = await (await page.request.get('/api/connections')).json();
    const prior = new Set((before.connections ?? []).map((c: { id: string }) => c.id));
    for (const c of (cur.connections ?? []) as { id: string }[]) {
      if (!prior.has(c.id)) await page.request.delete(`/api/connections/${c.id}`);
    }
    if (cur.policy && before.policy) {
      await page.request.patch('/api/connections/permissions', {
        data: { revision: cur.policy.revision, rights: before.policy.rights },
      });
    }
    await page.request.patch('/api/connections/admin', { data: { enabled: before.enabled } });
  }
});

test('a rating that waits in reverb shows the card and starts at the suggested rating', { tag: '@once' }, async ({ page, baseURL }) => {
  const stack = await makeStack(page, [{ front: 'Capital of Peru?', back: 'Lima' }]);
  const before = await (await page.request.get('/api/connections')).json();
  try {
    if (!before.enabled) await page.request.patch('/api/connections/admin', { data: { enabled: true } });
    const registration = await registerAssistant(page, baseURL!);
    await page.goto(registration.url);
    const { sendTool } = await finishConnection(page, registration);
    const { policy } = await (await page.request.get('/api/connections')).json();
    await page.request.patch('/api/connections/permissions', {
      data: { revision: policy.revision, rights: { ...policy.rights, library: 'allow', progress: 'allow', rate: 'ask' } },
    });
    const { sessionId, confirmRatings } = await sendTool('start_study', { stackId: stack.id });
    expect(confirmRatings).toBe(true);
    await sendTool('next_card', { sessionId });
    await sendTool('reveal_answer', { sessionId });
    const pending = await sendTool('submit_rating', { sessionId, rating: 3 });
    await page.goto(pending.url);
    await expect(page.locator('.connection-details')).toHaveText('Question: Capital of Peru?\nAnswer: Lima');
    await expect(page.getByLabel('Your rating')).toContainText('Good');
    await button(page, 'Approve').click();
    await expect(page.getByRole('heading', { name: 'Request approved' })).toBeVisible();
    const { activity } = await (await page.request.get('/api/history')).json();
    expect(activity[0]).toMatchObject({ summary: `Studied ${stack.name}, 1 card`, connectionId: expect.stringMatching(/./) });
  } finally {
    const cur = await (await page.request.get('/api/connections')).json();
    const prior = new Set((before.connections ?? []).map((c: { id: string }) => c.id));
    for (const c of (cur.connections ?? []) as { id: string }[]) {
      if (!prior.has(c.id)) await page.request.delete(`/api/connections/${c.id}`);
    }
    if (cur.policy && before.policy) {
      await page.request.patch('/api/connections/permissions', {
        data: { revision: cur.policy.revision, rights: before.policy.rights },
      });
    }
    await page.request.patch('/api/connections/admin', { data: { enabled: before.enabled } });
  }
});

test('Stack Index batch actions and counts apply only to visible search results', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Alpha keep', back: 'One' },
    { front: 'Beta delete', back: 'Two' },
  ]);
  await page.goto(`/stacks/${stack.slug}/edit`);
  await page.getByLabel('Select Alpha keep').check();
  await page.getByLabel('Select Beta delete').check();
  await expect(page.getByText('2 selected')).toBeVisible();

  await page.getByRole('searchbox', { name: `Search ${stack.name}` }).fill('Beta');
  await expect(page.getByText('1 selected')).toBeVisible();

  const dock = page.getByRole('toolbar', { name: 'Selected cards' });
  await dock.getByRole('button', { name: 'Delete' }).click();
  await expect(dock).toContainText('Delete 1 card?');
  await dock.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('Moved 1 card to Trash')).toBeVisible();

  await page.getByRole('searchbox', { name: `Search ${stack.name}` }).fill('');
  await expect(page.getByLabel('Select Alpha keep')).toBeChecked();
  expect((await serverCards(page, stack.id)).map((c) => c.front)).toEqual(['Alpha keep']);
});

test('Stack Index rows show outside edits without clobbering focused edits or reverting on late list responses', { tag: '@once' }, async ({ page, baseURL }) => {
  const stack = await makeStack(page, [
    { front: 'Idle card', back: 'Idle back' },
    { front: 'Busy card', back: 'Busy back' },
    { front: 'Watched card', back: 'Watched back' },
  ]);
  const [busyCard, idleCard, watchedCard] = (await serverCards(page, stack.id)).sort((a, b) =>
    a.front.localeCompare(b.front),
  );
  const before = await (await page.request.get('/api/connections')).json();
  try {
    if (!before.enabled) await page.request.patch('/api/connections/admin', { data: { enabled: true } });
    const registration = await registerAssistant(page, baseURL!);
    await page.goto(registration.url);
    const { sendTool } = await finishConnection(page, registration);

    const { policy } = await (await page.request.get('/api/connections')).json();
    await page.request.patch('/api/connections/permissions', {
      data: { revision: policy.revision, rights: { ...policy.rights, library: 'allow', edit: 'allow' } },
    });

    await page.goto(`/stacks/${stack.slug}/edit`);
    const idleRow = page.locator(`[data-card="${idleCard.id}"]`);
    const busyRow = page.locator(`[data-card="${busyCard.id}"]`);
    const watchedRow = page.locator(`[data-card="${watchedCard.id}"]`);
    await expect(idleRow.locator('.ac-f')).toHaveText('Idle card');

    // 1. Outside edit to an idle row while another row is being typed in.
    await busyRow.locator('.ac-f').click();
    await page.keyboard.type(' local');
    await sendTool('edit_cards', {
      cards: [
        { id: idleCard.id, front: 'Idle edited outside' },
        { id: busyCard.id, front: 'Busy edited outside' },
      ],
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(idleRow.locator('.ac-f')).toHaveText('Idle edited outside');
    await expect(busyRow.locator('.ac-f')).toHaveText('Busy card local');

    // Save the busy row by blurring, then test focusing a row with no local edit while an outside edit arrives.
    const busySaved = page.waitForResponse(
      (r) => r.url().includes(`/api/cards/${busyCard.id}`) && r.request().method() === 'PATCH' && r.ok(),
    );
    await page.getByRole('searchbox', { name: `Search ${stack.name}` }).click();
    await busySaved;

    await watchedRow.locator('.ac-f').click();
    await sendTool('edit_cards', {
      cards: [{ id: watchedCard.id, front: 'Watched edited outside' }],
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    // Still focused: must not replace text mid-focus.
    await expect(watchedRow.locator('.ac-f')).toHaveText('Watched card');
    // Leaving without a local change now shows the newer text.
    await page.getByRole('searchbox', { name: `Search ${stack.name}` }).click();
    await expect(watchedRow.locator('.ac-f')).toHaveText('Watched edited outside');

    // 2. Late list response that started before a row's save must not revert the saved row.
    let releaseList!: () => void;
    let listHeld = false;
    const heldList = new Promise<void>((r) => (releaseList = r));
    await page.route(`**/api/cards?stackId=${stack.id}*`, async (route) => {
      if (!listHeld) {
        listHeld = true;
        const response = await route.fetch();
        await heldList;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });

    // Trigger an external revision so a list fetch starts with the old text.
    await sendTool('edit_cards', { cards: [{ id: watchedCard.id, back: 'Updated back' }] });
    const startedList = page.waitForRequest((req) => req.url().includes(`/api/cards?stackId=${stack.id}`));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await startedList;

    // Now edit idleRow locally and finish saving BEFORE the earlier list response returns.
    const localSave = page.waitForResponse(
      (r) => r.url().includes(`/api/cards/${idleCard.id}`) && r.request().method() === 'PATCH' && r.ok(),
    );
    await idleRow.locator('.ac-f').click();
    await page.keyboard.type(' saved');
    await page.getByRole('searchbox', { name: `Search ${stack.name}` }).click();
    await localSave;

    // Release the stale list response and wait for the fresh refetch to settle.
    const freshList = page.waitForResponse(
      (r) => r.url().includes(`/api/cards?stackId=${stack.id}`) && r.request().method() === 'GET' && r.ok(),
    );
    releaseList();
    await freshList;
    await page.waitForTimeout(300);
    await expect(idleRow.locator('.ac-f')).toHaveText('Idle edited outside saved');
    await page.unroute(`**/api/cards?stackId=${stack.id}*`);
  } finally {
    const cur = await (await page.request.get('/api/connections')).json();
    const prior = new Set((before.connections ?? []).map((c: { id: string }) => c.id));
    for (const c of (cur.connections ?? []) as { id: string }[]) {
      if (!prior.has(c.id)) await page.request.delete(`/api/connections/${c.id}`);
    }
    if (cur.policy && before.policy) {
      await page.request.patch('/api/connections/permissions', {
        data: { revision: cur.policy.revision, rights: before.policy.rights },
      });
    }
    await page.request.patch('/api/connections/admin', { data: { enabled: before.enabled } });
  }
});

test('images from an assistant: the user sees every link, and an open batch gets the images without a conflict', async ({ page, baseURL }, info) => {
  await page.request.patch('/api/connections/admin', { data: { enabled: true } });
  const { url, ...registration } = await registerAssistant(page, baseURL!);
  await page.goto(url);
  const { sendTool } = await finishConnection(page, { url, ...registration });
  const name = `Birds ${Date.now() % 1e6}`;
  const sent = await sendTool('submit_drafts', { newStackName: name, title: name, drafts: [{ front: 'Robin', back: 'Red breast' }, { front: 'Wren', back: 'Small' }] });
  const image = (i: number, file: string) => ({ draftId: sent.draftIds[i], side: 'front', url: `https://birds.example/pictures/${file}?width=1000` });
  const shot = async (n: string) => {
    if (!process.env.SHOT_DIR) return;
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/images-${n}-${info.project.name}.png` });
  };

  const ask = await sendTool('add_images', { images: [image(0, 'good-robin.png'), image(1, 'missing-wren.png')] });
  await page.goto(ask.url);
  await expect(page.getByRole('heading', { name: 'Add these 2 images?' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Images' })).toContainText('https://birds.example/pictures/good-robin.png?width=1000');
  await shot('ask');
  await button(page, 'Add Images').click();
  await expect(page.getByRole('heading', { name: 'Added 1 of 2 images' })).toBeVisible();
  await expect(page.getByText('gets the reason and can try another link')).toBeVisible();
  await shot('done');

  // The batch is open, and the second image comes now.
  await page.goto(`/drafts/${sent.batchId}`);
  const rows = page.locator('[data-draft]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('img')).toHaveCount(1);
  await expect(rows.nth(1).locator('img')).toHaveCount(0);
  const { policy } = await (await page.request.get('/api/connections')).json();
  const allow = await page.request.patch('/api/connections/permissions', { data: { revision: policy.revision, rights: { ...policy.rights, images: 'allow' } } });
  expect(allow.ok()).toBe(true);
  expect((await sendTool('add_images', { images: [image(1, 'good-wren.png')] })).added).toBe(1);

  // An edit that starts before the page knows about the image is saved, with no conflict.
  await rows.nth(1).locator('[contenteditable]').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' bird');
  await expect.poll(async () => (await (await page.request.get('/api/library/drafts/' + sent.batchId)).json()).drafts[1].front).toBe('Wren bird');
  await expect(page.getByText(/separate copy/i)).toHaveCount(0);
  // Coming back to the page shows the image.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(rows.nth(1).locator('img')).toHaveCount(1);
  await expect(rows.nth(1)).toContainText('Wren bird');
  await shot('drafts');

  // A refresh while typing must show the new image before the batch can be added.
  const path = '/api/library/drafts/' + sent.batchId;
  const front = rows.first().locator('[contenteditable]').first();
  await front.click();
  await page.keyboard.press('End');
  expect((await sendTool('add_images', { images: [{ ...image(0, 'good-back.png'), side: 'back' }] })).added).toBe(1);
  // Hold the refresh until the local edit exists, even on a slow machine.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + path, async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  const refreshing = page.waitForRequest('**' + path);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshing;
  await page.keyboard.type(' song');
  release();
  await expect(rows.first().locator('img')).toHaveCount(2);
  await expect.poll(async () => (await (await page.request.get(path)).json()).drafts[0].front).toBe('Robin song');
  await expect(front).toHaveText('Robin song');

  // While a save is in flight, a refresh waits for it. Keep the next edit too.
  let finish!: () => void;
  const saving = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**' + path + '/items/*', async (route) => {
    await saving;
    await route.continue();
  }, { times: 1 });
  await rows.nth(1).locator('[contenteditable]').first().click();
  await page.keyboard.press('End');
  const started = page.waitForRequest('**' + path + '/items/*');
  await page.keyboard.type(' in');
  await started;
  expect((await sendTool('add_images', { images: [{ ...image(1, 'good-back.png'), side: 'back' }] })).added).toBe(1);
  const poll = page.waitForResponse('**/api/library/drafts');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await poll;
  await page.keyboard.type(' song');
  finish();
  await expect(rows.nth(1).locator('img')).toHaveCount(2);
  await expect.poll(async () => (await (await page.request.get(path)).json()).drafts[1].front).toBe('Wren bird in song');
  await expect(page.getByText(/separate copy/i)).toHaveCount(0);

  await page.request.patch('/api/connections/permissions', { data: { revision: (await allow.json()).revision, rights: policy.rights } });
  await page.request.delete('/api/library/drafts/' + sent.batchId);
  // Later tests expect only their own assistant.
  const { connections } = await (await page.request.get('/api/connections')).json();
  for (const { id } of connections) expect((await page.request.delete('/api/connections/' + id)).ok()).toBe(true);
});

test('a stack choice survives an assistant image arriving before refresh', async ({ page, baseURL }) => {
  const firstChoice = await makeStack(page, []);
  const stack = await makeStack(page, []);
  await page.request.patch('/api/connections/admin', { data: { enabled: true } });
  const registration = await registerAssistant(page, baseURL!);
  await page.goto(registration.url);
  const { sendTool } = await finishConnection(page, registration);
  const { policy } = await (await page.request.get('/api/connections')).json();
  const allow = await page.request.patch('/api/connections/permissions', {
    data: { revision: policy.revision, rights: { ...policy.rights, images: 'allow' } },
  });
  expect(allow.ok()).toBe(true);
  const sent = await sendTool('submit_drafts', {
    newStackName: 'Garden birds', title: 'Garden birds', drafts: [{ front: 'Finch', back: 'Bird' }],
  });
  const path = '/api/library/drafts/' + sent.batchId;
  try {
    await page.goto('/drafts/' + sent.batchId);
    const picker = page.getByLabel('Stack', { exact: true });
    await expect(picker).toContainText('Garden birds');
    const images = [{ draftId: sent.draftIds[0], side: 'front', url: 'https://birds.example/good-finch.png' }];
    expect((await sendTool('add_images', { images })).added).toBe(1);
    await expect(page.locator('[data-draft] img')).toHaveCount(0);

    // Tap Add while the choice is saving. The user must see the image before adding.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**' + path + '/target', async (route) => {
      await held;
      await route.continue();
    }, { times: 1 });
    const first = page.waitForResponse('**' + path + '/target');
    await picker.selectOption(firstChoice.id);
    await picker.selectOption(stack.id);
    await page.locator('.ac-main').click();
    release();
    expect((await first).status()).toBe(409);
    await expect(page.locator('[data-draft] img')).toBeVisible();
    await expect(button(page, 'Save a separate copy')).toHaveCount(0);
    await expect(picker).toHaveValue(stack.id);
    await expect.poll(async () => (await (await page.request.get(path)).json()).stackId).toBe(stack.id);
    await expect(page.locator('.ac-main')).toBeEnabled();
    expect(await serverCards(page, stack.id)).toHaveLength(0);
    await page.locator('.ac-main').click();
    await expect(page).toHaveURL(/\/drafts$/);
    expect(await serverCards(page, stack.id)).toMatchObject([{ front: 'Finch', frontImageId: expect.any(String) }]);
  } finally {
    await page.request.patch('/api/connections/permissions', { data: { revision: (await allow.json()).revision, rights: policy.rights } });
    const { connections } = await (await page.request.get('/api/connections')).json();
    for (const { id } of connections) expect((await page.request.delete('/api/connections/' + id)).ok()).toBe(true);
  }
});

test('a stack choice still conflicts when another device changed the stack', async ({ page }) => {
  const local = await makeStack(page, []);
  const remote = await makeStack(page, []);
  const id = await reviewFixture(page, ['Heron']);
  const path = '/api/library/drafts/' + id;
  await page.goto('/drafts/' + id);
  await expect(page.locator('.ac-dl')).toContainText('Heron');
  const { revision } = await (await page.request.get(path)).json();
  expect((await page.request.patch(path + '/target', { data: { stackId: remote.id, revision } })).ok()).toBe(true);
  await page.getByLabel('Stack', { exact: true }).selectOption(local.id);
  await expect(button(page, 'Save a separate copy')).toBeVisible();
  const saved = await (await page.request.get(path)).json();
  expect(saved.stackId).toBe(remote.id);
  await page.request.delete(path, { headers: { 'X-Batch-Revision': String(saved.revision) } });
});

test('a batch rename survives a revision change only if the title is unchanged', async ({ page }) => {
  const id = await reviewFixture(page, ['Lark']);
  const path = '/api/library/drafts/' + id;
  const get = async () => (await page.request.get(path)).json();
  const original = 'Lark ' + randomUUID();
  expect((await page.request.patch(path, { data: { title: original, revision: (await get()).revision } })).ok()).toBe(true);
  await page.goto('/drafts');
  await button(page, 'Edit ' + original).click();
  await page.getByLabel('Batch title').fill('Local title');
  const data = { newStackName: 'Bird songs', revision: (await get()).revision };
  expect((await page.request.patch(path + '/target', { data })).ok()).toBe(true);
  await button(page, 'Confirm rename').click();
  await expect(button(page, 'Edit Local title')).toBeVisible();
  await button(page, 'Edit Local title').click();
  await page.getByLabel('Batch title').fill('Second title');
  expect((await page.request.patch(path, { data: { title: 'Other title', revision: (await get()).revision } })).ok()).toBe(true);
  await button(page, 'Confirm rename').click();
  await expect(page.getByText('This batch changed. Reopen it before renaming.')).toBeVisible();
  const saved = await get();
  expect(saved.title).toBe('Other title');
  await page.request.delete(path, { headers: { 'X-Batch-Revision': String(saved.revision) } });
});
