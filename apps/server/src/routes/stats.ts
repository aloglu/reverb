import { Hono } from 'hono';
import { inArray, and, count, eq, gte, isNull, lt, ne, or, sql, sum } from 'drizzle-orm';
import { MATURE_INTERVAL_DAYS } from '@reverb/shared';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { cards, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { answerStackId, clearHistory, countBucketsByStudyDay, loadStudyPlanInput, nextDueByStack, safeTimeZone, studyCounts, studyDayBounds, studyDayKey } from '../services/studyPlan.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_DAY_MS = DAY_MS / 2;
/** Reviews are counted in 15-minute groups; every time zone offset is a multiple of 15 minutes. */
const BUCKET_MS = 15 * 60 * 1000;

/** Match answerStackId without joining cards for account-wide statistics. */
export function withinScope(db: ReverbDb, userId: string, scope?: string[]) {
  if (!scope) return;
  return or(
    and(isNull(reviewLogs.cardId), inArray(reviewLogs.stackId, scope)),
    inArray(
      reviewLogs.cardId,
      db
        .select({ id: cards.id })
        .from(cards)
        .where(and(eq(cards.userId, userId), inArray(cards.stackId, scope))),
    ),
  );
}

// Cast to integer because node:sqlite sends JS numbers as REAL.
export function activityBuckets(db: ReverbDb, userId: string, scope?: string[]) {
  return db
    .select({ bucket: sql<number>`cast(${reviewLogs.reviewedAt} / ${BUCKET_MS} as integer)`, n: count() })
    .from(reviewLogs)
    .where(and(eq(reviewLogs.userId, userId), withinScope(db, userId, scope)))
    .groupBy(sql`1`);
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const STATE_NEW = 0;
const STATE_REVIEW = 2;

function percent(passed: number, total: number): number | null {
  return total > 0 ? Math.round((passed / total) * 100) : null;
}

export function createStatsRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    return c.json(await learningStats(db,session.user.id,session.user.preferences));
  });

  app.delete('/history', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    await transaction(() => clearHistory(db, session.user.id, safeTimeZone(session.user.preferences.timeZone), Date.now()));
    return c.json({ ok: true });
  });

  return app;
}

export async function learningStats(db:ReverbDb,userId:string,preferences:import('@reverb/shared').UserPreferences,scope?:string[]){

    const zone = safeTimeZone(preferences.timeZone);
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
        .where(and(eq(reviewLogs.userId, userId),withinScope(db,userId,scope), eq(reviewLogs.mode, 'fsrs')))
        .groupBy(sql`1`),
      // 2. Activity, in 15-minute groups, so that days can follow the user's time zone.
      activityBuckets(db, userId,scope),
      db
        .select({ n: count(), ms: sum(reviewLogs.elapsedMs) })
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, userId),withinScope(db,userId,scope), gte(reviewLogs.reviewedAt, today.start))),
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

    const countByDay = countBucketsByStudyDay(activityRows, zone, BUCKET_MS);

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

    // 5, 6 & 7. Forecast, card maturity, and per-stack totals/retention/due counts in one parallel batch.
    const [forecast, cardSummaryRows, userStacks, stackRetention, plan] = await Promise.all([
      learningForecast(db, userId, zone, scope, now),
      db
        .select({
          stackId: cards.stackId,
          total: count(),
          newCards: sql<number>`sum(case when ${cards.state} = ${STATE_NEW} then 1 else 0 end)`,
          mature: sql<number>`sum(case when ${cards.state} = ${STATE_REVIEW} and ${cards.scheduledDays} >= ${MATURE_INTERVAL_DAYS} then 1 else 0 end)`,
        })
        .from(cards)
        .where(and(eq(cards.userId, userId),scope?inArray(cards.stackId,scope):undefined))
        .groupBy(cards.stackId),
      db.select({ id: stacks.id, name: stacks.name }).from(stacks).where(and(eq(stacks.userId, userId),scope?inArray(stacks.id,scope):undefined)),
      db
        .select({ stackId: answerStackId, n: count(), passed })
        .from(reviewLogs)
        .leftJoin(cards, eq(reviewLogs.cardId, cards.id))
        .where(and(eq(reviewLogs.userId, userId),withinScope(db,userId,scope), eq(reviewLogs.mode, 'fsrs')))
        .groupBy(answerStackId),
      loadStudyPlanInput(db, userId, preferences, now),
    ]);

    let matureCount = 0;
    let newCardCount = 0;
    let totalCardsCount = 0;
    const totalsByStack = new Map<string, number>();
    for (const row of cardSummaryRows) {
      const m = Number(row.mature ?? 0);
      const nw = Number(row.newCards ?? 0);
      matureCount += m;
      newCardCount += nw;
      totalCardsCount += row.total;
      totalsByStack.set(row.stackId, row.total);
    }
    const maturity = {
      mature: matureCount,
      learning: Math.max(0, totalCardsCount - matureCount - newCardCount),
      newCards: newCardCount,
      total: totalCardsCount,
    };

    const retentionByStack = new Map(stackRetention.map((r) => [r.stackId, r]));
    const due = studyCounts(plan);
    const nextDue = await nextDueByStack(db, userId, plan, due.byStack, zone);
    const stackHealth = userStacks.map((st) => {
      const next = nextDue.get(st.id);
      const ret = retentionByStack.get(st.id);
      return {
        id: st.id,
        name: st.name,
        totalCards: totalsByStack.get(st.id) ?? 0,
        dueCount: due.byStack.get(st.id) ?? 0,
        dueNew: due.newByStack.get(st.id) ?? 0,
        nextDue: next === undefined ? null : new Date(next).toISOString(),
        retentionRate: ret ? percent(Number(ret.passed ?? 0), ret.n) : null,
      };
    });

    // One stack has its own limits. All stacks together also share the limits of the Default preset.
    const addUp = (key: 'dueCount' | 'dueNew') => stackHealth.reduce((n, s) => n + s[key], 0);
    const [dueCards, dueNew] = scope ? [addUp('dueCount'), addUp('dueNew')] : [due.total, due.newTotal];

    return ({
      dueToday: { cards: dueCards, newCards: dueNew, reviews: dueCards - dueNew },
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
}

/** 7-day forecast of cards already in study (new cards are not counted). Day 0 includes overdue cards. */
export async function learningForecast(
  db: ReverbDb,
  userId: string,
  timeZone: string | undefined,
  scope?: string[],
  now = Date.now(),
) {
  const zone = safeTimeZone(timeZone);
  const today = studyDayBounds(now, zone);
  const middleOfDay = (i: number) => today.start + i * DAY_MS + HALF_DAY_MS;
  const studied = and(
    eq(cards.userId, userId),
    scope ? inArray(cards.stackId, scope) : undefined,
    eq(cards.suspended, false),
    ne(cards.state, STATE_NEW),
  );
  const forecastDays = Array.from({ length: 7 }, (_, i) => {
    const bounds = studyDayBounds(middleOfDay(i), zone);
    const key = studyDayKey(middleOfDay(i), zone);
    return {
      bounds,
      day: i === 0 ? 'Now' : WEEKDAYS[new Date(key).getUTCDay()],
      today: i === 0,
      count: 0,
    };
  });
  const forecastRows = await db
    .select({ due: cards.due })
    .from(cards)
    .where(and(studied, lt(cards.due, forecastDays[6].bounds.end)));
  for (const row of forecastRows) {
    if (row.due < forecastDays[0].bounds.end) {
      forecastDays[0].count += 1;
      continue;
    }
    for (let i = 1; i < forecastDays.length; i++) {
      if (row.due >= forecastDays[i].bounds.start && row.due < forecastDays[i].bounds.end) {
        forecastDays[i].count += 1;
        break;
      }
    }
  }
  return forecastDays.map(({ day, count: cCount, today: isToday }) => ({
    day,
    count: cCount,
    today: isToday,
  }));
}
