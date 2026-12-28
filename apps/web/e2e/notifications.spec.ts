import { test, expect } from '@playwright/test';
import { createECDH, randomBytes } from 'node:crypto';
import { makeStack } from './helpers';

// WebKit in the test runner has no OS notification provider.
function provideMissingAPIs() {
  if (typeof Notification === 'undefined') Object.defineProperty(window, 'Notification', { value: {} });
  if (typeof PushManager === 'undefined') {
    class TestPushManager {}
    Object.defineProperty(window, 'PushManager', { value: TestPushManager });
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', {
      value: new TestPushManager(),
    });
  }
}

test('notification permission, reminder reveal, badge, persistence and device opt-out', async ({ page }) => {
  const sub = {
    endpoint: 'https://web.push.apple.com/' + randomBytes(24).toString('hex'),
    keys: {
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
  // Exercise the real service worker registration and API without contacting a push service.
  await page.addInitScript(provideMissingAPIs);
  await page.addInitScript((sub) => {
    Object.defineProperty(Notification, 'permission', {
      get: () => localStorage.getItem('mock-permission') || 'default',
    });
    Notification.requestPermission = async () => {
      localStorage.setItem('mock-permission', 'granted');
      return 'granted' as const;
    };
    const subscription = {
      ...sub,
      options: {},
      unsubscribe: async () => {
        localStorage.removeItem('mock-sub');
        return true;
      },
      toJSON: () => sub,
    };
    PushManager.prototype.subscribe = async function (options) {
      if (!options?.applicationServerKey || !options.userVisibleOnly) throw Error('Missing push options');
      localStorage.setItem('mock-sub', '1');
      return subscription as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async function () {
      return localStorage.getItem('mock-sub') ? (subscription as unknown as PushSubscription) : null;
    };
    navigator.setAppBadge = async (n) => {
      document.documentElement.dataset.badge = String(n);
    };
    navigator.clearAppBadge = async () => {
      document.documentElement.dataset.badge = '0';
    };
  }, sub);
  await makeStack(page, [{ front: 'Test badge' }]);
  await page.goto('/settings');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  const section = page.locator('#settings-notifications');
  const toggle = (name: string) => section.getByRole('switch', { name });
  const master = toggle('Allow on This Device');
  await expect(master).not.toBeChecked();
  await expect(toggle('Daily Reminder')).toBeHidden();
  expect(await page.evaluate(() => Notification.permission)).toBe('default');
  await master.click();
  await expect(master).toBeChecked();
  await expect(toggle('Daily Reminder')).toBeChecked();
  await expect(toggle('App Icon Badge')).toBeChecked();
  const due = String((await (await page.request.get('/api/stacks')).json()).totalDue);
  await expect(page.locator('html')).toHaveAttribute('data-badge', due);
  await toggle('App Icon Badge').click();
  await expect(page.locator('html')).toHaveAttribute('data-badge', '0');
  await toggle('Daily Reminder').click();
  const time = page.getByLabel('Reminder time');
  await expect(time).toBeHidden();
  await toggle('Daily Reminder').click();
  await time.fill('17:32');
  await time.blur();
  await toggle('Drafts Ready').click();
  await expect(toggle('Drafts Ready')).not.toBeChecked();
  await expect(toggle('Drafts Ready')).toBeEnabled();
  await page.reload();
  await expect(master).toBeChecked();
  await expect(time).toHaveValue('17:32');
  await expect(toggle('Drafts Ready')).not.toBeChecked();
  await expect(toggle('Approval Requests')).toBeChecked();
  await expect(toggle('App Icon Badge')).not.toBeChecked();
  await expect.poll(() => section.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await master.click();
  await expect(master).not.toBeChecked();
  await expect(time).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('mock-sub'))).toBeNull();
});

test('denied permission leaves notifications off with recovery instructions', async ({ page }) => {
  await page.addInitScript(provideMissingAPIs);
  await page.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'denied' });
  });
  await page.goto('/settings');
  const section = page.locator('#settings-notifications');
  await expect(section.getByRole('switch', { name: 'Allow on This Device' })).not.toBeChecked();
  await expect(section.getByRole('status')).toContainText('device or browser settings');
  await expect(section.getByRole('switch', { name: 'Daily Reminder' })).toBeHidden();
});

test('without push support, Settings explains the iPhone installation step', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'Notification');
  });
  await page.goto('/settings');
  const section = page.locator('#settings-notifications');
  await expect(section.getByRole('switch', { name: 'Allow on This Device' })).toBeDisabled();
  await expect(section.getByRole('status')).toContainText('Home Screen');
});
