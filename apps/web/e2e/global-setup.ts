import fs from 'node:fs';
import { chromium, type FullConfig } from '@playwright/test';

/** Make the first admin with a virtual passkey and save the session for all tests. */
export default async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0].use.baseURL!;
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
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
  await page.goto(baseURL);
  await page.getByPlaceholder('Your name').fill('Tester');
  await page.locator('button[type=submit]').click();
  await page.getByRole('button', { name: /settings/i }).first().waitFor();
  fs.mkdirSync('e2e/.auth', { recursive: true });
  await context.storageState({ path: 'e2e/.auth/admin.json' });
  await browser.close();
}
