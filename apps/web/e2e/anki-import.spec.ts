import path from 'node:path';
import { expect, test } from '@playwright/test';

const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../server/src/services/anki/fixtures/fsrs-modern.apkg');

// All tests share one user; the package can be imported only once, so this runs in one project.
test('import an Anki package from Settings: report, new stacks, and the preset FSRS settings', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'One import per user');
  await page.goto('/settings');
  await page.getByLabel('Anki package file').setInputFiles(FIXTURE);

  const report = page.getByRole('status').filter({ hasText: 'Imported 16 cards' });
  await expect(report).toContainText('Imported 16 cards into 4 stacks');
  await expect(report).toContainText('Added the preset “Languages” with its FSRS settings from Anki.');
  await expect(report).toContainText('1 Image Occlusion card skipped');
  await expect(report).toContainText('2 cards had sounds');
  await page.screenshot({ path: info.outputPath('report.png'), fullPage: true });

  // The new stacks are on the home screen.
  const stacks = (await (await page.request.get('/api/stacks')).json()) as { stacks: { name: string }[] };
  expect(stacks.stacks.map((s) => s.name)).toEqual(expect.arrayContaining(['Languages › Spanish', 'Languages › Spanish › Verbs', 'Geology']));

  // The imported preset shows that its FSRS settings come from Anki; Use Defaults clears them.
  await page.getByLabel('Preset').selectOption({ label: 'Languages (2 stacks)' });
  await expect(page.getByText('FSRS Settings', { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('preset.png'), fullPage: true });
  await page.getByRole('button', { name: 'Use Defaults' }).click();
  await expect(page.getByText('FSRS Settings', { exact: true })).toHaveCount(0);
  const presets = (await (await page.request.get('/api/presets')).json()) as { presets: { name: string; customFsrs: boolean }[] };
  expect(presets.presets.find((p) => p.name === 'Languages')?.customFsrs).toBe(false);

  await page.getByRole('button', { name: 'Close Report' }).click();
  await expect(report).toHaveCount(0);
});

test('a file that is not an Anki package gives a clear message', async ({ page }) => {
  await page.goto('/settings');
  await page.getByLabel('Anki package file').setInputFiles({ name: 'notes.apkg', mimeType: 'application/octet-stream', buffer: Buffer.from('not a zip') });
  await expect(page.getByText('This file is not an Anki package (.apkg or .colpkg).')).toBeVisible();
});
