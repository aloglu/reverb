import { expect, test, type Page } from '@playwright/test';
import { cardFront, makeStack, studyMenu } from './helpers';

/*
 * Phones: every control has a tap area of at least 44 × 44px (Apple's and
 * WCAG 2.5.5's size). The check asks the browser which element is under four
 * points 21px left, right, above and below each control's centre: each must be
 * the control itself (or its label). Inline links in running text are exempt.
 */

const CONTROLS = 'button, a[href], input:not([type=hidden]), select, textarea, [role=radio]';

async function tooSmall(page: Page): Promise<string[]> {
  // Check all controls in the browser in one trip. A long library
  // otherwise spends most of this test waiting on the test process.
  return page.locator(CONTROLS).evaluateAll((nodes) => {
    const modal = document.querySelector('[aria-modal="true"]');
    function measure(node: Element) {
      // The key inside a restyled dropdown is part of its <select>: a tap anywhere on the select opens it.
      const e = ((node as HTMLElement).closest('select') ?? node) as HTMLElement;
      if (e.closest('[aria-hidden="true"], [inert]')) return null;
      // The tab bar slides away while a text field is in use; an open sheet covers the page under it.
      if (e.closest('[data-hidden="true"]')) return null;
      if (modal && !modal.contains(e)) return null;
      // File fields are hidden behind their button; hidden fields have no box.
      if (getComputedStyle(e).display === 'none' || (e as HTMLInputElement).type === 'file') return null;
      if (getComputedStyle(e).visibility === 'hidden') return null;
      e.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = e.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hits = (x: number, y: number) => {
        const h = document.elementFromPoint(x, y);
        if (!h) return false;
        return h === e || e.contains(h) || h === e.closest('label') || (h as HTMLElement).closest?.('label') === e.closest('label') && !!e.closest('label');
      };
      const points: [number, number][] = [[cx - 21, cy], [cx + 21, cy], [cx, cy - 21], [cx, cy + 21]];
      const bad = points.filter(([x, y]) => !hits(x, y));
      if (bad.length === 0) return null;
      const name = (e.getAttribute('aria-label') || e.textContent || e.getAttribute('placeholder') || e.tagName).trim().slice(0, 30);
      return `${Math.round(r.width)}x${Math.round(r.height)} ${e.tagName.toLowerCase()} "${name}"`;
    }
    return nodes.map(measure).filter((miss): miss is string => !!miss);
  });
}

test('phone: every control has a 44px tap area', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'Touch screens only');
  test.setTimeout(120_000);
  const stack = await makeStack(page, [{ front: 'Tap area card', back: 'x' }]);
  const screens: [string, string, (() => Promise<void>)?][] = [
    ['home', '/'],
    ['drafts', '/drafts'],
    ['trash', '/settings', async () => {
      await page.locator('button[aria-haspopup="dialog"]').filter({hasText:'Trash'}).click();
      await expect(page.getByRole('dialog', { name: 'Trash' })).toBeVisible();
    }],
    ['history', '/settings', async () => {
      await page.getByRole('button', { name: 'Open History' }).click();
      const dialog = page.getByRole('dialog', { name: 'History' });
      await dialog.locator('button.history-main').first().click();
      await expect(dialog.locator('.history-parts').first()).toBeVisible();
    }],
    ['stack page', `/stacks/${stack.slug}/edit`],
    ['stack page, cards selected', `/stacks/${stack.slug}/edit`, async () => {
      await page.getByRole('checkbox', { name: 'Select all cards' }).check();
    }],
    ['stack page, a row open', `/stacks/${stack.slug}/edit`, async () => {
      await page.getByText('Tap area card').tap();
    }],
    ['stack page, batch confirmation', `/stacks/${stack.slug}/edit`, async () => {
      await page.getByRole('checkbox',{name:'Select all cards'}).check();
      await page.getByRole('toolbar',{name:'Selected cards'}).getByRole('button',{name:'Delete'}).tap();
    }],
    ['study, Edit Card', `/study/${stack.slug}`, async () => {
      await studyMenu(page, 'Edit Card');
      await expect(page.getByRole('dialog', { name: 'Edit Card' })).toBeVisible();
    }],
    ['stats', '/stats'],
    ['settings', '/settings'],
    ['permissions', '/settings', async () => {
      const server = page.getByRole('switch', { name: 'MCP Server' });
      if (!(await server.isChecked())) await server.click();
      await page.locator('#settings-connections').getByRole('button', { name: 'Edit', exact: true }).click();
    }],
    ['help', '/help'],
    ['create', '/create'],
    ['study', `/study/${stack.slug}`, async () => {
      await expect(cardFront(page)).toBeVisible();
      await page.keyboard.press('Space');
      await expect(page.locator('.card-flipper.flipped')).toBeVisible();
    }],
  ];
  const failures: string[] = [];
  const { enabled } = await (await page.request.get('/api/connections')).json();
  for (const [name, path, prepare] of screens) {
    await page.goto(path);
    await page.locator('main').waitFor();
    if (prepare) await prepare();
    await page.waitForTimeout(700);
    failures.push(...(await tooSmall(page)).map((f) => `${name}: ${f}`));
    if (name === 'permissions' && !enabled) {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('switch', { name: 'MCP Server' }).click();
      await page.getByRole('dialog', { name: 'Turn Off MCP Server' }).getByRole('button', { name: 'Turn Off' }).click();
      await expect(page.getByRole('switch', { name: 'MCP Server' })).not.toBeChecked();
    }
  }
  expect(failures).toEqual([]);
});
