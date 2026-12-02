import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray, desc } from 'drizzle-orm';
import { createCardSchema, cardTypeSchema, hasClozeBlanks } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { cards, cardTags, media, stacks, tags } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { createInitialFsrsFields, formatDueShort } from '../services/fsrs.js';
import { cleanupOrphanedMedia, collectCardMediaIds } from './media.js';

const updateCardSchema = z.object({
  stackId: z.string().min(1).optional(),
  cardType: cardTypeSchema.optional(),
  front: z.string().trim().min(1).max(4000).optional(),
  back: z.string().trim().max(4000).optional(),
  hint: z.string().trim().max(500).optional(),
  frontImageId: z.string().min(1).max(120).nullable().optional(),
  backImageId: z.string().min(1).max(120).nullable().optional(),
  suspended: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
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

const batchSchema = z.object({
  cardIds: z.array(z.string().min(1)).min(1).max(200),
  action: z.enum(['move', 'tag', 'suspend', 'unsuspend', 'delete']),
  stackId: z.string().min(1).optional(),
  tag: z.string().trim().min(1).max(40).optional(),
});

async function syncCardTags(db: ReverbDb, userId: string, cardId: string, tagNames: string[]): Promise<void> {
  await db.delete(cardTags).where(eq(cardTags.cardId, cardId));
  const uniqueNames = [...new Set(tagNames.map((t) => t.trim().toLowerCase()).filter(Boolean))];
  for (const name of uniqueNames) {
    let existing = await db
      .select()
      .from(tags)
      .where(and(eq(tags.userId, userId), eq(tags.name, name)))
      .limit(1);
    let tagId = existing[0]?.id;
    if (!tagId) {
      tagId = `tag_${crypto.randomUUID()}`;
      await db.insert(tags).values({ id: tagId, userId, name });
    }
    await db.insert(cardTags).values({ cardId, tagId });
  }
}

export function createCardRoutes(db: ReverbDb, config: ServerConfig) {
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

    const userTags = await db.select().from(tags).where(eq(tags.userId, session.user.id));
    const tagMap = new Map(userTags.map((t) => [t.id, t.name]));
    const cardIds = cardRows.map((r) => r.id);
    const links = cardIds.length > 0 ? await db.select().from(cardTags).where(inArray(cardTags.cardId, cardIds)) : [];

    const tagsByCard = new Map<string, string[]>();
    for (const link of links) {
      const name = tagMap.get(link.tagId);
      if (!name) continue;
      const list = tagsByCard.get(link.cardId) ?? [];
      list.push(name);
      tagsByCard.set(link.cardId, list);
    }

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
        tags: tagsByCard.get(r.id) ?? [],
        createdAt: r.createdAt,
      }))
      .filter((r) => {
        if (!q) return true;
        return (
          r.front.toLowerCase().includes(q) ||
          r.back.toLowerCase().includes(q) ||
          r.tags.some((t) => t.includes(q))
        );
      });

    return c.json({ cards: filtered });
  });

  app.post('/', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = createCardSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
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
    const detectedType = hasClozeBlanks(parsed.data.front) ? 'cloze' : parsed.data.cardType;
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

    if (parsed.data.tags.length > 0) {
      await syncCardTags(db, session.user.id, id, parsed.data.tags);
    }

    return c.json({ id, cardType: detectedType }, 201);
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
    const nextType =
      parsed.data.cardType ?? (hasClozeBlanks(nextFront) ? 'cloze' : cur.cardType);

    const nextFrontImageId = parsed.data.frontImageId !== undefined ? parsed.data.frontImageId : cur.frontImageId;
    const nextBackImageId = parsed.data.backImageId !== undefined ? parsed.data.backImageId : cur.backImageId;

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

    if (parsed.data.tags) {
      await syncCardTags(db, session.user.id, cardId, parsed.data.tags);
    }

    return c.json({ ok: true });
  });

  app.post('/batch', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = batchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid batch action.' }, 400);

    const { cardIds, action, stackId, tag } = parsed.data;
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
    } else if (action === 'tag') {
      if (!tag) return c.json({ error: 'Tag name is required.' }, 400);
      const cleanName = tag.trim().toLowerCase();
      let existingTag = await db
        .select()
        .from(tags)
        .where(and(eq(tags.userId, session.user.id), eq(tags.name, cleanName)))
        .limit(1);
      let tagId = existingTag[0]?.id;
      if (!tagId) {
        tagId = `tag_${crypto.randomUUID()}`;
        await db.insert(tags).values({ id: tagId, userId: session.user.id, name: cleanName });
      }
      for (const cid of ownedIds) {
        const hasLink = await db
          .select()
          .from(cardTags)
          .where(and(eq(cardTags.cardId, cid), eq(cardTags.tagId, tagId)))
          .limit(1);
        if (hasLink.length === 0) {
          await db.insert(cardTags).values({ cardId: cid, tagId });
        }
      }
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
