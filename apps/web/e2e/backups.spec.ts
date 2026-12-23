import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { makeStack } from './helpers';

// The restore itself signs everyone out, so the server tests cover it
// (apps/server/src/services/backup.test.ts). Here: make, list, check, cancel.
test('admin makes a backup, sees it in the list, and checks a file before a restore', { tag: '@once' }, async ({ page }, info) => {
  await makeStack(page, [{ front: 'Backup Q', back: 'Backup A' }], 'Backup stack');
  await page.goto('/settings');
  const data = page.locator('#settings-data');
  await data.scrollIntoViewIfNeeded();

  const [download] = await Promise.all([page.waitForEvent('download'), data.getByRole('button', { name: 'Export Backup' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^reverb-backup-\d{8}-\d{6}(-\d+)?\.zip$/);
  const file = info.outputPath('backup.zip');
  await download.saveAs(file);
  expect(fs.statSync(file).size).toBeGreaterThan(1000);
  await expect(data.getByRole('button', { name: /^Download reverb-backup-/ }).first()).toBeVisible();

  await data.locator('input[type=file]').setInputFiles(file);
  await expect(data.getByText('✓ This is a complete reverb backup')).toBeVisible();
  await expect(data.getByText(/\d+ stacks? · \d+ cards?/)).toBeVisible();
  await page.waitForTimeout(600);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/data-${info.project.name}.png`, fullPage: false });
  if (process.env.SHOTS) await data.screenshot({ path: `${process.env.SHOTS}/data-panel-${info.project.name}.png` });
  await data.getByRole('button', { name: 'Cancel' }).click();
  await expect(data.getByText('✓ This is a complete reverb backup')).toBeHidden();

  // A file that is not a backup is refused with a plain message.
  await data.locator('input[type=file]').setInputFiles({ name: 'notes.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') });
  await expect(page.getByText(/damaged|not a reverb backup/)).toBeVisible();
});
