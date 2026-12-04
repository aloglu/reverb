import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, asc, count, sql } from 'drizzle-orm';
import { createStackSchema, MATURE_INTERVAL_DAYS, stackStudyOptionsSchema } from '@reverb/shared';
import { pickUniqueSlug, slugifyStackName, type ReverbDb } from '../db/client.js';
import { cards, stacks, studyPresets } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { cleanupOrphanedMedia } from './media.js';
import { loadStudyPlanInput, studyCounts, studyDayKey } from '../services/studyPlan.js';

const updateStackSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    tabColor: z.string().trim().min(1).max(32).optional(),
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
        mature: sql<number>`sum(case when ${cards.state} = 2 and ${cards.scheduledDays} >= ${MATURE_INTERVAL_DAYS} then 1 else 0 end)`,
        reviewed: sql<number>`sum(case when ${cards.reps} > 0 then 1 else 0 end)`,
      })
      .from(cards)
      .where(eq(cards.userId, session.user.id))
      .groupBy(cards.stackId);

    const enriched = userStacks.map((st) => {
      const row = perStack.find((r) => r.stackId === st.id);
      const totalCards = row?.total ?? 0;
      const matureCount = Number(row?.mature ?? 0);
      const reviewedCount = Number(row?.reviewed ?? 0);
      const dueCount = counts.byStack.get(st.id) ?? 0;
      const maturityRatio = totalCards > 0 ? (matureCount + reviewedCount * 0.4) / totalCards : 0;
      const ticks = Math.min(7, Math.max(0, Math.round(maturityRatio * 7)));

      return {
        id: st.id,
        slug: st.slug || slugifyStackName(st.name),
        name: st.name,
        tabColor: st.tabColor,
        totalCards,
        dueCount,
        ticks,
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
    return c.json({ stacks: enriched, totalDue });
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
