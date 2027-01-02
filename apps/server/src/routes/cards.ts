import { recordCards, recordTrashed, record } from '../services/history.js';
import {trashCards,check,makeStack,makeCards,once} from '../services/library.js';
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray, desc } from 'drizzle-orm';
import { cardTypeOf, LEECH_THRESHOLD, searchKey } from '@reverb/shared';
import { cardTypeSchema, createCardSchema } from '@reverb/shared/schemas';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { cards, media, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { createInitialFsrsFields, formatDueShort, previewIntervals } from '../services/fsrs.js';
import { schedulerForStack } from '../services/presets.js';
import { cleanupOrphanedMedia } from './media.js';
import { MAX_WAITING_DRAFTS } from '../services/draftBoard.js';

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
  // Keep the bulk limit for older clients.
  cards: z.array(createCardSchema.omit({ stackId: true })).min(1).max(MAX_WAITING_DRAFTS),
  /** Reject legacy draft saves that lack revision checks. */
  draftIds: z.array(z.string().min(1).max(120)).max(MAX_WAITING_DRAFTS).default([]),
});

export function createCardRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const app = new Hono();

  app.get('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const stackId = c.req.query('stackId');
    const q = searchKey((c.req.query('q') || '').trim());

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
        return searchKey(r.front).includes(q) || searchKey(r.back).includes(q);
      });

    return c.json({ cards: filtered });
  });

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = createCardSchema.extend({newStackName:z.string().trim().min(1).max(80).optional()}).strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || (!parsed.data.front && !parsed.data.frontImageId)) {
      return c.json({ error: 'Please fill in the card front and choose a stack.' }, 400);
    }

    const {newStackName,...card} = parsed.data;
    const result = await transaction(async()=>{
      const isNew=card.stackId==='__new__' && !!newStackName;
      const stackId=isNew ? (await makeStack(db,session.user.id,{name:newStackName})).id : card.stackId;
      if (isNew) await record(db,session.user.id,{icon:'stack',summary:'Created the stack '+newStackName});
      const [id] = await makeCards(db,session.user.id,stackId,[card]);
      await recordCards(db,session.user.id,[],[id]);
      return {id,stackId,cardType:cardTypeOf(card.front)};
    });
    return c.json(result,201);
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

    if (parsed.data.draftIds.length) return c.json({ error: 'Refresh reverb and review the current batch before adding drafts.' }, 409);
    await transaction(async () => {
      await db.insert(cards).values(rows);
      await recordCards(db, session.user.id, [], rows.map((r) => r.id));
    });
    return c.json({ ids: rows.map((r) => r.id), count: rows.length }, 201);
  });

  app.patch('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = updateCardSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid card update.' }, 400);

    const cardId = c.req.param('id');
    // In one transaction: a change to another field that comes in at the same time is kept.
    const saved = await transaction(async () => {
      const [cur] = await db
        .select()
        .from(cards)
        .where(and(eq(cards.id, cardId), eq(cards.userId, session.user.id)))
        .limit(1);
      if (!cur) return { error: 'Card not found.', status: 404 as const };

      if (parsed.data.stackId && parsed.data.stackId !== cur.stackId) {
        const targetStack = await db
          .select()
          .from(stacks)
          .where(and(eq(stacks.id, parsed.data.stackId), eq(stacks.userId, session.user.id)))
          .limit(1);
        if (targetStack.length === 0) return { error: 'Target stack not found.', status: 404 as const };
      }

      if (
        (parsed.data.frontImageId !== undefined && !(await verifyOwnedMedia(db, session.user.id, parsed.data.frontImageId))) ||
        (parsed.data.backImageId !== undefined && !(await verifyOwnedMedia(db, session.user.id, parsed.data.backImageId)))
      ) {
        return { error: 'Attached image not found.', status: 400 as const };
      }

      const front = parsed.data.front ?? cur.front;
      const frontImageId = parsed.data.frontImageId !== undefined ? parsed.data.frontImageId : cur.frontImageId;
      const backImageId = parsed.data.backImageId !== undefined ? parsed.data.backImageId : cur.backImageId;
      if (!front && !frontImageId) return { error: 'A card needs front text or a front image.', status: 400 as const };

      await db.update(cards).set({
        stackId: parsed.data.stackId ?? cur.stackId,
        // The front decides the type (cardTypeOf), as when a card is made.
        cardType: cardTypeOf(front),
        front,
        back: parsed.data.back ?? cur.back,
        hint: parsed.data.hint ?? cur.hint,
        frontImageId,
        backImageId,
        suspended: parsed.data.suspended ?? cur.suspended,
        updatedAt: Date.now(),
      })
      .where(eq(cards.id, cardId));
      // History keeps a replaced image for its Undo.
      await recordCards(db, session.user.id, [cur], [cardId]);

      const replacedMedia: string[] = [];
      if (cur.frontImageId && cur.frontImageId !== frontImageId) replacedMedia.push(cur.frontImageId);
      if (cur.backImageId && cur.backImageId !== backImageId) replacedMedia.push(cur.backImageId);
      return { replacedMedia };
    });
    if ('error' in saved) return c.json({ error: saved.error }, saved.status);
    if (saved.replacedMedia.length > 0) {
      await cleanupOrphanedMedia(db, config, session.user.id, saved.replacedMedia);
    }

    return c.json({ ok: true });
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

    const userId = session.user.id;
    if (action === 'delete') {
      const trashId = await transaction(async () => {
        const id = await trashCards(db, userId, { ids: ownedIds });
        await recordTrashed(db, userId, id);
        return id;
      });
      c.header('X-Trash-Id', trashId);
      return c.json({ updated: ownedIds.length });
    }
    if (action === 'move') {
      if (!stackId) return c.json({ error: 'Target stackId is required.' }, 400);
      const target = await db
        .select()
        .from(stacks)
        .where(and(eq(stacks.id, stackId), eq(stacks.userId, userId)))
        .limit(1);
      if (target.length === 0) return c.json({ error: 'Target stack not found.' }, 404);
    }
    const change = action === 'move' ? { stackId } : { suspended: action === 'suspend' };
    await transaction(async () => {
      const before = await db.select().from(cards).where(and(eq(cards.userId, userId), inArray(cards.id, ownedIds)));
      // Cards that are like this already are not part of the change.
      const changed = before.filter((r) => (action === 'move' ? r.stackId !== stackId : r.suspended !== change.suspended));
      await db.update(cards).set({ ...change, updatedAt: Date.now() }).where(inArray(cards.id, ownedIds));
      if (changed.length) await recordCards(db, userId, changed, changed.map((r) => r.id));
    });

    return c.json({ updated: ownedIds.length });
  });

  app.delete('/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const cardId = c.req.param('id');
    const trashId = await transaction(async () => {
      const id = await trashCards(db, session.user.id, { ids: [cardId] });
      await recordTrashed(db, session.user.id, id);
      return id;
    });
    return c.json({ ok: true, trashId });
  });

  return app;
}
