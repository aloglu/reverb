import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, asc, desc, inArray, sql } from 'drizzle-orm';
import { isLeechWarning, ratingSchema, recallModeSchema, studyModeSchema } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { cards, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { previewIntervals, scheduleReview, type SchedulerOptions } from '../services/fsrs.js';
import { loadStudyPlanInput, planFor } from '../services/studyPlan.js';
import type { AuthUser } from '../auth/session.js';

function schedulerOptions(user: AuthUser): SchedulerOptions {
  return {
    desiredRetention: user.preferences.desiredRetention,
    maximumIntervalDays: user.preferences.maximumIntervalDays,
  };
}

const reviewInputSchema = z.object({
  cardId: z.string().min(1),
  rating: ratingSchema,
  mode: studyModeSchema.default('fsrs'),
  recallMode: recallModeSchema.default('flip'),
  elapsedMs: z.number().int().min(0).max(3600000).default(0),
  clientReviewedAt: z.number().int().optional(),
  clientReviewId: z.string().min(1).max(128).optional(),
});

const undoInputSchema = z
  .object({
    reviewLogId: z.string().min(1).max(128).optional(),
    clientReviewId: z.string().min(1).max(128).optional(),
  })
  .refine((v) => Boolean(v.reviewLogId || v.clientReviewId), {
    message: 'Either reviewLogId or clientReviewId is required.',
  });

const previousCardStateSchema = z.object({
  due: z.number(),
  stability: z.number(),
  difficulty: z.number(),
  elapsedDays: z.number(),
  scheduledDays: z.number(),
  learningSteps: z.number(),
  reps: z.number(),
  lapses: z.number(),
  state: z.number(),
  lastReview: z.number().nullable(),
});

export function createStudyRoutes(db: ReverbDb, config: ServerConfig, sqlite?: DatabaseSync) {
  const app = new Hono();

  app.get('/queue', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const stackId = c.req.query('stackId');
    const mode = c.req.query('mode') === 'free' ? 'free' : 'fsrs';
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 30;
    const now = Date.now();

    let rows: { card: typeof cards.$inferSelect; stackName: string }[];
    if (mode === 'fsrs') {
      // Today's cards under the daily limits. Studying one stack uses that
      // stack's limits; studying all stacks also caps the total.
      const plan = await loadStudyPlanInput(db, session.user.id, session.user.preferences, now, stackId || undefined);
      const ids = planFor(plan, !stackId).slice(0, limit);
      const found =
        ids.length === 0
          ? []
          : await db
              .select({ card: cards, stackName: stacks.name })
              .from(cards)
              .innerJoin(stacks, eq(cards.stackId, stacks.id))
              .where(and(eq(cards.userId, session.user.id), inArray(cards.id, ids)));
      const order = new Map(ids.map((id, i) => [id, i]));
      rows = found.sort((a, b) => order.get(a.card.id)! - order.get(b.card.id)!);
    } else {
      const conditions = [eq(cards.userId, session.user.id), eq(cards.suspended, false)];
      if (stackId) conditions.push(eq(cards.stackId, stackId));
      rows = await db
        .select({ card: cards, stackName: stacks.name })
        .from(cards)
        .innerJoin(stacks, eq(cards.stackId, stacks.id))
        .where(and(...conditions))
        .orderBy(asc(cards.due), asc(cards.createdAt))
        .limit(limit);
    }

    const queue = rows.map(({ card, stackName }) => ({
      id: card.id,
      stackId: card.stackId,
      stackName,
      cardType: card.cardType,
      front: card.front,
      back: card.back,
      hint: card.hint,
      frontImageId: card.frontImageId ?? null,
      backImageId: card.backImageId ?? null,
      intervals: previewIntervals(card, now, schedulerOptions(session.user)),
    }));

    return c.json({ mode, queue });
  });

  app.post('/review', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = reviewInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid review payload.' }, 400);

    const { cardId, rating, mode, recallMode, elapsedMs, clientReviewedAt, clientReviewId } = parsed.data;

    if (sqlite) sqlite.exec('BEGIN IMMEDIATE');
    try {
      if (clientReviewId) {
        const existingLog = await db
          .select({ id: reviewLogs.id, cardId: reviewLogs.cardId })
          .from(reviewLogs)
          .where(and(eq(reviewLogs.userId, session.user.id), eq(reviewLogs.clientReviewId, clientReviewId)))
          .limit(1);
        if (existingLog.length > 0) {
          const existingCard = await db
            .select({ due: cards.due })
            .from(cards)
            .where(and(eq(cards.id, existingLog[0].cardId), eq(cards.userId, session.user.id)))
            .limit(1);
          if (sqlite) sqlite.exec('COMMIT');
          return c.json({ ok: true, nextDue: existingCard[0]?.due ?? null, reviewLogId: existingLog[0].id });
        }
      }

      const found = await db
        .select()
        .from(cards)
        .where(and(eq(cards.id, cardId), eq(cards.userId, session.user.id)))
        .limit(1);
      if (found.length === 0) {
        if (sqlite) sqlite.exec('ROLLBACK');
        return c.json({ error: 'Card not found.' }, 404);
      }

      const card = found[0];
      const serverNow = Date.now();
      const minAllowedTs = Math.max(serverNow - 30 * 24 * 60 * 60 * 1000, card.lastReview ?? card.createdAt);
      const now =
        clientReviewedAt && clientReviewedAt <= serverNow && clientReviewedAt >= minAllowedTs
          ? clientReviewedAt
          : serverNow;

      if (mode === 'fsrs') {
        const previousState = {
          due: card.due,
          stability: card.stability,
          difficulty: card.difficulty,
          elapsedDays: card.elapsedDays,
          scheduledDays: card.scheduledDays,
          learningSteps: card.learningSteps,
          reps: card.reps,
          lapses: card.lapses,
          state: card.state,
          lastReview: card.lastReview ?? null,
        };
        const { next, stateBefore, stateAfter } = scheduleReview(card, rating, now, schedulerOptions(session.user));
        await db
          .update(cards)
          .set({
            ...next,
            updatedAt: now,
          })
          .where(eq(cards.id, card.id));

        const reviewLogId = `rev_${crypto.randomUUID()}`;
        await db.insert(reviewLogs).values({
          id: reviewLogId,
          cardId: card.id,
          userId: session.user.id,
          clientReviewId: clientReviewId ?? null,
          rating,
          mode: 'fsrs',
          recallMode,
          elapsedMs,
          stateBefore,
          stateAfter,
          previousStateJson: JSON.stringify(previousState),
          reviewedAt: now,
        });

        if (sqlite) sqlite.exec('COMMIT');
        // Tell the client when this answer made the card a leech (Anki shows the same notice).
        const leech = next.lapses > card.lapses && isLeechWarning(next.lapses);
        return c.json({ ok: true, nextDue: next.due, reviewLogId, leech, lapses: next.lapses });
      }

      // Free Practice mode: log activity without modifying FSRS state
      const reviewLogId = `rev_${crypto.randomUUID()}`;
      await db.insert(reviewLogs).values({
        id: reviewLogId,
        cardId: card.id,
        userId: session.user.id,
        clientReviewId: clientReviewId ?? null,
        rating,
        mode: 'free',
        recallMode,
        elapsedMs,
        stateBefore: card.state,
        stateAfter: card.state,
        previousStateJson: null,
        reviewedAt: now,
      });

      if (sqlite) sqlite.exec('COMMIT');
      return c.json({ ok: true, nextDue: card.due, reviewLogId });
    } catch (err) {
      if (sqlite) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
      }
      throw err;
    }
  });

  app.post('/undo', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = undoInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid undo payload.' }, 400);

    const { reviewLogId, clientReviewId } = parsed.data;

    if (sqlite) sqlite.exec('BEGIN IMMEDIATE');
    try {
      const targetCondition = reviewLogId
        ? and(eq(reviewLogs.id, reviewLogId), eq(reviewLogs.userId, session.user.id))
        : and(eq(reviewLogs.clientReviewId, clientReviewId!), eq(reviewLogs.userId, session.user.id));

      const foundLogs = await db.select().from(reviewLogs).where(targetCondition).limit(1);
      if (foundLogs.length === 0) {
        if (sqlite) sqlite.exec('ROLLBACK');
        return c.json({ error: 'Review not found.' }, 404);
      }

      const log = foundLogs[0];

      // Only allow undoing the most recent review for this card so FSRS state stays consistent
      const latestForCard = await db
        .select({ id: reviewLogs.id })
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, session.user.id), eq(reviewLogs.cardId, log.cardId)))
        .orderBy(desc(reviewLogs.reviewedAt), sql`rowid DESC`)
        .limit(1);

      if (latestForCard.length > 0 && latestForCard[0].id !== log.id) {
        if (sqlite) sqlite.exec('ROLLBACK');
        return c.json({ error: 'Only the most recent review for this card can be undone.' }, 409);
      }

      const cardRows = await db
        .select()
        .from(cards)
        .where(and(eq(cards.id, log.cardId), eq(cards.userId, session.user.id)))
        .limit(1);

      if (cardRows.length === 0) {
        if (sqlite) sqlite.exec('ROLLBACK');
        return c.json({ error: 'Card not found.' }, 404);
      }

      let restoredCard = cardRows[0];
      if (log.mode === 'fsrs') {
        if (!log.previousStateJson) {
          if (sqlite) sqlite.exec('ROLLBACK');
          return c.json({ error: 'This review cannot be undone.' }, 409);
        }
        const prevParsed = previousCardStateSchema.safeParse(JSON.parse(log.previousStateJson));
        if (!prevParsed.success) {
          if (sqlite) sqlite.exec('ROLLBACK');
          return c.json({ error: 'Saved review state is invalid.' }, 409);
        }
        const now = Date.now();
        await db
          .update(cards)
          .set({
            ...prevParsed.data,
            updatedAt: now,
          })
          .where(eq(cards.id, restoredCard.id));
        restoredCard = { ...restoredCard, ...prevParsed.data, updatedAt: now };
      }

      await db.delete(reviewLogs).where(eq(reviewLogs.id, log.id));

      if (sqlite) sqlite.exec('COMMIT');
      return c.json({
        ok: true,
        cardId: restoredCard.id,
        intervals: previewIntervals(restoredCard, Date.now(), schedulerOptions(session.user)),
      });
    } catch (err) {
      if (sqlite) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
      }
      throw err;
    }
  });

  return app;
}
