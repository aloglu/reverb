import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { makeStack } from './helpers';

// The restore itself signs everyone out, so the server tests cover it
// (apps/server/src/services/backup.test.ts). Here: make, Saved Backups popup, check, cancel, failure notice.
test('admin makes a backup, opens Saved Backups popup, and checks a file before a restore', { tag: '@once' }, async ({ page }, info) => {
  await makeStack(page, [{ front: 'Backup Q', back: 'Backup A' }], 'Backup stack');
  await page.goto('/settings');
  const data = page.locator('#settings-data');
  await data.scrollIntoViewIfNeeded();

  // Row order: Auto Backups, Keep, (Saved Backups when present), Export, Restore.
  await expect(data.getByText('Saved at 3\u00A0AM.')).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    data.getByRole('button', { name: 'Export Backup' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^reverb-backup-\d{8}-\d{6}(-\d+)?\.zip$/);
  const file = info.outputPath('backup.zip');
  await download.saveAs(file);
  expect(fs.statSync(file).size).toBeGreaterThan(1000);

  // Saved Backups row appears with count and Open button; list is inside the popup, not on the page.
  await expect(data.getByText('Saved Backups')).toBeVisible();
  const openBtn = data.getByRole('button', { name: 'Open' });
  await expect(openBtn).toBeVisible();
  await expect(page.getByRole('list', { name: 'Saved backups' })).toHaveCount(0);

  await openBtn.click();
  const dialog = page.getByRole('dialog', { name: 'Saved Backups' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Download reverb-backup-/ }).first()).toBeVisible();
  await expect(dialog.getByText(/Show all/i)).toHaveCount(0);

  // Close with Escape and verify focus returns to Open.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(openBtn).toBeFocused();

  await data.locator('input[type=file]').setInputFiles(file);
  await expect(data.getByText('✓ This is a complete reverb backup')).toBeVisible();
  await expect(data.getByText(/\d+ stacks? · \d+ cards?/)).toBeVisible();
  await page.waitForTimeout(600);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/data-${info.project.name}.png`, fullPage: false });
  if (process.env.SHOTS) await data.screenshot({ path: `${process.env.SHOTS}/data-panel-${info.project.name}.png` });
  await data.getByRole('button', { name: 'Cancel' }).click();
  await expect(data.getByText('✓ This is a complete reverb backup')).toBeHidden();

  // Replacing a checked file with an invalid file cannot leave the old Restore button active.
  await data.locator('input[type=file]').setInputFiles(file);
  await expect(data.getByRole('button', { name: 'Restore This Backup' })).toBeVisible();
  await data.locator('input[type=file]').setInputFiles({ name: 'notes.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') });
  await expect(page.getByText(/damaged|not a reverb backup/)).toBeVisible();
  await expect(data.getByRole('button', { name: 'Restore This Backup' })).toBeHidden();
});

test('Saved Backups popup scrolls with many backups and a backup failure shows on the page', { tag: '@once' }, async ({ page }) => {
  const now = Date.now();
  const backups = Array.from({ length: 18 }, (_, i) => ({
    name: `reverb-backup-202612${String(28 - i).padStart(2, '0')}-030000-auto.zip`,
    kind: i % 3 === 0 ? 'auto' : i % 3 === 1 ? 'manual' : 'before-restore',
    bytes: 4_200_000 - i * 50_000,
    createdAt: now - i * 86_400_000,
  }));
  await page.route('**/api/backups', (route) =>
    route.fulfill({
      json: {
        backups,
        settings: { frequency: 'daily', keep: 14 },
        keepChoices: [3, 7, 14, 30],
        failure: { at: now - 3_600_000, reason: 'No space left on disk.' },
      },
    }),
  );

  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/settings');
  const data = page.locator('#settings-data');
  await data.scrollIntoViewIfNeeded();

  // Failure line shows directly on the Settings page under Auto Backups.
  await expect(data.getByRole('status')).toContainText('The automatic backup failed');
  await expect(data.getByRole('status')).toContainText('No space left on disk.');
  await expect(data.locator('.row-count')).toHaveText('18');

  // Open Saved Backups popup: long list scrolls inside the popup under a sticky heading.
  const openBtn = data.getByRole('button', { name: 'Open' });
  await openBtn.click();
  const dialog = page.getByRole('dialog', { name: 'Saved Backups' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('listitem')).toHaveCount(18);

  const metrics = await dialog.evaluate((panel) => {
    const heading = panel.querySelector('.sheet-heading')!;
    const scrollable = panel.scrollHeight > panel.clientHeight;
    panel.scrollTop = 100;
    const midHeadingTop = heading.getBoundingClientRect().top;
    panel.scrollTop = 260;
    const afterHeadingTop = heading.getBoundingClientRect().top;
    const panelTop = panel.getBoundingClientRect().top;
    return { scrollable, scrollTop: panel.scrollTop, midHeadingTop, afterHeadingTop, panelTop };
  });
  expect(metrics.scrollable).toBe(true);
  expect(metrics.scrollTop).toBeGreaterThan(100);
  expect(Math.abs(metrics.afterHeadingTop - metrics.midHeadingTop)).toBeLessThan(2);
  expect(metrics.afterHeadingTop).toBeGreaterThanOrEqual(metrics.panelTop - 2);

  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
});
