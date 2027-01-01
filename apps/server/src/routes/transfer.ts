import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, asc } from 'drizzle-orm';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { cards, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { recordCards } from '../services/history.js';
import { createInitialFsrsFields } from '../services/fsrs.js';
import { getTransferAdapter, ImportFieldError, MAX_IMPORT_CARDS, TooManyCardsError } from '../services/transfer/index.js';

const importBodySchema = z.object({
  format: z.enum(['json', 'csv']),
  content: z.string().min(1).max(5_000_000),
});


export function createTransferRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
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

    const payload = adapter.serialize(
      stack.name,
      stackCards.map((card) => ({
        front: card.front,
        back: card.back,
        hint: card.hint,
        cardType: card.cardType,
        suspended: card.suspended,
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
    let skipped = 0;
    try {
      ({ cards: parsedCards, skipped } = adapter.parse(parsedBody.data.content));
    } catch (err) {
      if (err instanceof ImportFieldError) return c.json({ error: err.message }, 400);
      if (err instanceof TooManyCardsError) {
        return c.json({ error: `Imports are limited to ${MAX_IMPORT_CARDS} cards per file.` }, 400);
      }
      return c.json({ error: `Could not parse ${parsedBody.data.format.toUpperCase()} content.` }, 400);
    }

    if (parsedCards.length === 0) {
      const error = skipped > 0 ? 'No card in this file has front text. Images are not part of an export.' : 'No valid cards found to import.';
      return c.json({ error }, 400);
    }
    if (parsedCards.length > MAX_IMPORT_CARDS) {
      return c.json({ error: `Imports are limited to ${MAX_IMPORT_CARDS} cards per file.` }, 400);
    }

    const now = Date.now();
    const fsrsInit = createInitialFsrsFields(now);

    await transaction(async () => {
      const ids: string[] = [];
      for (const item of parsedCards) {
        const cardId = `crd_${crypto.randomUUID()}`;
        ids.push(cardId);
        await db.insert(cards).values({
          id: cardId,
          stackId,
          userId: session.user.id,
          cardType: item.cardType,
          front: item.front,
          back: item.back,
          hint: item.hint,
          suspended: item.suspended,
          ...fsrsInit,
          createdAt: now,
          updatedAt: now,
        });
      }
      await recordCards(db, session.user.id, [], ids, { imported: true });
    });

    return c.json({ imported: parsedCards.length, skipped }, 201);
  });

  return app;
}
