import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, asc, count, desc, gte, max, sql } from 'drizzle-orm';
import { createStackSchema, MATURE_INTERVAL_DAYS, MAX_AI_INSTRUCTIONS, stackStudyOptionsSchema } from '@reverb/shared';
import { pickUniqueSlug, slugifyStackName, type ReverbDb } from '../db/client.js';
import { cards, reviewLogs, stacks, studyPresets } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { cleanupOrphanedMedia } from './media.js';
import { answerStackId, loadStudyPlanInput, studyCounts, studyDayBounds, studyDayKey } from '../services/studyPlan.js';

const updateStackSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    tabColor: z.string().trim().min(1).max(32).optional(),
    aiInstructions: z.string().trim().max(MAX_AI_INSTRUCTIONS).optional(),
  })
  .merge(stackStudyOptionsSchema);

export function createStackRoutes(db: ReverbDb, config: ServerConfig) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const userStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.userId, session.user.id))
      .orderBy(asc(stacks.sortOrder), asc(stacks.createdAt));

    const now = Date.now();
    // Due counts follow the daily limits, so they match what Study will show.
    const plan = await loadStudyPlanInput(db, session.user.id, session.user.preferences, now);
    const counts = studyCounts(plan);
    const todayKey = studyDayKey(now, session.user.preferences.timeZone);
    const perStack = await db
      .select({
        stackId: cards.stackId,
        total: count(),
        lastReview: max(cards.lastReview),
        mature: sql<number>`sum(case when ${cards.state} = 2 and ${cards.scheduledDays} >= ${MATURE_INTERVAL_DAYS} then 1 else 0 end)`,
      })
      .from(cards)
      .where(eq(cards.userId, session.user.id))
      .groupBy(cards.stackId);

    // The last answer in each stack, for "Reviewed today" on the home screen.
    const lastByStack = await db
      .select({ stackId: answerStackId, at: max(reviewLogs.reviewedAt) })
      .from(reviewLogs)
      .leftJoin(cards, eq(reviewLogs.cardId, cards.id))
      .where(eq(reviewLogs.userId, session.user.id))
      .groupBy(answerStackId);

    const enriched = userStacks.map((st) => {
      const row = perStack.find((r) => r.stackId === st.id);
      const totalCards = row?.total ?? 0;
      const matureCount = Number(row?.mature ?? 0);
      const dueCount = counts.byStack.get(st.id) ?? 0;

      return {
        id: st.id,
        slug: st.slug || slugifyStackName(st.name),
        name: st.name,
        tabColor: st.tabColor,
        aiInstructions: st.aiInstructions,
        totalCards,
        dueCount,
        matureCount,
        // After the history is cleared, the cards still know when they were last answered.
        lastReviewAt: lastByStack.find((r) => r.stackId === st.id)?.at ?? row?.lastReview ?? null,
        study: {
          presetId: st.presetId && plan.options.presets.has(st.presetId) ? st.presetId : plan.options.defaultPreset.id,
          newLimit: st.newLimit,
          reviewLimit: st.reviewLimit,
          newLimitToday: st.limitsTodayDay === todayKey ? st.newLimitToday : null,
          reviewLimitToday: st.limitsTodayDay === todayKey ? st.reviewLimitToday : null,
          /** The limits that apply today, after "Today only" and "This stack". */
          effective: plan.options.limitsFor(st.id),
        },
        createdAt: st.createdAt,
      };
    });

    const totalDue = counts.total;
    return c.json({ stacks: enriched, totalDue, today: await todaySummary(db, session.user.id, plan, totalDue, now, session.user.preferences.timeZone) });
  });

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = createStackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Please enter a valid stack name.' }, 400);
    }

    const now = Date.now();
    const id = `stk_${crypto.randomUUID()}`;
    const existing = await db.select().from(stacks).where(eq(stacks.userId, session.user.id));
    const taken = new Set(existing.map((s) => s.slug).filter(Boolean));
    const slug = pickUniqueSlug(slugifyStackName(parsed.data.name), taken);

    await db.insert(stacks).values({
      id,
      userId: session.user.id,
      name: parsed.data.name,
      slug,
      tabColor: parsed.data.tabColor ?? 'accent',
      sortOrder: existing.length,
      createdAt: now,
      updatedAt: now,
    });

    return c.json({ id, slug, name: parsed.data.name, tabColor: parsed.data.tabColor ?? 'accent' }, 201);
  });

  app.patch('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = updateStackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid stack update.' }, 400);

    const stackId = c.req.param('id');
    const existing = await db
      .select()
      .from(stacks)
      .where(and(eq(stacks.id, stackId), eq(stacks.userId, session.user.id)))
      .limit(1);
    if (existing.length === 0) return c.json({ error: 'Stack not found.' }, 404);

    const nextName = parsed.data.name ?? existing[0].name;
    let nextSlug = existing[0].slug;
    if (parsed.data.name && parsed.data.name !== existing[0].name) {
      const userStacks = await db.select().from(stacks).where(eq(stacks.userId, session.user.id));
      const taken = new Set(userStacks.filter((s) => s.id !== stackId).map((s) => s.slug).filter(Boolean));
      nextSlug = pickUniqueSlug(slugifyStackName(nextName), taken);
    }

    // Study options: the preset must be one of the user's presets; null = Default.
    const { presetId, newLimit, reviewLimit, newLimitToday, reviewLimitToday } = parsed.data;
    if (presetId) {
      const owned = await db
        .select({ id: studyPresets.id })
        .from(studyPresets)
        .where(and(eq(studyPresets.id, presetId), eq(studyPresets.userId, session.user.id)))
        .limit(1);
      if (owned.length === 0) return c.json({ error: 'Preset not found.' }, 404);
    }
    const studyOptions: Partial<typeof stacks.$inferInsert> = {};
    if (presetId !== undefined) studyOptions.presetId = presetId;
    if (newLimit !== undefined) studyOptions.newLimit = newLimit;
    if (reviewLimit !== undefined) studyOptions.reviewLimit = reviewLimit;
    if (newLimitToday !== undefined || reviewLimitToday !== undefined) {
      // "Today only" limits are valid until the next study day starts (4 AM).
      const today = studyDayKey(Date.now(), session.user.preferences.timeZone);
      const sameDay = existing[0].limitsTodayDay === today;
      studyOptions.newLimitToday = newLimitToday !== undefined ? newLimitToday : sameDay ? existing[0].newLimitToday : null;
      studyOptions.reviewLimitToday =
        reviewLimitToday !== undefined ? reviewLimitToday : sameDay ? existing[0].reviewLimitToday : null;
      // A date only when a "Today only" limit is set.
      const anyToday = studyOptions.newLimitToday != null || studyOptions.reviewLimitToday != null;
      studyOptions.limitsTodayDay = anyToday ? today : null;
    }

    await db
      .update(stacks)
      .set({
        name: nextName,
        slug: nextSlug,
        tabColor: parsed.data.tabColor ?? existing[0].tabColor,
        aiInstructions: parsed.data.aiInstructions ?? existing[0].aiInstructions,
        ...studyOptions,
        updatedAt: Date.now(),
      })
      .where(eq(stacks.id, stackId));

    return c.json({ ok: true, slug: nextSlug });
  });

  app.delete('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const stackId = c.req.param('id');
    const stackCards = await db
      .select({ frontImageId: cards.frontImageId, backImageId: cards.backImageId })
      .from(cards)
      .where(and(eq(cards.stackId, stackId), eq(cards.userId, session.user.id)));
    const candidateMedia = stackCards.flatMap((r) => [r.frontImageId, r.backImageId]);
    await db.delete(stacks).where(and(eq(stacks.id, stackId), eq(stacks.userId, session.user.id)));
    await cleanupOrphanedMedia(db, config, session.user.id, candidateMedia);
    return c.json({ ok: true });
  });

  return app;
}

/** The answers that set the time estimate. Fewer than this gives no estimate. */
const ESTIMATE_MIN_ANSWERS = 10;
/** An answer slower than this counts as this long: the user was probably away. */
const ESTIMATE_MAX_MS = 60_000;

/**
 * What the home screen says about today: how many scheduled answers the user gave,
 * the usual time for one answer, and when work comes back when nothing is due.
 */
async function todaySummary(
  db: ReverbDb,
  userId: string,
  plan: Awaited<ReturnType<typeof loadStudyPlanInput>>,
  totalDue: number,
  now: number,
  timeZone: string,
) {
  const { start } = studyDayBounds(now, timeZone);
  const [todayRows, recent] = await Promise.all([
    db
      .select({ n: count() })
      .from(reviewLogs)
      .where(and(eq(reviewLogs.userId, userId), eq(reviewLogs.mode, 'fsrs'), gte(reviewLogs.reviewedAt, start))),
    db
      .select({ ms: reviewLogs.elapsedMs })
      .from(reviewLogs)
      .where(and(eq(reviewLogs.userId, userId), eq(reviewLogs.mode, 'fsrs')))
      .orderBy(desc(reviewLogs.reviewedAt))
      .limit(200),
  ]);

  // The median answer time: one long pause does not move it.
  const times = recent.map((r) => Math.min(r.ms, ESTIMATE_MAX_MS)).filter((ms) => ms > 0).sort((a, b) => a - b);
  const msPerCard = times.length >= ESTIMATE_MIN_ANSWERS ? times[Math.floor(times.length / 2)] : null;

  // When each learned card (not new) shows in Study, by the planner's rules:
  // a review card for the whole study day it falls in (from 4 AM), and a
  // learning card when it is within the learn ahead limit.
  // Only the first review card and the first learning card can be next. The
  // time zone math runs once: it is slow, and a user can have many cards.
  let nextReview = Infinity;
  let nextLearning = Infinity;
  let dueNow = false;
  for (const card of plan.candidates) {
    if (card.state === 0) continue;
    if (card.state === 2) {
      if (card.due < plan.dayEnd) dueNow = true;
      else nextReview = Math.min(nextReview, card.due);
    } else if (card.due <= now + plan.learnAheadMs) dueNow = true;
    else nextLearning = Math.min(nextLearning, card.due);
  }
  const nextShown = Math.min(
    nextReview === Infinity ? Infinity : studyDayBounds(nextReview, timeZone).start,
    nextLearning - plan.learnAheadMs,
  );
  const nextDueAt = nextShown === Infinity ? null : nextShown;
  // A learned card is due, but Study shows nothing: today's limits stop it.
  const limitReached = dueNow && totalDue === 0;

  return { reviewed: todayRows[0]?.n ?? 0, msPerCard, nextDueAt, limitReached };
}
