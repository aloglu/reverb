import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, lte, asc } from 'drizzle-orm';
import { ratingSchema, recallModeSchema, studyModeSchema } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { cards, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { previewIntervals, scheduleReview } from '../services/fsrs.js';

const reviewInputSchema = z.object({
  cardId: z.string().min(1),
  rating: ratingSchema,
  mode: studyModeSchema.default('fsrs'),
  recallMode: recallModeSchema.default('flip'),
  elapsedMs: z.number().int().min(0).max(3600000).default(0),
  clientReviewedAt: z.number().int().optional(),
  clientReviewId: z.string().min(1).max(128).optional(),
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

    const conditions = [eq(cards.userId, session.user.id), eq(cards.suspended, false)];
    if (stackId) conditions.push(eq(cards.stackId, stackId));
    if (mode === 'fsrs') conditions.push(lte(cards.due, now));

    const rows = await db
      .select({
        card: cards,
        stackName: stacks.name,
      })
      .from(cards)
      .innerJoin(stacks, eq(cards.stackId, stacks.id))
      .where(and(...conditions))
      .orderBy(asc(cards.due), asc(cards.createdAt))
      .limit(limit);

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
      intervals: previewIntervals(card, now),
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
          .select({ cardId: reviewLogs.cardId })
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
          return c.json({ ok: true, nextDue: existingCard[0]?.due ?? null });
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
        const { next, stateBefore, stateAfter } = scheduleReview(card, rating, now);
        await db
          .update(cards)
          .set({
            ...next,
            updatedAt: now,
          })
          .where(eq(cards.id, card.id));

        await db.insert(reviewLogs).values({
          id: `rev_${crypto.randomUUID()}`,
          cardId: card.id,
          userId: session.user.id,
          clientReviewId: clientReviewId ?? null,
          rating,
          mode: 'fsrs',
          recallMode,
          elapsedMs,
          stateBefore,
          stateAfter,
          reviewedAt: now,
        });

        if (sqlite) sqlite.exec('COMMIT');
        return c.json({ ok: true, nextDue: next.due });
      }

      // Free Practice mode: log activity without modifying FSRS state
      await db.insert(reviewLogs).values({
        id: `rev_${crypto.randomUUID()}`,
        cardId: card.id,
        userId: session.user.id,
        clientReviewId: clientReviewId ?? null,
        rating,
        mode: 'free',
        recallMode,
        elapsedMs,
        stateBefore: card.state,
        stateAfter: card.state,
        reviewedAt: now,
      });

      if (sqlite) sqlite.exec('COMMIT');
      return c.json({ ok: true, nextDue: card.due });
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
