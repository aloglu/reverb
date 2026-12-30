import { expect, test, type Page } from '@playwright/test';
import { makeStack } from './helpers';

const open = async (page: Page) => {
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Open Read-only Links' }).click();
  return page.getByRole('dialog');
};

test('a read-only link: made, read without a sign-in, switched off, replaced and deleted', async ({ page, playwright }, info) => {
  const one = await makeStack(page, [{ front: 'Shared **front**', back: 'Shared back' }]);
  const two = await makeStack(page, [{ front: 'Other front', back: 'Other back' }]);
  const shot = async (name: string) => {
    if (!process.env.SHOT_DIR) return;
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/links-${name}-${info.project.name}.png` });
  };
  // A device with no cookie of this browser.
  const device = await playwright.request.newContext();
  const name = `Frame ${info.project.name} ${Date.now() % 1e6}`;

  let sheet = await open(page);
  await shot('list');
  await sheet.getByRole('button', { name: '+ New Link' }).click();
  await expect(page.getByRole('dialog', { name: 'New Link' })).toContainText('Anyone with the link can read these cards');
  const create = sheet.getByRole('button', { name: 'Create Link' });
  await sheet.getByLabel('Name', { exact: true }).fill(name);
  await expect(create, 'no stack is chosen yet').toBeDisabled();
  await sheet.getByRole('checkbox', { name: one.name }).check();
  await shot('new');
  await create.click();

  await expect(page.getByRole('dialog', { name: 'Edit Link' })).toBeVisible();
  await expect(sheet.getByText('Not used yet')).toBeVisible();
  const address = sheet.locator('.link-address');
  const url = (await address.textContent())!;
  expect(url).toMatch(/\/api\/feed\/[0-9a-z]{20}$/);
  await shot('edit');
  const feed = async (at: string) => {
    const res = await device.get(at);
    return res.ok() ? ((await res.json()) as { total: number; cards: { frontText: string }[] }) : res.status();
  };
  expect(await feed(url + '/cards?show=all')).toMatchObject({ total: 1, cards: [{ frontText: 'Shared front' }] });

  // Access works at once, without Save Changes.
  const access = sheet.getByRole('switch', { name: 'Access' });
  await access.click();
  await expect(access).toHaveAttribute('aria-checked', 'false');
  expect(await feed(url)).toBe(404);
  await access.click();
  await expect(access).toHaveAttribute('aria-checked', 'true');

  const save = sheet.getByRole('button', { name: 'Save Changes' });
  await expect(save).toBeDisabled();
  await sheet.getByRole('checkbox', { name: two.name }).check();
  await save.click();
  await expect(page.getByRole('dialog', { name: 'Read-only Links' })).toContainText('2 stacks');
  expect(await feed(url + '/cards?show=all')).toMatchObject({ total: 2 });

  // The list asks the server again when it opens.
  sheet = await open(page);
  await expect(sheet.getByRole('listitem').filter({ hasText: name })).toContainText('Used just now');
  await sheet.getByRole('button', { name: `Edit ${name}` }).click();
  await sheet.getByRole('button', { name: 'Replace…' }).click();
  await expect(sheet.getByText('The old address stops working at once.')).toBeVisible();
  await sheet.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect(address).not.toHaveText(url);
  expect(await feed(url)).toBe(404);
  const next = (await address.textContent())!;
  expect(await feed(next + '/cards?show=all')).toMatchObject({ total: 2 });

  await sheet.getByRole('button', { name: 'Delete Link…' }).click();
  await expect(page.getByRole('dialog', { name: 'Delete Link' })).toContainText(`Delete “${name}”?`);
  await shot('delete');
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await sheet.getByRole('button', { name: 'Delete Link…' }).click();
  await sheet.getByRole('button', { name: 'Delete Link', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Read-only Links' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: `Edit ${name}` })).toHaveCount(0);
  expect(await feed(next)).toBe(404);
  await device.dispose();
});

test('a link whose address the server cannot read says so and gets a new one', { tag: '@once' }, async ({ page }) => {
  const link = { id: 'lnk_x', name: 'Old frame', on: false, all: true, stackIds: [], lastUsedAt: null, url: null as string | null };
  await page.route('**/api/links', (route) => route.fulfill({ json: { links: [link] } }));
  await page.route('**/api/links/lnk_x/address', (route) => route.fulfill({ json: { ...link, url: 'https://x.example/api/feed/abc' } }));
  const sheet = await open(page);
  await sheet.getByRole('button', { name: 'Edit Old frame' }).click();
  await expect(sheet).toContainText('The old address no longer works');
  await expect(sheet.getByRole('button', { name: 'Copy' })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Make New Address' }).click();
  await expect(sheet.locator('.link-address')).toHaveText('https://x.example/api/feed/abc');
});

test('Access shares the stacks shown in the form', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Shared', back: 'Yes' }]);
  const link = await (await page.request.post('/api/links', { data: { name: 'Old', all: true, stackIds: [] } })).json();
  const sheet = await open(page);
  await sheet.getByRole('button', { name: 'Edit Old' }).click();
  const name = sheet.getByLabel('Name', { exact: true });
  const access = sheet.getByRole('switch', { name: 'Access' });
  await name.fill('');
  await sheet.getByRole('radiogroup', { name: 'Stacks' }).getByRole('radio').last().click();
  const off = page.waitForRequest('**/api/links/' + link.id);
  await access.click();
  expect((await off).postDataJSON()).toEqual({ on: false });
  await expect(access).toBeDisabled();
  await name.fill('Desk');
  await expect(access).toBeDisabled();
  await sheet.getByRole('checkbox', { name: stack.name }).check();
  await name.fill(' ');
  await expect(access).toBeDisabled();
  await name.fill('Desk');
  await access.click();
  await expect(access).toHaveAttribute('aria-checked', 'true');
  await expect(sheet.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  expect((await (await page.request.get(link.url)).json()).stacks).toEqual([expect.objectContaining({ id: stack.id })]);
  await page.request.delete('/api/links/' + link.id);
});
