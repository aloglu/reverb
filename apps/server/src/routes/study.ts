import {LibraryError} from '../services/library.js';
import type {AuthUser} from '../auth/session.js';
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import { isLeechWarning } from '@reverb/shared';
import { ratingSchema, recallModeSchema, studyModeSchema } from '@reverb/shared/schemas';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { cards, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { previewIntervals, scheduleReview } from '../services/fsrs.js';
import { loadStudyPlanInput, planFor, studyDayBounds, studyDayKey } from '../services/studyPlan.js';
import { loadStudyOptions, schedulerForStack } from '../services/presets.js';

// FSRS card states (ts-fsrs State enum).
const STATE_NEW = 0;
const STATE_LEARNING = 1;
const STATE_RELEARNING = 3;

const reviewInputSchema = z.object({
  userId: z.string().min(1).optional(),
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

export function createStudyRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const app = new Hono();

  app.get('/queue', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const stackId = c.req.query('stackId');
    const mode = c.req.query('mode') === 'free' ? 'free' : 'fsrs';
    const now = Date.now();

    let rows: { card: typeof cards.$inferSelect; stackName: string }[];
    if (mode === 'fsrs') {
      const rawLimit = Number.parseInt(c.req.query('limit') ?? '', 10);
      const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 30;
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
      // Free Practice: all the cards, shuffled. It has no daily limits.
      const conditions = [eq(cards.userId, session.user.id), eq(cards.suspended, false)];
      if (stackId) conditions.push(eq(cards.stackId, stackId));
      rows = await db
        .select({ card: cards, stackName: stacks.name })
        .from(cards)
        .innerJoin(stacks, eq(cards.stackId, stacks.id))
        .where(and(...conditions))
        .orderBy(sql`random()`);
    }

    // FSRS options come from each card's stack preset, for the interval previews.
    const options = await loadStudyOptions(db, session.user.id, studyDayKey(now, session.user.preferences.timeZone));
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
      intervals: previewIntervals(card, now, options.schedulerFor(card.stackId)),
    }));

    return c.json({ mode, queue });
  });

  app.post('/review', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = reviewInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid review payload.' }, 400);

    // A different tab can switch the session while this tab is sending offline answers.
    if (parsed.data.userId && parsed.data.userId !== session.user.id) return c.json({ error: 'Account changed.' }, 401);
    return c.json(await recordReview(db,transaction,session.user,parsed.data));
  });

  app.post('/undo', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = undoInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid undo payload.' }, 400);

    return c.json(await undoReview(db,transaction,session.user,parsed.data));
  });

  return app;
}

export async function recordReview(db:ReverbDb,transaction:TransactionRunner,user:Pick<AuthUser,'id'|'preferences'>,input:z.infer<typeof reviewInputSchema>) {
    const { cardId, rating, mode, recallMode, elapsedMs, clientReviewedAt, clientReviewId } = input;

    return transaction(async () => {
      if (clientReviewId) {
        const existingLog = await db
          .select({ id: reviewLogs.id, cardId: reviewLogs.cardId })
          .from(reviewLogs)
          .where(and(eq(reviewLogs.userId, user.id), eq(reviewLogs.clientReviewId, clientReviewId)))
          .limit(1);
        if (existingLog.length > 0) {
          // The card may be deleted since: its answer stays in the history, without a card.
          const existingCard = existingLog[0].cardId
            ? await db
                .select({ due: cards.due })
                .from(cards)
                .where(and(eq(cards.id, existingLog[0].cardId), eq(cards.userId, user.id)))
                .limit(1)
            : [];
          return { ok: true, nextDue: existingCard[0]?.due ?? null, reviewLogId: existingLog[0].id };
        }
      }

      const found = await db
        .select()
        .from(cards)
        .where(and(eq(cards.id, cardId), eq(cards.userId, user.id)))
        .limit(1);
      if (found.length === 0) {
        throw new LibraryError('Card not found.', 404);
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
        const scheduler = await schedulerForStack(db, user.id, card.stackId);
        const { next, stateBefore, stateAfter } = scheduleReview(card, rating, now, scheduler);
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
          stackId: card.stackId,
          userId: user.id,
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

        // Tell the client when this answer made the card a leech.
        const leech = next.lapses > card.lapses && isLeechWarning(next.lapses);

        // A card in a learning step that ends today comes back in this session.
        // The app shows it when it is due (or early, within the learn ahead limit).
        const inLearning = next.state === STATE_LEARNING || next.state === STATE_RELEARNING;
        const requeue =
          inLearning && next.due < studyDayBounds(now, user.preferences.timeZone).end
            ? { due: next.due, intervals: previewIntervals({ ...next, id: card.id }, next.due, scheduler) }
            : null;
        return { ok: true, nextDue: next.due, reviewLogId, leech, lapses: next.lapses, requeue };
      }

      // Free Practice mode: log activity without modifying FSRS state
      const reviewLogId = `rev_${crypto.randomUUID()}`;
      await db.insert(reviewLogs).values({
        id: reviewLogId,
        cardId: card.id,
        stackId: card.stackId,
        userId: user.id,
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

      return { ok: true, nextDue: card.due, reviewLogId };
    });
}

export async function undoReview(db:ReverbDb,transaction:TransactionRunner,user:Pick<AuthUser,'id'|'preferences'>,input:z.infer<typeof undoInputSchema>) {
    const { reviewLogId, clientReviewId } = input;

    return transaction(async () => {
      const targetCondition = reviewLogId
        ? and(eq(reviewLogs.id, reviewLogId), eq(reviewLogs.userId, user.id))
        : and(eq(reviewLogs.clientReviewId, clientReviewId!), eq(reviewLogs.userId, user.id));

      const foundLogs = await db.select().from(reviewLogs).where(targetCondition).limit(1);
      if (foundLogs.length === 0) {
        throw new LibraryError('Review not found.', 404);
      }

      const log = foundLogs[0];
      if (!log.cardId) throw new LibraryError('Card not found.', 404);

      // Only allow undoing the most recent review for this card so FSRS state stays consistent
      const latestForCard = await db
        .select({ id: reviewLogs.id })
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, user.id), eq(reviewLogs.cardId, log.cardId)))
        .orderBy(desc(reviewLogs.reviewedAt), sql`rowid DESC`)
        .limit(1);

      if (latestForCard.length > 0 && latestForCard[0].id !== log.id) {
        throw new LibraryError('Only the most recent review for this card can be undone.', 409);
      }

      const cardRows = await db
        .select()
        .from(cards)
        .where(and(eq(cards.id, log.cardId), eq(cards.userId, user.id)))
        .limit(1);

      if (cardRows.length === 0) {
        throw new LibraryError('Card not found.', 404);
      }

      let restoredCard = cardRows[0];
      if (log.mode === 'fsrs') {
        if (!log.previousStateJson) {
          throw new LibraryError('This review cannot be undone.', 409);
        }
        // A rewritten card starts from the beginning. The old answer was to other words.
        if (restoredCard.state === STATE_NEW && log.stateAfter !== STATE_NEW) {
          throw new LibraryError('This card was rewritten since, so the answer cannot be undone.', 409);
        }
        const prevParsed = previousCardStateSchema.safeParse(JSON.parse(log.previousStateJson));
        if (!prevParsed.success) {
          throw new LibraryError('Saved review state is invalid.', 409);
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

      return {
        ok: true,
        cardId: restoredCard.id,
        intervals: previewIntervals(restoredCard, Date.now(), await schedulerForStack(db, user.id, restoredCard.stackId)),
      };
    });
}
