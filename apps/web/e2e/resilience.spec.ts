import { expect, test, type Page } from '@playwright/test';
import { cardBack, cardFront, makeStack, ratingKey, serverCard, studyMenu } from './helpers';

const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${test.info().project.name}.png` });
};
const flipped = (page: Page) => page.locator('.card-flipper.flipped');

/** A red picture of 1200 x 800, made in the browser and sent to the server. */
async function uploadPicture(page: Page): Promise<string> {
  await page.goto('/help');
  return page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#b33';
    g.fillRect(0, 0, 1200, 800);
    g.fillStyle = '#fff';
    g.font = '40px sans-serif';
    g.fillText('Small label', 60, 90);
    const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    const form = new FormData();
    form.append('file', new File([blob], 'p.png', { type: 'image/png' }));
    return ((await (await fetch('/api/media', { method: 'POST', body: form })).json()) as { id: string }).id;
  });
}

test.describe('the server does not answer', () => {
  // A page.route() must see every request.
  test.use({ serviceWorkers: 'block' });

  test('opening the app says so, not Sign In, and Try Again opens it', { tag: '@once' }, async ({ page }) => {
    let down = true;
    await page.route('**/api/**', (route) => (down ? route.abort() : route.continue()));
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Can’t reach the server' })).toBeVisible();
    await expect(page.getByText('Sign In')).toHaveCount(0);
    await shot(page, 'unreachable');
    down = false;
    await page.getByRole('button', { name: 'Try Again' }).click();
    await expect(page.getByRole('button', { name: /settings/i }).first()).toBeVisible();
  });

  test('a failed sign-out keeps the session and unsent answers', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Still here', back: 'Yes' }]);
    await page.route('**/api/study/review', (route) => route.fulfill({ status: 503, json: {} }));
    await page.route('**/api/auth/logout', (route) => route.fulfill({ status: 503, json: {} }));
    await page.goto('/study/' + stack.slug);
    await expect(cardFront(page)).toContainText('Still here');
    await page.keyboard.press('Space');
    await page.keyboard.press('3');
    await expect(page.getByText(/Server problem: answer kept/)).toBeVisible();
    await page.goto('/settings');
    const signOut = page.getByRole('button', { name: 'Sign Out', exact: true });
    await signOut.first().click();
    await expect(page.getByText(/1 answer is not saved yet/)).toBeVisible();
    await signOut.nth(1).click();
    await expect(page.getByText(/Could not sign out/)).toBeVisible();
    await expect(page).toHaveURL(/settings$/);
    const pending = await page.evaluate(() => JSON.parse(localStorage.getItem('reverb:pending-reviews:v1')!));
    expect(pending).toHaveLength(1);
    expect(pending[0].userId).toBe((await (await page.request.get('/api/auth/status')).json()).user.id);
  });

  test('an answer that meets a server error is kept, and the next good answer sends it', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'First', back: '1' }, { front: 'Second', back: '2' }]);
    let broken = true;
    await page.route('**/api/study/review', (route) => (broken ? route.fulfill({ status: 500, json: { error: 'x' } }) : route.continue()));
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toBeVisible();
    const first = (await cardFront(page).textContent())!.includes('First') ? 'First' : 'Second';
    await page.keyboard.press('Space');
    await page.keyboard.press('4');
    await expect(page.getByText(/Server problem: answer kept/)).toBeVisible();
    await expect(page.getByText(/Offline/)).toHaveCount(0);

    // Phones: the message does not cover the key under it.
    const toast = (await page.locator('.toast-pill').boundingBox())!;
    const key = (await page.locator('.study-dock').boundingBox())!;
    await shot(page, 'study-toast');
    expect(toast.y + toast.height <= key.y || toast.y >= key.y + key.height).toBe(true);

    broken = false;
    await expect(page.getByText('1 / 2')).toBeVisible();
    await expect(flipped(page)).toHaveCount(0);
    await page.keyboard.press('Space');
    await page.keyboard.press('4');
    await expect.poll(async () => (await serverCard(page, stack.id, first)).isDue).toBe(false);
  });

  test('an answer to a deleted card says that it was not saved', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Gone soon', back: '1' }]);
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toContainText('Gone soon');
    await page.request.delete(`/api/cards/${(await serverCard(page, stack.id, 'Gone soon')).id}`);
    await page.keyboard.press('Space');
    await page.keyboard.press('3');
    await expect(page.getByText('This card was deleted, so your answer was not saved')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('reverb:pending-reviews:v1'))).toBeNull();
  });

  test('an ended session goes to Sign In and keeps the answer', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Session card', back: '1' }]);
    await page.route('**/api/study/review', (route) => route.fulfill({ status: 401, json: { error: 'Not signed in.' } }));
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toContainText('Session card');
    await page.keyboard.press('Space');
    await page.keyboard.press('3');
    await expect(page.getByText('Your session ended. 1 answer on this device will be saved after you sign in.')).toBeVisible();
  });

  test('answers do not load the counts and the stats again each time', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, Array.from({ length: 9 }, (_, i) => ({ front: `Quiet ${i}`, back: 'x' })));
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toBeVisible();
    await page.waitForTimeout(400);
    const seen: string[] = [];
    page.on('request', (r) => {
      if (/\/api\/(stacks|stats)$/.test(r.url())) seen.push(new URL(r.url()).pathname);
    });
    for (let i = 1; i <= 4; i++) {
      await page.keyboard.press('Space');
      await expect(flipped(page)).toBeVisible();
      await page.keyboard.press('4');
      await expect(page.getByText(`${i} / 9`)).toBeVisible();
      await expect(flipped(page)).toHaveCount(0);
    }
    expect(seen).toEqual([]);
    // Leaving loads them, so Today is right.
    await page.goBack().catch(() => null);
    await page.goto('/');
    await expect(page.locator('.folder', { hasText: stack.name }).locator('.folder-tab')).toHaveText('5 due');
  });
});

test('after one visit, the app opens without a connection', { tag: '@once' }, async ({ page, context }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  // Every file of the app is there, and only this version's.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const kept = (await (await caches.open('reverb-shell-v4')).keys()).map((r) => new URL(r.url).pathname);
        return ['.js', '.css', '.woff2'].every((end) => kept.some((p) => p.startsWith('/assets/') && p.endsWith(end))) && kept.includes('/');
      }),
    )
    .toBe(true);
  await context.setOffline(true);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Can’t reach the server' })).toBeVisible();
  // It opens on its own when the connection returns.
  await context.setOffline(false);
  await expect(page.getByRole('button', { name: /settings/i }).first()).toBeVisible();
});

test('Typed recall: Show Answer after typing compares the answer too', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Bridge city', back: 'İstanbul' }]);
  await page.goto(`/study/${stack.slug}`);
  await studyMenu(page, 'Study Options');
  await page.getByRole('button', { name: 'Typed Recall' }).click();
  await page.locator('.sheet-backdrop').getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.sheet-backdrop')).toHaveCount(0);
  await page.getByPlaceholder(/Type your recall/).fill('istanbul');
  await page.getByRole('button', { name: 'Show Answer' }).click();
  await expect(flipped(page)).toBeVisible();
  await expect(cardBack(page)).toContainText('✓ Matched');
});

test('the answer is hidden from screen readers until the card flips', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Hidden side', back: 'Secret answer' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Hidden side');
  expect(await page.getByRole('main').ariaSnapshot()).not.toContain('Secret answer');
  await page.keyboard.press('Space');
  await expect(flipped(page)).toBeVisible();
  expect(await page.getByRole('main').ariaSnapshot()).toContain('Secret answer');
});

test('a card picture opens large, zooms, and closes without flipping the card', { tag: '@once' }, async ({ page }) => {
  const id = await uploadPicture(page);
  const res = await page.request.post('/api/stacks', { data: { name: `Pictures ${Date.now().toString(36)}` } });
  const stackId = ((await res.json()) as { id: string }).id;
  await page.request.post('/api/cards', { data: { stackId, front: 'What is this?', back: 'A sign', frontImageId: id } });
  const list = (await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string; slug: string }[] };
  await page.goto(`/study/${list.stacks.find((s) => s.id === stackId)!.slug}`);

  const small = page.getByRole('button', { name: 'Enlarge image' });
  await expect(small).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, 'picture-card');
  await small.click();
  const view = page.getByRole('dialog', { name: 'Image' });
  await expect(view).toBeVisible();
  await page.waitForTimeout(300);
  await shot(page, 'picture-open');
  const img = view.locator('img');
  const before = (await img.boundingBox())!.width;
  await img.click({ position: { x: before / 2, y: 300 } });
  await expect.poll(async () => (await img.boundingBox())!.width).toBeGreaterThan(before * 2);
  await shot(page, 'picture-zoom');
  // Space belongs to the picture, not to the card under it.
  await expect(view.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(view).toHaveCount(0);
  await expect(flipped(page)).toHaveCount(0);
  await small.click();
  await view.getByRole('button', { name: 'Close' }).click();
  await expect(view).toHaveCount(0);
  await expect(flipped(page)).toHaveCount(0);
  await ratingKey(page, 'Good').waitFor({ state: 'attached' });
});

test('a long stack makes its rows as you scroll, and Select All takes every card', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, []);
  const cards = Array.from({ length: 260 }, (_, i) => ({ front: `Row ${i + 1}`, back: 'x' }));
  const csv = `front,back\n${cards.map((c) => `${c.front},${c.back}`).join('\n')}\n`;
  const res = await page.request.post(`/api/transfer/stacks/${stack.id}/import`, { data: { format: 'csv', content: csv } });
  expect(res.ok()).toBe(true);
  await page.goto(`/stacks/${stack.slug}/edit`);
  const rows = page.locator('.ix-row');
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeLessThan(200);
  await page.getByRole('checkbox', { name: 'Select all cards' }).check();
  await expect(page.getByText('260 selected')).toBeVisible();
  await page.getByRole('toolbar', { name: 'Selected cards' }).getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('Paused 260 cards')).toBeVisible();
  await expect
    .poll(async () => {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      return rows.count();
    })
    .toBe(260);
});

test('Today: many stacks show their due tags, never on the names', async ({ page }) => {
  await makeStack(page, [{ front: 'Row stack card', back: 'x' }], `Biology of the cell and its parts ${Date.now().toString(36)}`);
  await page.route('**/api/stacks', async (route) => {
    const res = await route.fetch();
    const json = (await res.json()) as { stacks: { id: string; name: string }[] };
    const one = json.stacks.find((s) => s.name.startsWith('Biology'))!;
    const names = ['Spanish', 'Capitals', 'Biology of the cell and all of its many parts', 'Go', 'Chemistry', 'Art', 'History'];
    const stacks = names.map((name, i) => ({ ...one, id: `${one.id}${i}`, slug: `s${i}`, name, dueCount: i % 3 === 2 ? 0 : i * 9 }));
    await route.fulfill({ response: res, json: { ...json, stacks } });
  });
  await page.goto('/');
  const folder = page.locator('.folder').first();
  await expect(folder).toBeVisible();
  await page.waitForTimeout(700);
  await shot(page, 'today-many');
  // The tag shows on top of its row, and never lies on the name.
  const tag = page.locator('.folder-tab', { hasText: '9 due' }).first();
  expect(await tag.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2).slice(0, 2).includes(el);
  })).toBe(true);
  const rows = await page.locator('.folder').evaluateAll((els) =>
    els.map((el) => {
      const name = document.createRange();
      name.selectNodeContents(el.querySelector('.folder-open')!);
      const a = name.getBoundingClientRect();
      const b = el.querySelector('.folder-tab')!.getBoundingClientRect();
      return a.right <= b.left || a.top >= b.bottom || a.bottom <= b.top;
    }),
  );
  expect(rows.every(Boolean)).toBe(true);
});

test.describe('Settings', () => {
  test.use({ serviceWorkers: 'block' });

  test('a failed automatic backup shows in Data', { tag: '@once' }, async ({ page }) => {
    await page.route('**/api/backups', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), failure: { at: Date.now(), reason: 'The disk is full.' } } });
    });
    await page.goto('/settings');
    const note = page.getByText(/The automatic backup failed \(Today, .+\)\. The disk is full\./);
    await note.scrollIntoViewIfNeeded();
    await expect(note).toBeVisible();
    await shot(page, 'backup-failed');
  });

  test('Check for Updates is honest when there is no release', { tag: '@once' }, async ({ page }) => {
    await page.route('**/api/version/check', (route) =>
      route.fulfill({ json: { currentVersion: '0.1.0', latestVersion: null, updateAvailable: false, releaseUrl: 'https://github.com/aloglu/reverb/releases' } }),
    );
    await page.goto('/settings');
    await page.getByRole('button', { name: 'Check for Updates' }).click();
    await expect(page.getByText(/no numbered release yet/)).toBeVisible();
    await expect(page.getByText(/up to date/i)).toHaveCount(0);
  });

  test('Today loads stacks before Settings data, and passkeys/users run in parallel', { tag: '@once' }, async ({ page }) => {
    const events: string[] = [];
    let releaseStacks!: () => void;
    const stacksGate = new Promise<void>((r) => (releaseStacks = r));
    let releasePasskeys!: () => void;
    const passkeysGate = new Promise<void>((r) => (releasePasskeys = r));

    await page.route('**/api/stacks', async (route) => {
      events.push('stacks:start');
      await stacksGate;
      await route.continue();
      events.push('stacks:end');
    });
    await page.route('**/api/presets', async (route) => {
      events.push('presets:start');
      await route.continue();
    });
    await page.route('**/api/auth/passkeys', async (route) => {
      events.push('passkeys:start');
      await passkeysGate;
      await route.continue();
      events.push('passkeys:end');
    });
    await page.route('**/api/admin/users', async (route) => {
      events.push('users:start');
      await route.continue();
    });

    const nav = page.goto('/');
    await expect.poll(() => events.includes('stacks:start')).toBe(true);
    // Nothing for Settings has started yet while /api/stacks is still in flight.
    expect(events).toEqual(['stacks:start']);
    releaseStacks();
    await nav;
    // Once /api/stacks finishes, passkeys and users start without waiting on each other.
    await expect.poll(() => events.includes('users:start') && events.includes('passkeys:start') && events.includes('presets:start')).toBe(true);
    expect(events.indexOf('users:start')).toBeGreaterThan(-1);
    expect(events.includes('passkeys:end')).toBe(false);
    releasePasskeys();
    await expect.poll(() => events.includes('passkeys:end')).toBe(true);
  });

});
