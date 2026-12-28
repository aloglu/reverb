import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('notification taps open the exact batch or approval and never leave reverb', async () => {
  const handlers: Record<string, (event: object) => void> = {};
  const origin = 'https://reverb.example';
  const actions: string[] = [];
  const event = {
    waitUntil(task: Promise<void>) {
      pending = task;
    },
  };
  let pending: Promise<void> | undefined;
  const self = {
    addEventListener(name: string, handler: (event: object) => void) {
      handlers[name] = handler;
    },
    location: { origin },
    registration: {
      showNotification: async (title: string, options: NotificationOptions) => {
        actions.push(title, options.body!, options.data.path);
      },
    },
    navigator: {
      setAppBadge: async (n: number) => {
        actions.push('badge ' + n);
      },
      clearAppBadge: async () => {
        actions.push('clear');
      },
    },
    clients: {
      matchAll: async () => [{ url: origin + '/', focus: () => actions.push('focus') }],
      openWindow: async (url: string) => actions.push(url),
    },
  };
  runInNewContext(readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8'), { self, URL });
  const path = '/drafts/exact';
  handlers.push({ ...event, data: { json: () => ({ body: 'Ten drafts', path, badge: 7 }) } });
  await pending;
  assert.deepEqual(actions, ['reverb', 'Ten drafts', path, 'badge 7']);
  actions.length = 0;
  handlers.push({ ...event, data: { json: () => ({ body: 'Request', path: '/approve?approval=one', badge: 0 }) } });
  await pending;
  assert.ok(actions.includes('clear'));
  actions.length = 0;
  for (const path of ['/drafts/exact', '/approve?approval=one', '/', 'https://other.example/']) {
    handlers.notificationclick({ ...event, notification: { close() {}, data: { path } } });
    await pending;
  }
  assert.deepEqual(actions, [origin + '/drafts/exact', origin + '/approve?approval=one', 'focus']);
});
