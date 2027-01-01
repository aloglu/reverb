import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, asc, count, desc, gte, max, sql } from 'drizzle-orm';
import { createStackSchema, MATURE_INTERVAL_DAYS, stackStudyOptionsSchema } from '@reverb/shared';
import { pickUniqueSlug, slugifyStackName, type ReverbDb } from '../db/client.js';
import { cards, reviewLogs, stacks, studyPresets } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { record, recordTrashed, recordValues } from '../services/history.js';
import { ensureDefaultPreset, loadStudyOptions } from '../services/presets.js';
import { makeStack, trashCards } from '../services/library.js';
import { libraryRevision } from '../mcp/store.js';
import type { TransactionRunner } from '../db/client.js';
import { answerStackId, loadStudyPlanInput, studyCounts, studyDayBounds, studyDayKey } from '../services/studyPlan.js';

const updateStackSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    tabColor: z.string().trim().min(1).max(32).optional(),
  })
  .merge(stackStudyOptionsSchema);

export function createStackRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    // Read the marker first so a concurrent write can only cause an extra refresh.
    const revision = await libraryRevision(db, session.user.id);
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

    // "Today only" limits end with the day, so tomorrow's limits say what comes back then.
    const tomorrow = userStacks.some((st) => st.limitsTodayDay === todayKey)
      ? await loadStudyOptions(db, session.user.id, studyDayKey(plan.dayEnd, session.user.preferences.timeZone))
      : plan.options;
    const nextByStack = nextReviews(plan, counts.byStack, tomorrow.limitsFor, session.user.preferences.timeZone);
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
        totalCards,
        dueCount,
        matureCount,
        // After the history is cleared, the cards still know when they were last answered.
        lastReviewAt: lastByStack.find((r) => r.stackId === st.id)?.at ?? row?.lastReview ?? null,
        nextDueAt: nextByStack.get(st.id) ?? null,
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
    return c.json({
      stacks: enriched,
      libraryRevision: revision,
      totalDue,
      today: await todaySummary(db, session.user.id, plan, totalDue, now, session.user.preferences.timeZone),
    });
  });

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = createStackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Please enter a valid stack name.' }, 400);
    }

    const { id, slug } = await transaction(async () => {
      const made = await makeStack(db, session.user.id, parsed.data);
      await record(db, session.user.id, { icon: 'stack', summary: 'Created the stack ' + made.name });
      return made;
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

    await transaction(async () => {
      await db.update(stacks).set({
        name: nextName,
        slug: nextSlug,
        tabColor: parsed.data.tabColor ?? existing[0].tabColor,
        ...studyOptions,
        updatedAt: Date.now(),
      })
      .where(eq(stacks.id, stackId));
      const old = existing[0];
      const today = old.limitsTodayDay === studyDayKey(Date.now(), session.user.preferences.timeZone);
      const limit = (n: number | null) => (n === null ? 'Not set' : String(n));
      const values = [
        { label: 'Name', before: old.name, after: nextName },
        { label: 'Color', before: old.tabColor, after: parsed.data.tabColor ?? old.tabColor },
        { label: 'New per Day', before: limit(old.newLimit), after: limit(newLimit === undefined ? old.newLimit : newLimit) },
        { label: 'Daily Reviews', before: limit(old.reviewLimit), after: limit(reviewLimit === undefined ? old.reviewLimit : reviewLimit) },
      ];
      if (studyOptions.newLimitToday !== undefined)
        values.push({ label: 'New Today', before: limit(today ? old.newLimitToday : null), after: limit(studyOptions.newLimitToday) });
      if (studyOptions.reviewLimitToday !== undefined)
        values.push({ label: 'Reviews Today', before: limit(today ? old.reviewLimitToday : null), after: limit(studyOptions.reviewLimitToday) });
      if (presetId !== undefined) {
        const def = await ensureDefaultPreset(db, session.user.id);
        const presets = await db.select().from(studyPresets).where(eq(studyPresets.userId, session.user.id));
        const nameOf = (id: string | null) => (presets.find((p) => p.id === id) ?? def).name;
        values.push({ label: 'Preset', before: nameOf(old.presetId), after: nameOf(presetId) });
      }
      const changed = values.filter((v) => v.before !== v.after);
      if (changed.length) await recordValues(db, session.user.id, 'stack', stackId, nextName, changed);
    });

    return c.json({ ok: true, slug: nextSlug });
  });

  app.delete('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const stackId = c.req.param('id');
    const trashId = await transaction(async () => {
      const id = await trashCards(db, session.user.id, { stackId });
      await recordTrashed(db, session.user.id, id);
      return id;
    });
    return c.json({ ok: true, trashId });
  });

  return app;
}

/**
 * When each stack with nothing left to study today has cards again, by the planner's rules
 * (see todaySummary). Cards that today's limits hold back come with the next study day.
 */
function nextReviews(
  plan: Awaited<ReturnType<typeof loadStudyPlanInput>>,
  dueByStack: Map<string, number>,
  limitsTomorrow: (stackId: string) => { newPerDay: number; reviewsPerDay: number },
  timeZone: string,
) {
  const first = new Map<string, { review: number; learning: number; held: boolean }>();
  for (const card of plan.candidates) {
    if (dueByStack.get(card.stackId)) continue;
    let own = first.get(card.stackId);
    if (!own) first.set(card.stackId, (own = { review: Infinity, learning: Infinity, held: false }));
    if (card.state === 0) own.held ||= limitsTomorrow(card.stackId).newPerDay > 0;
    else if (card.state === 2) {
      if (card.due >= plan.dayEnd) own.review = Math.min(own.review, card.due);
      else own.held ||= limitsTomorrow(card.stackId).reviewsPerDay > 0;
    } else own.learning = Math.min(own.learning, card.due);
  }
  const next = new Map<string, number>();
  for (const [stackId, own] of first) {
    const at = Math.min(
      own.held ? plan.dayEnd : Infinity,
      own.review === Infinity ? Infinity : studyDayBounds(own.review, timeZone).start,
      own.learning - plan.learnAheadMs,
    );
    if (at !== Infinity) next.set(stackId, at);
  }
  return next;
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
