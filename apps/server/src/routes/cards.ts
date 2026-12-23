import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray, desc } from 'drizzle-orm';
import { cardTypeOf, createCardSchema, cardTypeSchema, LEECH_THRESHOLD } from '@reverb/shared';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { cards, media, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { createInitialFsrsFields, formatDueShort, previewIntervals } from '../services/fsrs.js';
import { schedulerForStack } from '../services/presets.js';
import { cleanupOrphanedMedia, collectCardMediaIds } from './media.js';
import { MAX_REWRITE_CARDS, MAX_WAITING_DRAFTS, type DraftBoards } from '../services/draftBoard.js';

const updateCardSchema = z.object({
  stackId: z.string().min(1).optional(),
  cardType: cardTypeSchema.optional(),
  front: z.string().trim().max(4000).optional(),
  back: z.string().trim().max(4000).optional(),
  hint: z.string().trim().max(500).optional(),
  frontImageId: z.string().min(1).max(120).nullable().optional(),
  backImageId: z.string().min(1).max(120).nullable().optional(),
  suspended: z.boolean().optional(),
});

async function verifyOwnedMedia(db: ReverbDb, userId: string, mediaId: string | null | undefined): Promise<boolean> {
  if (!mediaId) return true;
  const rows = await db
    .select({ id: media.id })
    .from(media)
    .where(and(eq(media.id, mediaId), eq(media.userId, userId)))
    .limit(1);
  return rows.length > 0;
}

const MAX_BATCH_CARDS = 20_000;

const batchSchema = z.object({
  // Select All sends every card of a stack. SQLite takes 32,766 values in one statement.
  cardIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_BATCH_CARDS),
  action: z.enum(['move', 'suspend', 'unsuspend', 'delete']),
  stackId: z.string().min(1).optional(),
});

const bulkCreateCardsSchema = z.object({
  stackId: z.string().min(1),
  // All waiting AI drafts are added together.
  cards: z.array(createCardSchema.omit({ stackId: true })).min(1).max(MAX_WAITING_DRAFTS),
  /** The AI drafts that these cards were: they leave the board together with the save. */
  draftIds: z.array(z.string().min(1).max(120)).max(MAX_WAITING_DRAFTS).default([]),
});

const rewriteCardSchema = z.object({
  cards: z.array(createCardSchema.omit({ stackId: true })).min(1).max(MAX_REWRITE_CARDS),
});

export function createCardRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner, boards: DraftBoards) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const stackId = c.req.query('stackId');
    const q = (c.req.query('q') || '').trim().toLowerCase();

    const whereClause = stackId
      ? and(eq(cards.userId, session.user.id), eq(cards.stackId, stackId))
      : eq(cards.userId, session.user.id);

    const cardRows = await db.select().from(cards).where(whereClause).orderBy(desc(cards.createdAt));

    const now = Date.now();
    const filtered = cardRows
      .map((r) => ({
        id: r.id,
        stackId: r.stackId,
        cardType: r.cardType,
        front: r.front,
        back: r.back,
        hint: r.hint,
        frontImageId: r.frontImageId ?? null,
        backImageId: r.backImageId ?? null,
        suspended: r.suspended,
        due: r.due,
        dueLabel: formatDueShort(r.due, now, r.suspended),
        isDue: !r.suspended && r.due <= now,
        isLeech: r.lapses >= LEECH_THRESHOLD,
        createdAt: r.createdAt,
      }))
      .filter((r) => {
        if (!q) return true;
        return r.front.toLowerCase().includes(q) || r.back.toLowerCase().includes(q);
      });

    return c.json({ cards: filtered });
  });

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = createCardSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || (!parsed.data.front && !parsed.data.frontImageId)) {
      return c.json({ error: 'Please fill in the card front and choose a stack.' }, 400);
    }

    const targetStack = await db
      .select()
      .from(stacks)
      .where(and(eq(stacks.id, parsed.data.stackId), eq(stacks.userId, session.user.id)))
      .limit(1);
    if (targetStack.length === 0) return c.json({ error: 'Stack not found.' }, 404);

    if (
      !(await verifyOwnedMedia(db, session.user.id, parsed.data.frontImageId)) ||
      !(await verifyOwnedMedia(db, session.user.id, parsed.data.backImageId))
    ) {
      return c.json({ error: 'Attached image not found.' }, 400);
    }

    const now = Date.now();
    const id = `crd_${crypto.randomUUID()}`;
    const detectedType = cardTypeOf(parsed.data.front);
    const fsrsFields = createInitialFsrsFields(now);

    await db.insert(cards).values({
      id,
      stackId: parsed.data.stackId,
      userId: session.user.id,
      cardType: detectedType,
      front: parsed.data.front,
      back: parsed.data.back,
      hint: parsed.data.hint,
      frontImageId: parsed.data.frontImageId ?? null,
      backImageId: parsed.data.backImageId ?? null,
      suspended: false,
      ...fsrsFields,
      createdAt: now,
      updatedAt: now,
    });

    return c.json({ id, cardType: detectedType }, 201);
  });

  app.post('/bulk', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = bulkCreateCardsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.cards.some((item) => !item.front && !item.frontImageId)) {
      return c.json({ error: 'Please fill in each card front and choose a stack.' }, 400);
    }

    const targetStack = await db
      .select({ id: stacks.id })
      .from(stacks)
      .where(and(eq(stacks.id, parsed.data.stackId), eq(stacks.userId, session.user.id)))
      .limit(1);
    if (targetStack.length === 0) return c.json({ error: 'Stack not found.' }, 404);

    const mediaIds = Array.from(
      new Set(
        parsed.data.cards
          .flatMap((item) => [item.frontImageId, item.backImageId])
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (mediaIds.length > 0) {
      const owned = await db
        .select({ id: media.id })
        .from(media)
        .where(and(eq(media.userId, session.user.id), inArray(media.id, mediaIds)));
      if (owned.length !== mediaIds.length) {
        return c.json({ error: 'Attached image not found.' }, 400);
      }
    }

    const now = Date.now();
    const fsrsFields = createInitialFsrsFields(now);
    const rows = parsed.data.cards.map((item, idx) => {
      const createdAt = now - (parsed.data.cards.length - 1 - idx);
      return {
        id: `crd_${crypto.randomUUID()}`,
        stackId: parsed.data.stackId,
        userId: session.user.id,
        cardType: cardTypeOf(item.front),
        front: item.front,
        back: item.back,
        hint: item.hint,
        frontImageId: item.frontImageId ?? null,
        backImageId: item.backImageId ?? null,
        suspended: false,
        ...fsrsFields,
        createdAt,
        updatedAt: createdAt,
      };
    });

    // Together: a draft must never be a card and still wait, and never be lost.
    await transaction(async () => {
      await db.insert(cards).values(rows);
      if (parsed.data.draftIds.length > 0) await boards.saved(session.user.id, parsed.data.draftIds);
    });
    return c.json({ ids: rows.map((r) => r.id), count: rows.length }, 201);
  });

  app.patch('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = updateCardSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid card update.' }, 400);

    const cardId = c.req.param('id');
    const existing = await db
      .select()
      .from(cards)
      .where(and(eq(cards.id, cardId), eq(cards.userId, session.user.id)))
      .limit(1);
    if (existing.length === 0) return c.json({ error: 'Card not found.' }, 404);

    const cur = existing[0];
    if (parsed.data.stackId && parsed.data.stackId !== cur.stackId) {
      const targetStack = await db
        .select()
        .from(stacks)
        .where(and(eq(stacks.id, parsed.data.stackId), eq(stacks.userId, session.user.id)))
        .limit(1);
      if (targetStack.length === 0) return c.json({ error: 'Target stack not found.' }, 404);
    }

    if (
      (parsed.data.frontImageId !== undefined && !(await verifyOwnedMedia(db, session.user.id, parsed.data.frontImageId))) ||
      (parsed.data.backImageId !== undefined && !(await verifyOwnedMedia(db, session.user.id, parsed.data.backImageId)))
    ) {
      return c.json({ error: 'Attached image not found.' }, 400);
    }

    const nextFront = parsed.data.front ?? cur.front;
    // The front decides the type (cardTypeOf), as when a card is made.
    const nextType = cardTypeOf(nextFront);

    const nextFrontImageId = parsed.data.frontImageId !== undefined ? parsed.data.frontImageId : cur.frontImageId;
    const nextBackImageId = parsed.data.backImageId !== undefined ? parsed.data.backImageId : cur.backImageId;
    if (!nextFront && !nextFrontImageId) return c.json({ error: 'A card needs front text or a front image.' }, 400);

    await db
      .update(cards)
      .set({
        stackId: parsed.data.stackId ?? cur.stackId,
        cardType: nextType,
        front: nextFront,
        back: parsed.data.back ?? cur.back,
        hint: parsed.data.hint ?? cur.hint,
        frontImageId: nextFrontImageId,
        backImageId: nextBackImageId,
        suspended: parsed.data.suspended ?? cur.suspended,
        updatedAt: Date.now(),
      })
      .where(eq(cards.id, cardId));

    const replacedMedia: string[] = [];
    if (cur.frontImageId && cur.frontImageId !== nextFrontImageId) replacedMedia.push(cur.frontImageId);
    if (cur.backImageId && cur.backImageId !== nextBackImageId) replacedMedia.push(cur.backImageId);
    if (replacedMedia.length > 0) {
      await cleanupOrphanedMedia(db, config, session.user.id, replacedMedia);
    }

    return c.json({ ok: true });
  });

  /**
   * Put new cards in the place of one that was hard to remember. The first takes over the
   * card itself (its history stays) and the rest are added. All of them start from the
   * beginning: the old schedule was for other words.
   */
  app.post('/:id/rewrite', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const userId = session.user.id;

    const parsed = rewriteCardSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.cards.some((item) => !item.front && !item.frontImageId)) {
      return c.json({ error: 'Please fill in each card front.' }, 400);
    }
    const items = parsed.data.cards;
    for (const id of new Set(items.flatMap((item) => [item.frontImageId, item.backImageId]))) {
      if (!(await verifyOwnedMedia(db, userId, id))) return c.json({ error: 'Attached image not found.' }, 400);
    }

    const now = Date.now();
    const rows = items.map((item) => ({
      cardType: cardTypeOf(item.front),
      front: item.front,
      back: item.back,
      hint: item.hint,
      frontImageId: item.frontImageId ?? null,
      backImageId: item.backImageId ?? null,
      suspended: false,
      ...createInitialFsrsFields(now),
      updatedAt: now,
    }));
    const added = rows.slice(1).map((row, i) => ({ ...row, id: `crd_${crypto.randomUUID()}`, createdAt: now - i }));
    const old = await transaction(async () => {
      const [cur] = await db.select().from(cards).where(and(eq(cards.id, c.req.param('id')), eq(cards.userId, userId))).limit(1);
      if (!cur) return null;
      await db.update(cards).set(rows[0]).where(eq(cards.id, cur.id));
      if (added.length > 0) await db.insert(cards).values(added.map((row) => ({ ...row, stackId: cur.stackId, userId })));
      return cur;
    });
    if (!old) return c.json({ error: 'Card not found.' }, 404);
    await cleanupOrphanedMedia(db, config, userId, [old.frontImageId, old.backImageId]);

    const scheduler = await schedulerForStack(db, userId, old.stackId);
    const { cardType, front, back, hint, frontImageId, backImageId } = rows[0];
    return c.json({
      card: { id: old.id, cardType, front, back, hint, frontImageId, backImageId },
      addedIds: added.map((row) => row.id),
      intervals: previewIntervals({ ...old, ...rows[0] }, now, scheduler),
    });
  });

  app.post('/batch', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = batchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const tooMany = parsed.error.issues.some((i) => i.code === 'too_big' && i.path.length === 1);
      return c.json({ error: tooMany ? `Select at most ${MAX_BATCH_CARDS.toLocaleString('en-US')} cards.` : 'Invalid batch action.' }, 400);
    }

    const { cardIds, action, stackId } = parsed.data;
    const owned = await db
      .select({ id: cards.id })
      .from(cards)
      .where(and(eq(cards.userId, session.user.id), inArray(cards.id, cardIds)));
    const ownedIds = owned.map((o) => o.id);
    if (ownedIds.length === 0) return c.json({ updated: 0 });

    const now = Date.now();
    if (action === 'delete') {
      const candidateMedia = await collectCardMediaIds(db, session.user.id, ownedIds);
      await db.delete(cards).where(inArray(cards.id, ownedIds));
      await cleanupOrphanedMedia(db, config, session.user.id, candidateMedia);
    } else if (action === 'suspend') {
      await db.update(cards).set({ suspended: true, updatedAt: now }).where(inArray(cards.id, ownedIds));
    } else if (action === 'unsuspend') {
      await db.update(cards).set({ suspended: false, updatedAt: now }).where(inArray(cards.id, ownedIds));
    } else if (action === 'move') {
      if (!stackId) return c.json({ error: 'Target stackId is required.' }, 400);
      const target = await db
        .select()
        .from(stacks)
        .where(and(eq(stacks.id, stackId), eq(stacks.userId, session.user.id)))
        .limit(1);
      if (target.length === 0) return c.json({ error: 'Target stack not found.' }, 404);
      await db.update(cards).set({ stackId, updatedAt: now }).where(inArray(cards.id, ownedIds));
    }

    return c.json({ updated: ownedIds.length });
  });

  app.delete('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const cardId = c.req.param('id');
    const candidateMedia = await collectCardMediaIds(db, session.user.id, [cardId]);
    await db.delete(cards).where(and(eq(cards.id, cardId), eq(cards.userId, session.user.id)));
    await cleanupOrphanedMedia(db, config, session.user.id, candidateMedia);
    return c.json({ ok: true });
  });

  return app;
}
