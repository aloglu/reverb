import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray, asc } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { cards, cardTags, stacks, tags } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { createInitialFsrsFields } from '../services/fsrs.js';
import { getTransferAdapter } from '../services/transfer/index.js';

const importBodySchema = z.object({
  format: z.enum(['json', 'csv']),
  content: z.string().min(1).max(5_000_000),
});

const MAX_IMPORT_CARDS = 5000;

export function createTransferRoutes(db: ReverbDb, config: ServerConfig, sqlite?: DatabaseSync) {
  const app = new Hono();

  app.get('/stacks/:stackId/export', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const adapter = getTransferAdapter(c.req.query('format') || 'json');
    if (!adapter) return c.json({ error: 'Unsupported export format.' }, 400);

    const stackId = c.req.param('stackId');
    const foundStacks = await db
      .select()
      .from(stacks)
      .where(and(eq(stacks.id, stackId), eq(stacks.userId, session.user.id)))
      .limit(1);
    if (foundStacks.length === 0) return c.json({ error: 'Stack not found.' }, 404);

    const stack = foundStacks[0];
    const stackCards = await db
      .select()
      .from(cards)
      .where(and(eq(cards.stackId, stackId), eq(cards.userId, session.user.id)))
      .orderBy(asc(cards.createdAt));

    const userTags = await db.select().from(tags).where(eq(tags.userId, session.user.id));
    const tagMap = new Map(userTags.map((t) => [t.id, t.name]));
    const cardIds = stackCards.map((card) => card.id);
    const links = cardIds.length > 0 ? await db.select().from(cardTags).where(inArray(cardTags.cardId, cardIds)) : [];
    const tagsByCard = new Map<string, string[]>();
    for (const link of links) {
      const name = tagMap.get(link.tagId);
      if (!name) continue;
      const arr = tagsByCard.get(link.cardId) ?? [];
      arr.push(name);
      tagsByCard.set(link.cardId, arr);
    }

    const payload = adapter.serialize(
      stack.name,
      stackCards.map((card) => ({
        front: card.front,
        back: card.back,
        hint: card.hint,
        cardType: card.cardType,
        tags: tagsByCard.get(card.id) ?? [],
      })),
    );

    const safeFileName = stack.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'stack';
    return new Response(payload, {
      status: 200,
      headers: {
        'content-type': adapter.mimeType,
        'content-disposition': `attachment; filename="${safeFileName}.${adapter.extension}"`,
      },
    });
  });

  app.post('/stacks/:stackId/import', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsedBody = importBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsedBody.success) return c.json({ error: 'Invalid import payload.' }, 400);

    const adapter = getTransferAdapter(parsedBody.data.format);
    if (!adapter) return c.json({ error: 'Unsupported import format.' }, 400);

    const stackId = c.req.param('stackId');
    const foundStacks = await db
      .select()
      .from(stacks)
      .where(and(eq(stacks.id, stackId), eq(stacks.userId, session.user.id)))
      .limit(1);
    if (foundStacks.length === 0) return c.json({ error: 'Stack not found.' }, 404);

    let parsedCards;
    try {
      parsedCards = adapter.parse(parsedBody.data.content);
    } catch {
      return c.json({ error: `Could not parse ${parsedBody.data.format.toUpperCase()} content.` }, 400);
    }

    if (parsedCards.length === 0) {
      return c.json({ error: 'No valid cards found to import.' }, 400);
    }
    if (parsedCards.length > MAX_IMPORT_CARDS) {
      return c.json({ error: `Imports are limited to ${MAX_IMPORT_CARDS} cards per file.` }, 400);
    }

    const now = Date.now();
    const fsrsInit = createInitialFsrsFields(now);
    const existingTags = await db.select().from(tags).where(eq(tags.userId, session.user.id));
    const tagNameToId = new Map(existingTags.map((t) => [t.name, t.id]));

    if (sqlite) sqlite.exec('BEGIN IMMEDIATE');
    try {
      for (const item of parsedCards) {
        const cardId = `crd_${crypto.randomUUID()}`;
        await db.insert(cards).values({
          id: cardId,
          stackId,
          userId: session.user.id,
          cardType: item.cardType,
          front: item.front,
          back: item.back,
          hint: item.hint,
          suspended: false,
          ...fsrsInit,
          createdAt: now,
          updatedAt: now,
        });

        const uniqueTags = [...new Set(item.tags)];
        for (const tName of uniqueTags) {
          let tagId = tagNameToId.get(tName);
          if (!tagId) {
            tagId = `tag_${crypto.randomUUID()}`;
            await db.insert(tags).values({ id: tagId, userId: session.user.id, name: tName });
            tagNameToId.set(tName, tagId);
          }
          await db.insert(cardTags).values({ cardId, tagId });
        }
      }
      if (sqlite) sqlite.exec('COMMIT');
    } catch (err) {
      if (sqlite) {
        try { sqlite.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      throw err;
    }

    return c.json({ imported: parsedCards.length }, 201);
  });

  return app;
}
