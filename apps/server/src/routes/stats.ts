import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { cards, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function localDayKey(timestampMs: number, tzOffsetMinutes: number): string {
  const shifted = new Date(timestampMs - tzOffsetMinutes * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function startOfLocalDayMs(nowMs: number, tzOffsetMinutes: number): number {
  const shifted = new Date(nowMs - tzOffsetMinutes * 60 * 1000);
  const startUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  return startUtc + tzOffsetMinutes * 60 * 1000;
}

export function createStatsRoutes(db: ReverbDb, config: ServerConfig) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const tzRaw = Number(c.req.query('tzOffsetMinutes') ?? 0);
    const tzOffsetMinutes = Number.isFinite(tzRaw) ? Math.max(-840, Math.min(840, Math.round(tzRaw))) : 0;
    const now = Date.now();
    const todayStart = startOfLocalDayMs(now, tzOffsetMinutes);
    const todayKey = localDayKey(now, tzOffsetMinutes);

    const [userStacks, userCards, userLogs] = await Promise.all([
      db.select().from(stacks).where(eq(stacks.userId, session.user.id)),
      db.select().from(cards).where(eq(cards.userId, session.user.id)),
      db.select().from(reviewLogs).where(eq(reviewLogs.userId, session.user.id)),
    ]);

    // 1. Retention rate (prefer mature reviews, fallback to all FSRS reviews)
    const fsrsLogs = userLogs.filter((l) => l.mode === 'fsrs');
    const matureLogs = fsrsLogs.filter((l) => l.stateBefore === 2);
    const retentionSource = matureLogs.length > 0 ? matureLogs : fsrsLogs;
    const retentionRate =
      retentionSource.length > 0
        ? Math.round((retentionSource.filter((l) => l.rating >= 2).length / retentionSource.length) * 100)
        : null;

    // 2. Today's reviews & focus minutes
    const todayLogs = userLogs.filter((l) => localDayKey(l.reviewedAt, tzOffsetMinutes) === todayKey);
    const todayCount = todayLogs.length;
    const todayMinutes = Math.round(todayLogs.reduce((sum, l) => sum + l.elapsedMs, 0) / 60000);

    // 3. Daily counts map for Streak & 4-Week Heatmap
    const countByDay = new Map<string, number>();
    for (const log of userLogs) {
      const key = localDayKey(log.reviewedAt, tzOffsetMinutes);
      countByDay.set(key, (countByDay.get(key) ?? 0) + 1);
    }

    let streakDays = 0;
    const startOffset = (countByDay.get(todayKey) ?? 0) > 0 ? 0 : 1;
    for (let d = startOffset; d < 3650; d++) {
      const key = localDayKey(todayStart - d * DAY_MS, tzOffsetMinutes);
      if ((countByDay.get(key) ?? 0) > 0) {
        streakDays++;
      } else {
        break;
      }
    }

    // 4. 4-week (28-day) activity heatmap ending today
    const heatmapRaw: { date: string; count: number }[] = [];
    for (let i = 27; i >= 0; i--) {
      const date = localDayKey(todayStart - i * DAY_MS, tzOffsetMinutes);
      heatmapRaw.push({ date, count: countByDay.get(date) ?? 0 });
    }
    const maxHeat = Math.max(1, ...heatmapRaw.map((h) => h.count));
    const heatmap = heatmapRaw.map((h) => {
      let level: 0 | 1 | 2 | 3 = 0;
      if (h.count > 0) {
        const ratio = h.count / maxHeat;
        level = ratio > 0.66 ? 3 : ratio > 0.33 ? 2 : 1;
      }
      return { ...h, level };
    });

    // 5. 7-day forecast (day 0 = overdue + due today)
    const activeCards = userCards.filter((card) => !card.suspended);
    const forecast = Array.from({ length: 7 }, (_, i) => {
      const bucketStart = todayStart + i * DAY_MS;
      const bucketEnd = bucketStart + DAY_MS;
      const count = activeCards.filter((card) =>
        i === 0 ? card.due < bucketEnd : card.due >= bucketStart && card.due < bucketEnd,
      ).length;
      const labelDate = new Date(bucketStart - tzOffsetMinutes * 60 * 1000);
      return {
        day: i === 0 ? 'Now' : WEEKDAYS[labelDate.getUTCDay()],
        count,
        today: i === 0,
      };
    });

    // 6. Card maturity breakdown
    let mature = 0;
    let learning = 0;
    let newCards = 0;
    for (const card of userCards) {
      if (card.state === 0) newCards++;
      else if (card.state === 2 && card.scheduledDays >= 7) mature++;
      else learning++;
    }

    // 7. Per-stack health
    const cardToStack = new Map(userCards.map((card) => [card.id, card.stackId]));
    const stackHealth = userStacks.map((st) => {
      const stCards = userCards.filter((card) => card.stackId === st.id);
      const dueCount = stCards.filter((card) => !card.suspended && card.due <= now).length;
      const stLogs = fsrsLogs.filter((l) => cardToStack.get(l.cardId) === st.id);
      const stRetention =
        stLogs.length > 0
          ? Math.round((stLogs.filter((l) => l.rating >= 2).length / stLogs.length) * 100)
          : null;

      return {
        id: st.id,
        name: st.name,
        totalCards: stCards.length,
        dueCount,
        retentionRate: stRetention,
      };
    });

    return c.json({
      retentionRate,
      todayCount,
      todayMinutes,
      streakDays,
      forecast,
      heatmap,
      maturity: {
        mature,
        learning,
        newCards,
        total: userCards.length,
      },
      stackHealth,
    });
  });

  return app;
}
