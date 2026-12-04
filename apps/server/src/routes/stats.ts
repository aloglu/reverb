import { Hono } from 'hono';
import { and, count, eq, gte, lt, ne, sql, sum } from 'drizzle-orm';
import { MATURE_INTERVAL_DAYS } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { cards, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { loadStudyPlanInput, safeTimeZone, studyCounts, studyDayBounds, studyDayKey } from '../services/studyPlan.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_DAY_MS = DAY_MS / 2;
/** Reviews are counted in 15-minute groups; every time zone offset is a multiple of 15 minutes. */
const BUCKET_MS = 15 * 60 * 1000;

/**
 * Reviews counted in 15-minute groups. Every time zone's offset is a multiple
 * of 15 minutes, so a group never spans two study days.
 * The cast matters: node:sqlite sends JS numbers as REAL, and REAL division
 * would give each review its own group.
 */
export function activityBuckets(db: ReverbDb, userId: string) {
  return db
    .select({ bucket: sql<number>`cast(${reviewLogs.reviewedAt} / ${BUCKET_MS} as integer)`, n: count() })
    .from(reviewLogs)
    .where(eq(reviewLogs.userId, userId))
    .groupBy(sql`1`);
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const STATE_NEW = 0;
const STATE_REVIEW = 2;

function percent(passed: number, total: number): number | null {
  return total > 0 ? Math.round((passed / total) * 100) : null;
}

export function createStatsRoutes(db: ReverbDb, config: ServerConfig) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const userId = session.user.id;
    const zone = safeTimeZone(session.user.preferences.timeZone);
    const now = Date.now();
    const today = studyDayBounds(now, zone);
    const todayKey = studyDayKey(now, zone);
    // A time in the middle of the study day `i` days from today (negative = past).
    const middleOfDay = (i: number) => today.start + i * DAY_MS + HALF_DAY_MS;

    // 1. Retention: the share of scheduled answers that were not "Again".
    //    Review-state cards are used when there are any, as they show long-term memory.
    const passed = sql<number>`sum(case when ${reviewLogs.rating} >= 2 then 1 else 0 end)`;
    const [retentionRows, activityRows, todayRows] = await Promise.all([
      db
        .select({ review: sql<number>`${reviewLogs.stateBefore} = ${STATE_REVIEW}`, n: count(), passed })
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, userId), eq(reviewLogs.mode, 'fsrs')))
        .groupBy(sql`1`),
      // 2. Activity, in 15-minute groups, so that days can follow the user's time zone.
      activityBuckets(db, userId),
      db
        .select({ n: count(), ms: sum(reviewLogs.elapsedMs) })
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, userId), gte(reviewLogs.reviewedAt, today.start))),
    ]);

    const reviewRet = retentionRows.find((r) => Number(r.review) === 1);
    const allN = retentionRows.reduce((s, r) => s + r.n, 0);
    const allPassed = retentionRows.reduce((s, r) => s + Number(r.passed ?? 0), 0);
    const retentionRate =
      reviewRet && reviewRet.n > 0 ? percent(Number(reviewRet.passed ?? 0), reviewRet.n) : percent(allPassed, allN);
    // How many answers the retention rate counts.
    const retentionAnswers = reviewRet && reviewRet.n > 0 ? reviewRet.n : allN;

    const todayCount = todayRows[0]?.n ?? 0;
    const todayMinutes = Math.round(Number(todayRows[0]?.ms ?? 0) / 60000);

    const countByDay = new Map<string, number>();
    for (const row of activityRows) {
      const key = studyDayKey(row.bucket * BUCKET_MS, zone);
      countByDay.set(key, (countByDay.get(key) ?? 0) + row.n);
    }

    // 3. Streak: days in a row with at least one review. Today counts only when it has reviews.
    let streakDays = 0;
    const firstDay = (countByDay.get(todayKey) ?? 0) > 0 ? 0 : 1;
    for (let d = firstDay; d < 3650; d++) {
      if ((countByDay.get(studyDayKey(middleOfDay(-d), zone)) ?? 0) === 0) break;
      streakDays++;
    }
    // The longest run of days with reviews, in all history (keys are YYYY-MM-DD).
    let bestStreakDays = 0;
    let run = 0;
    let prevDay = Number.NaN;
    for (const key of [...countByDay.keys()].sort()) {
      const day = Date.parse(`${key}T00:00:00Z`) / DAY_MS;
      run = day - prevDay === 1 ? run + 1 : 1;
      prevDay = day;
      if (run > bestStreakDays) bestStreakDays = run;
    }
    bestStreakDays = Math.max(bestStreakDays, streakDays);

    // 4. 4-week activity heatmap ending today.
    const heatmapRaw = Array.from({ length: 28 }, (_, i) => {
      const date = studyDayKey(middleOfDay(i - 27), zone);
      return { date, count: countByDay.get(date) ?? 0 };
    });
    const maxHeat = Math.max(1, ...heatmapRaw.map((h) => h.count));
    const heatmap = heatmapRaw.map((h) => {
      let level: 0 | 1 | 2 | 3 = 0;
      if (h.count > 0) {
        const ratio = h.count / maxHeat;
        level = ratio > 0.66 ? 3 : ratio > 0.33 ? 2 : 1;
      }
      return { ...h, level };
    });

    // 5. 7-day forecast of cards already in study (new cards are not counted).
    //    Day 0 also holds overdue cards.
    const studied = and(eq(cards.userId, userId), eq(cards.suspended, false), ne(cards.state, STATE_NEW));
    const forecast = await Promise.all(
      Array.from({ length: 7 }, async (_, i) => {
        const bounds = studyDayBounds(middleOfDay(i), zone);
        const range = i === 0 ? lt(cards.due, bounds.end) : and(gte(cards.due, bounds.start), lt(cards.due, bounds.end));
        const [{ n }] = await db.select({ n: count() }).from(cards).where(and(studied, range));
        const key = studyDayKey(middleOfDay(i), zone);
        return { day: i === 0 ? 'Now' : WEEKDAYS[new Date(key).getUTCDay()], count: n, today: i === 0 };
      }),
    );

    // 6. Card maturity, with a 21-day line between young and mature cards.
    const kind = sql<string>`case
      when ${cards.state} = ${STATE_NEW} then 'new'
      when ${cards.state} = ${STATE_REVIEW} and ${cards.scheduledDays} >= ${MATURE_INTERVAL_DAYS} then 'mature'
      else 'learning' end`;
    const maturityRows = await db
      .select({ kind, n: count() })
      .from(cards)
      .where(eq(cards.userId, userId))
      .groupBy(sql`1`);
    const byKind = (k: string) => maturityRows.find((r) => r.kind === k)?.n ?? 0;
    const maturity = {
      mature: byKind('mature'),
      learning: byKind('learning'),
      newCards: byKind('new'),
      total: maturityRows.reduce((s, r) => s + r.n, 0),
    };

    // 7. Per-stack health. "Due" uses the daily limits, so it matches Study.
    const [userStacks, totals, stackRetention, plan] = await Promise.all([
      db.select({ id: stacks.id, name: stacks.name }).from(stacks).where(eq(stacks.userId, userId)),
      db.select({ stackId: cards.stackId, n: count() }).from(cards).where(eq(cards.userId, userId)).groupBy(cards.stackId),
      db
        .select({ stackId: cards.stackId, n: count(), passed })
        .from(reviewLogs)
        .innerJoin(cards, eq(reviewLogs.cardId, cards.id))
        .where(and(eq(reviewLogs.userId, userId), eq(reviewLogs.mode, 'fsrs')))
        .groupBy(cards.stackId),
      loadStudyPlanInput(db, userId, session.user.preferences, now),
    ]);
    const dueByStack = studyCounts(plan).byStack;
    const stackHealth = userStacks.map((st) => {
      const ret = stackRetention.find((r) => r.stackId === st.id);
      return {
        id: st.id,
        name: st.name,
        totalCards: totals.find((t) => t.stackId === st.id)?.n ?? 0,
        dueCount: dueByStack.get(st.id) ?? 0,
        retentionRate: ret ? percent(Number(ret.passed ?? 0), ret.n) : null,
      };
    });

    return c.json({
      retentionRate,
      retentionAnswers,
      todayCount,
      todayMinutes,
      streakDays,
      bestStreakDays,
      forecast,
      heatmap,
      maturity,
      stackHealth,
    });
  });

  return app;
}
