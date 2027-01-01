import { createECDH, ECDH } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { sendNotification, type PushSubscription } from 'web-push';
import { z } from 'zod';
import { approvalPath, type NotificationSettings } from '@reverb/shared';
import { notificationSettings } from '@reverb/shared/schemas';
import { getSessionUser, parseUserPreferences } from '../auth/session.js';
import type { DatabaseHandle, ReverbDb } from '../db/client.js';
import { aiDrafts, mcpRecords, pushDevices, pushQueue, sessions, users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { check, digest } from './library.js';
import { isRestoring } from './restoreMode.js';
import { loadStudyPlanInput, planFor, studyDayKey } from './studyPlan.js';

const minute = 60_000;
/** A reminder that was missed (reverb restarted, or was busy) still goes out this many minutes late. */
const LATE_MINUTES = 60;
type Job = typeof pushQueue.$inferSelect;
type Device = typeof pushDevices.$inferSelect;

// Only send to browser push services. Never turn a submitted URL into an arbitrary HTTP request.
function pushURL(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  return (
    (url.hostname === 'fcm.googleapis.com' && url.pathname.startsWith('/fcm/send/')) ||
    url.hostname === 'web.push.apple.com' ||
    url.hostname === 'updates.push.services.mozilla.com' ||
    url.hostname.endsWith('.notify.windows.com')
  );
}
const endpoint = z.string().max(4096).refine(pushURL);
const subscriptionSchema = z.object({
  endpoint,
  keys: z.object({
    auth: z.base64url().length(22),
    p256dh: z
      .base64url()
      .length(87)
      .refine((key) => {
        try {
          ECDH.convertKey(Buffer.from(key, 'base64url'), 'prime256v1');
          return true;
        } catch {
          return false;
        }
      }),
  }),
});

export function pushIdentity(config: ServerConfig) {
  const key = createECDH('prime256v1');
  key.setPrivateKey(config.keys.pushKey);
  return {
    // Web Push requires an HTTPS contact URL even on the localhost development server.
    subject: 'https://' + config.appUrl.host,
    publicKey: key.getPublicKey().toString('base64url'),
    privateKey: config.keys.pushKey.toString('base64url'),
  };
}

export function notificationRoutes(handle: DatabaseHandle, config: ServerConfig) {
  const app = new Hono<{ Variables: { sessionId: string } }>();
  const { db } = handle;
  const { publicKey } = pushIdentity(config);
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    c.set('sessionId', session.sessionId);
    await next();
  });
  const mine = (id: string, session: string) => and(eq(pushDevices.id, id), eq(pushDevices.sessionId, session));
  app.post('/status', async (c) => {
    const { url } = z.object({ url: z.string().max(4096).nullable() }).parse(await c.req.json());
    const [device] = url
      ? await db
          .select()
          .from(pushDevices)
          .where(mine(digest(url), c.get('sessionId')))
      : [];
    return c.json({ publicKey, settings: device ? JSON.parse(device.settings) : null });
  });
  app.put('/', async (c) => {
    const sessionId = c.get('sessionId');
    const { subscription, settings } = z
      .strictObject({ subscription: subscriptionSchema, settings: notificationSettings })
      .parse(await c.req.json());
    const id = digest(subscription.endpoint);
    await handle.transaction(async () => {
      const [old] = await db.select().from(pushDevices).where(eq(pushDevices.id, id));
      if (old && old.sessionId !== sessionId) {
        // A browser can sign in to a new account. Nothing queued for its last owner may follow it.
        await db.delete(pushDevices).where(eq(pushDevices.id, id));
      }
      const [count] = await db
        .select({ n: sql<number>`count(*)` })
        .from(pushDevices)
        .where(eq(pushDevices.sessionId, sessionId));
      check(old?.sessionId === sessionId || count.n < 8, 'Too many notification subscriptions.', 429);
      const values = {
        subscription: JSON.stringify(encryptSecret(JSON.stringify(subscription), config.keys.encryptionKey)),
        settings: JSON.stringify(settings),
      };
      const previous: NotificationSettings | null = old?.sessionId === sessionId ? JSON.parse(old.settings) : null;
      const set: typeof values & { lastDay?: string | null } = { ...values };
      if (settings.study && (!previous?.study || previous.time !== settings.time)) {
        // A new time starts again. One that passed a moment ago is for tomorrow: it is not a missed reminder.
        const { late, day } = reminderAt(settings, Date.now());
        set.lastDay = late > 0 && late < LATE_MINUTES ? day : null;
      }
      await db
        .insert(pushDevices)
        .values({ id, sessionId, ...set })
        .onConflictDoUpdate({ target: pushDevices.id, set });
      if (previous) {
        for (const kind of ['drafts', 'approvals', 'study'] as const) {
          if (!settings[kind] || (kind === 'study' && previous.time !== settings.time))
            await db.delete(pushQueue).where(and(eq(pushQueue.deviceId, id), eq(pushQueue.kind, kind)));
        }
      }
    });
    return c.json({ ok: true });
  });
  app.delete('/', async (c) => {
    const { url } = z.object({ url: z.string().max(4096) }).parse(await c.req.json());
    await db.delete(pushDevices).where(mine(digest(url), c.get('sessionId')));
    return c.json({ ok: true });
  });
  return app;
}

/** Minutes since the reminder time, on the device's clock, and the study day that the reminder is for. */
function reminderAt({ time, timeZone }: NotificationSettings, now: number) {
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).format(now);
  const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  const late = (minutes(local) - minutes(time) + 1440) % 1440;
  return { late, day: studyDayKey(now - late * minute, timeZone) };
}

// Enqueue in the same transaction as the change. Never contact a push service until commit.
export async function notify(
  db: ReverbDb,
  userId: string,
  kind: 'drafts' | 'approvals',
  target: string,
  expiresAt = Date.now() + 60 * minute,
) {
  const devices = await db
    .select({ id: pushDevices.id, settings: pushDevices.settings })
    .from(pushDevices)
    .innerJoin(sessions, eq(sessions.id, pushDevices.sessionId))
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, Date.now())));
  for (const device of devices) {
    if (!JSON.parse(device.settings)[kind]) continue;
    await db
      .insert(pushQueue)
      .values({ deviceId: device.id, kind, target, expiresAt, nextAttempt: Date.now() })
      .onConflictDoNothing();
  }
}

export async function scheduleReminders(handle: DatabaseHandle, now: number) {
  const { db } = handle;
  const devices = await db
    .select({ device: pushDevices })
    .from(pushDevices)
    .innerJoin(sessions, eq(sessions.id, pushDevices.sessionId))
    .where(gt(sessions.expiresAt, now));
  for (const { device } of devices) {
    const settings: NotificationSettings = JSON.parse(device.settings);
    if (!settings.study) continue;
    const { late, day } = reminderAt(settings, now);
    if (late >= LATE_MINUTES || day === device.lastDay) continue;
    await handle.transaction(async () => {
      const [claimed] = await db
        .update(pushDevices)
        .set({ lastDay: day })
        .where(
          and(
            eq(pushDevices.id, device.id),
            eq(pushDevices.settings, device.settings),
            eq(pushDevices.sessionId, device.sessionId),
            sql`coalesce(${pushDevices.lastDay}, '') <> ${day}`,
          ),
        )
        .returning({ id: pushDevices.id });
      if (claimed)
        await db
          .insert(pushQueue)
          .values({ deviceId: device.id, kind: 'study', target: day, expiresAt: now + 15 * minute, nextAttempt: now });
    });
  }
}

export type PushMessage = { body: string; path: string; badge?: number; tag: string };
async function message(
  db: ReverbDb,
  job: Job,
  device: Device,
  user: { id: string; preferencesJson: string },
  now: number,
): Promise<PushMessage | null> {
  const settings: NotificationSettings = JSON.parse(device.settings);
  const { kind, target } = job;
  if (!settings[kind] || job.expiresAt <= now) return null;
  let due = 0;
  if (settings.badge || kind === 'study') {
    const input = await loadStudyPlanInput(db, user.id, parseUserPreferences(user.preferencesJson), now);
    due = planFor(input, true).length;
  }
  const common = { tag: kind === 'study' ? kind : kind + '-' + target, badge: settings.badge ? due : undefined };
  if (kind === 'study') {
    if (!due || studyDayKey(now, settings.timeZone) !== target) return null;
    return { ...common, body: due + (due === 1 ? ' card is due today.' : ' cards are due today.'), path: '/' };
  }
  if (kind === 'drafts') {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(aiDrafts)
      .where(and(eq(aiDrafts.userId, user.id), eq(aiDrafts.batchId, target)));
    if (!row.count) return null;
    return {
      ...common,
      body: row.count + (row.count === 1 ? ' draft is ready for review.' : ' drafts are ready for review.'),
      path: '/drafts/' + encodeURIComponent(target),
    };
  }
  const [pending] = await db
    .select({ id: mcpRecords.id })
    .from(mcpRecords)
    .where(
      and(
        eq(mcpRecords.kind, 'pending'),
        eq(mcpRecords.userId, user.id),
        eq(mcpRecords.id, target),
        gt(mcpRecords.expiresAt, now),
        sql`json_extract(${mcpRecords.value}, '$.view.form') = 0`,
      ),
    );
  return pending ? { ...common, body: 'An assistant needs your approval.', path: approvalPath(target) } : null;
}

type Sender = (subscription: PushSubscription, payload: PushMessage, ttl: number) => Promise<void>;
export async function deliverNotifications(handle: DatabaseHandle, config: ServerConfig, now: number, send: Sender) {
  const { db } = handle;
  const jobs = await db
    .select()
    .from(pushQueue)
    .where(lte(pushQueue.nextAttempt, now))
    .orderBy(pushQueue.nextAttempt)
    .limit(12);
  await Promise.all(
    jobs.map(async (job) => {
      const match = and(
        eq(pushQueue.deviceId, job.deviceId),
        eq(pushQueue.kind, job.kind),
        eq(pushQueue.target, job.target),
        eq(pushQueue.nextAttempt, job.nextAttempt),
      );
      const [row] = await db
        .select({ device: pushDevices, user: { id: users.id, preferencesJson: users.preferencesJson } })
        .from(pushDevices)
        .innerJoin(sessions, eq(pushDevices.sessionId, sessions.id))
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(and(eq(pushDevices.id, job.deviceId), gt(sessions.expiresAt, now)));
      const payload = row && (await message(db, job, row.device, row.user, now));
      if (payload) {
        try {
          const sub = subscriptionSchema.parse(
            JSON.parse(decryptSecret(JSON.parse(row.device.subscription), config.keys.encryptionKey)),
          );
          const [live] = await db
            .select({ id: pushQueue.deviceId })
            .from(pushQueue)
            .innerJoin(pushDevices, eq(pushDevices.id, pushQueue.deviceId))
            .where(
              and(
                match,
                eq(pushDevices.sessionId, row.device.sessionId),
                eq(pushDevices.settings, row.device.settings),
              ),
            );
          if (!live || isRestoring()) return;
          await send(sub, payload, Math.max(1, Math.floor((job.expiresAt - now) / 1000)));
        } catch (error) {
          const code = (error as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) {
            await db
              .delete(pushDevices)
              .where(and(eq(pushDevices.id, job.deviceId), eq(pushDevices.subscription, row.device.subscription)));
          } else if ((!code || code === 429 || code >= 500) && now + minute < job.expiresAt) {
            await db
              .update(pushQueue)
              .set({ nextAttempt: now + minute })
              .where(match);
            return;
          } else {
            // A push error can contain the endpoint and keys. Never log the exception.
            console.warn('Push delivery failed', code ?? 'before a response');
          }
        }
      }
      await db.delete(pushQueue).where(match);
    }),
  );
}

export function startNotifications(handle: DatabaseHandle, config: ServerConfig) {
  const vapidDetails = pushIdentity(config);
  const send: Sender = async (subscription, payload, TTL) => {
    await sendNotification(subscription, JSON.stringify(payload), { vapidDetails, TTL, timeout: 10000 });
  };
  let busy = false,
    lastMinute = -1;
  async function tick() {
    if (busy || isRestoring() || !handle.isOpen()) return;
    busy = true;
    try {
      const now = Date.now();
      if (lastMinute !== Math.floor(now / minute)) {
        await scheduleReminders(handle, now);
        lastMinute = Math.floor(now / minute);
      }
      await deliverNotifications(handle, config, now, send);
    } catch {
      console.warn('Could not process notifications. Will retry.');
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(tick, 2000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
