import { useEffect, useRef, useState } from 'react';
import type { NotificationSettings } from '@reverb/shared';
import { ApiError, apiFetch } from './api';
import { playClick } from './sound';

const base = '/api/notifications';
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const initial = (): NotificationSettings => ({
  study: true,
  time: '09:00',
  timeZone: timeZone(),
  drafts: true,
  approvals: true,
  badge: true,
});
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const supportsBadge = () =>
  typeof navigator.setAppBadge === 'function' && typeof navigator.clearAppBadge === 'function';
const blocked = 'Allow notifications for reverb in your device or browser settings.';
const unavailable = 'Notifications need a supported browser. On iPhone, open reverb from the Home Screen.';
const status = (sub?: PushSubscription | null) =>
  apiFetch<{ publicKey: string; settings: NotificationSettings | null }>(base + '/status', {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ url: sub?.endpoint ?? null }),
  });

async function save(sub: PushSubscription, settings: NotificationSettings) {
  await apiFetch(base, { method: 'PUT', body: JSON.stringify({ subscription: sub, settings }) });
}

async function register() {
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') throw new Error(permission === 'denied' ? blocked : 'Notifications are still off.');
  const { publicKey } = await status();
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active) throw new Error('Reopen reverb to finish setting up notifications.');
  const manager = registration.pushManager;
  const existing = await manager.getSubscription();
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/') + '='), (ch) => ch.charCodeAt(0));
  if (existing) {
    const previous = existing.options.applicationServerKey;
    if (previous && new Uint8Array(previous).every((v, i) => key[i] === v)) return existing;
    await existing.unsubscribe();
  }
  return manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

export function useNotifications(userId: string | null | undefined, due: number | undefined) {
  const [settings, setSettings] = useState(initial);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const subscription = useRef<PushSubscription | null>(null);
  const owner = useRef(userId);
  owner.current = userId;
  const version = useRef(0);
  const saving = useRef(false);
  const queued = useRef<NotificationSettings | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    subscription.current = null;
    queued.current = null;
    setLoaded(false);
    setSettings(initial());
    setEnabled(false);
    setError('');
    if (!userId || !supported()) return;
    async function refresh() {
      if (saving.current) return;
      const request = ++version.current;
      if (Notification.permission !== 'granted') {
        setLoaded(true);
        setEnabled(false);
        setError(Notification.permission === 'denied' ? blocked : '');
        return;
      }
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        const current = sub ? (await status(sub)).settings : null;
        if (request !== version.current) return;
        subscription.current = sub ?? null;
        setEnabled(!!current);
        setError('');
        setLoaded(true);
        if (current && sub) {
          const moved = current.timeZone !== timeZone();
          current.timeZone = timeZone();
          setSettings(current);
          if (moved) await save(sub, current);
        }
      } catch (e) {
        if (request !== version.current) return;
        setLoaded(true);
        if (e instanceof ApiError && e.status === 401) setEnabled(false);
        setError('Could not check notification settings. Reopen reverb to try again.');
      }
    }
    void refresh();
    const resume = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', refresh);
    return () => {
      version.current++;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', refresh);
    };
  }, [userId]);

  useEffect(() => {
    if (userId === undefined || !supportsBadge() || (userId && (!loaded || due === undefined))) return;
    if (userId && enabled && settings.badge && due) void navigator.setAppBadge(due).catch(() => {});
    else void navigator.clearAppBadge().catch(() => {});
  }, [due, enabled, settings.badge, userId, loaded]);

  async function change(next: NotificationSettings | null) {
    if (!supported() || !userId) return;
    if (saving.current) {
      // The native time input can emit several values before the first save returns.
      if (next && enabled) {
        queued.current = next;
        setSettings(next);
      }
      return;
    }
    version.current++;
    saving.current = true;
    setBusy(true);
    setError('');
    playClick(420);
    let previous = settings;
    if (next && enabled) setSettings(next);
    try {
      if (next) {
        const sub = (enabled && subscription.current) || (await register());
        if (owner.current !== userId) return;
        do {
          queued.current = null;
          await save(sub, next);
          if (owner.current !== userId) return;
          previous = next;
          next = queued.current as NotificationSettings | null;
        } while (next);
        subscription.current = sub;
        setSettings(previous);
        setEnabled(true);
        setLoaded(true);
      } else {
        const sub = subscription.current;
        if (sub) {
          await apiFetch(base, { method: 'DELETE', body: JSON.stringify({ url: sub.endpoint }) });
          await sub.unsubscribe().catch(() => false);
        }
        subscription.current = null;
        setEnabled(false);
      }
    } catch (e) {
      if (owner.current !== userId) return;
      setSettings(previous);
      setError(
        Notification.permission === 'denied'
          ? blocked
          : e instanceof Error
            ? e.message
            : 'Could not save notification settings.',
      );
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  return {
    settings,
    enabled,
    busy,
    change,
    ready: loaded || !supported(),
    problem: supported() ? error : unavailable,
    supported: supported(),
  };
}
