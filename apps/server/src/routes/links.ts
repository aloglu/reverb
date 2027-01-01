import { createHash, randomUUID } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { and, asc, eq, isNull, lt, or } from 'drizzle-orm';
import { z } from 'zod';
import { clientIp } from '../auth/clientIp.js';
import { getSessionUser, parseUserPreferences } from '../auth/session.js';
import type { DatabaseHandle, ReverbDb } from '../db/client.js';
import { cards, media, readOnlyLinks, stacks, users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { check } from '../services/library.js';
import {
  addressOf,
  cardRows,
  chosenIds,
  feedCards,
  feedStacks,
  findLink,
  newAddress,
  parseEvery,
  plainSides,
  sharedStacks,
  takeTurn,
  type LinkRow,
} from '../services/links.js';
import { RateLimiter } from '../services/rateLimit.js';
import { imageResponse } from './media.js';

const MAX_LINKS = 20;
const MAX_CARDS = 500;
/** "Used 5 min ago" does not need a write for each request. */
const USED_STEP_MS = 60_000;

const contents = z.object({
  name: z.string().trim().min(1).max(40),
  all: z.boolean(),
  stackIds: z.array(z.string().max(80)).max(1000),
});
const change = z.union([z.object({ on: z.boolean() }).strict(), contents.extend({ on: z.literal(true).optional() }).strict()]);

/** /api/links: a member's own read-only links, for Settings. */
export function createLinkRoutes({ db, transaction }: DatabaseHandle, config: ServerConfig) {
  const app = new Hono();

  const owner = async (c: Context) => {
    const session = await getSessionUser(c, db, config);
    check(session, 'Unauthorized', 401);
    return session;
  };
  // Recovery may have closed this session while the request body was still arriving.
  const recheck = async (c: Context, sessionId: string) => {
    check((await owner(c)).sessionId === sessionId, 'Sign in again.', 401);
  };
  const describe = async (link: LinkRow) => ({
    id: link.id,
    name: link.name,
    on: link.isOn,
    all: link.allStacks,
    stackIds: link.allStacks ? [] : (await sharedStacks(db, link)).map((s) => s.id),
    lastUsedAt: link.lastUsedAt,
    url: addressOf(config, link),
  });
  const own = async (userId: string, id: string) => {
    const [link] = await db
      .select()
      .from(readOnlyLinks)
      .where(and(eq(readOnlyLinks.id, id), eq(readOnlyLinks.userId, userId)));
    check(link, 'This link is no longer there.', 404);
    return link;
  };
  const save = async (link: LinkRow, set: Partial<typeof readOnlyLinks.$inferInsert>) => {
    const [saved] = await db.update(readOnlyLinks).set(set).where(eq(readOnlyLinks.id, link.id)).returning();
    return describe(saved);
  };
  /** The columns for the chosen stacks. `before`: a stack that is in Trash now stays chosen, although nobody can see it in the list. */
  const scope = async (userId: string, input: z.infer<typeof contents>, before: string[] = []) => {
    if (input.all) return { name: input.name, allStacks: true, stackIds: '[]' };
    const live = new Set((await db.select({ id: stacks.id }).from(stacks).where(eq(stacks.userId, userId))).map((s) => s.id));
    const ids = [...new Set(input.stackIds)];
    const waiting = before.filter((id) => !live.has(id));
    check(ids.length + waiting.length, 'Choose at least one stack.');
    check(ids.every((id) => live.has(id)), 'A chosen stack is no longer there.', 404);
    return { name: input.name, allStacks: false, stackIds: JSON.stringify([...ids, ...waiting]) };
  };

  app.get('/', async (c) => {
    const userId = (await owner(c)).user.id;
    const rows = await db.select().from(readOnlyLinks).where(eq(readOnlyLinks.userId, userId)).orderBy(asc(readOnlyLinks.createdAt), asc(readOnlyLinks.id));
    return c.json({ links: await Promise.all(rows.map(describe)) });
  });

  app.post('/', async (c) => {
    const { user: { id: userId }, sessionId } = await owner(c);
    const input = contents.strict().parse(await c.req.json().catch(() => null));
    const made = await transaction(async () => {
      await recheck(c, sessionId);
      const others = await db.select({ id: readOnlyLinks.id }).from(readOnlyLinks).where(eq(readOnlyLinks.userId, userId));
      check(others.length < MAX_LINKS, `You can have ${MAX_LINKS} links. Delete one first.`, 409);
      const [link] = await db
        .insert(readOnlyLinks)
        .values({ id: 'lnk_' + randomUUID(), userId, ...(await scope(userId, input)), ...newAddress(config), createdAt: Date.now() })
        .returning();
      return describe(link);
    });
    return c.json(made, 201);
  });

  app.patch('/:id', async (c) => {
    const { user: { id: userId }, sessionId } = await owner(c);
    const input = change.parse(await c.req.json().catch(() => null));
    return c.json(
      await transaction(async () => {
        await recheck(c, sessionId);
        const link = await own(userId, c.req.param('id'));
        if (!('name' in input)) return save(link, { isOn: input.on });
        if (input.on) check(input.all || input.stackIds.length, 'Choose at least one stack.');
        return save(link, { ...(await scope(userId, input, chosenIds(link))), isOn: input.on ?? link.isOn });
      }),
    );
  });

  /** A new address. The old one stops working at once. */
  app.post('/:id/address', async (c) => {
    const { user: { id: userId }, sessionId } = await owner(c);
    return c.json(await transaction(async () => {
      await recheck(c, sessionId);
      return save(await own(userId, c.req.param('id')), { ...newAddress(config), lastUsedAt: null });
    }));
  });

  app.delete('/:id', async (c) => {
    const userId = (await owner(c)).user.id;
    const link = await own(userId, c.req.param('id'));
    await db.delete(readOnlyLinks).where(eq(readOnlyLinks.id, link.id));
    return c.json({ ok: true });
  });

  return app;
}

/** Any website may read a link's answers: the secret address is the only key, and no cookie counts. */
export const openToOtherSites: MiddlewareHandler = async (c, next) => {
  // A browser asks first when a script sends its own headers.
  if (c.req.method === 'OPTIONS') {
    c.res = new Response(null, { status: 204, headers: { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': '*' } });
  } else await next();
  c.res.headers.set('Access-Control-Allow-Origin', '*');
  c.res.headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  c.res.headers.set('X-Robots-Tag', 'noindex, nofollow');
  c.res.headers.set('Referrer-Policy', 'no-referrer');
};

/**
 * /api/feed/<code>: what a read-only link shows. Other people's devices and
 * scripts read this. Fields can be added, but never renamed or removed.
 */
export function createFeedRoutes(db: ReverbDb, config: ServerConfig, limit = new RateLimiter(600, 60_000)) {
  const app = new Hono();

  /** One answer for a wrong, an old and a switched-off address, so that it says nothing about them. */
  const missing = (c: Context) => c.json({ error: 'Not found' }, 404, { 'Cache-Control': 'no-store' });
  /** Bad input gets a reason: whoever writes a script needs it. */
  const wrong = (c: Context, error: string) => c.json({ error }, 400, { 'Cache-Control': 'no-store' });

  /** JSON that a device keeps, and asks for again only to hear "not modified". */
  const send = (c: Context, data: object) => {
    const body = JSON.stringify(data);
    const tag = createHash('sha256').update(body).digest('base64url').slice(0, 27);
    const headers = { ETag: `"${tag}"`, 'Cache-Control': 'private, no-cache' };
    // A proxy that compresses the answer marks the tag as weak (W/).
    const known = (c.req.header('if-none-match') ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === `"${tag}"`);
    if (known) return c.body(null, 304, headers);
    return c.body(body, 200, { ...headers, 'Content-Type': 'application/json; charset=UTF-8' });
  };

  const open = async (c: Context, now: number) => {
    const link = await findLink(db, config, c.req.param('code') ?? '');
    if (!link) return null;
    const [user] = await db.select({ prefs: users.preferencesJson }).from(users).where(eq(users.id, link.userId));
    if (link.lastUsedAt === null || link.lastUsedAt < now - USED_STEP_MS)
      await db
        .update(readOnlyLinks)
        .set({ lastUsedAt: now })
        .where(and(eq(readOnlyLinks.id, link.id), or(isNull(readOnlyLinks.lastUsedAt), lt(readOnlyLinks.lastUsedAt, now))));
    return { link, prefs: parseUserPreferences(user.prefs) };
  };

  app.use('*', async (c, next) => {
    const wait = limit.hit(clientIp(c, config.trustProxyHops));
    if (wait > 0) return c.json({ error: 'Too many requests.' }, 429, { 'Retry-After': String(wait), 'Cache-Control': 'no-store' });
    return next();
  });

  app.get('/:code', async (c) => {
    const now = Date.now();
    const at = await open(c, now);
    return at ? send(c, await feedStacks(db, at.link, at.prefs, now)) : missing(c);
  });

  app.get('/:code/cards', async (c) => {
    const now = Date.now();
    const at = await open(c, now);
    if (!at) return missing(c);

    const show = c.req.query('show') ?? 'due';
    if (show !== 'due' && show !== 'studied' && show !== 'all') return wrong(c, 'show can be due, studied or all.');
    const everyText = c.req.query('every');
    const every = everyText === undefined ? null : parseEvery(everyText);
    if (everyText !== undefined && !every) return wrong(c, 'every is a number with m, h or d, for example 30m.');
    const whole = (key: string, fallback: number, min: number, max: number) => {
      const text = c.req.query(key);
      if (text === undefined) return fallback;
      const n = /^\d{1,9}$/.test(text) ? Number(text) : NaN;
      return n >= min && n <= max ? n : null;
    };
    const count = whole('limit', every ? 1 : 100, 1, MAX_CARDS);
    if (count === null) return wrong(c, `limit is a number from 1 to ${MAX_CARDS}.`);
    const offset = whole('offset', 0, 0, 999_999_999);
    if (offset === null) return wrong(c, 'offset is a number, 0 or more.');

    const found = await feedCards(db, at.link, at.prefs, now, show, c.req.query('stack'));
    if (!found) return missing(c);
    const ids = every
      ? takeTurn(found.ids, count, every, at.link.id, now, at.prefs.timeZone)
      : found.ids.slice(offset, offset + count);
    // The address as it was asked for, so that an image link has no other secret in it.
    const image = (id: string | null) => id && `${config.origin}/api/feed/${c.req.param('code')}/media/${id}`;
    return send(c, {
      total: found.ids.length,
      cards: (await cardRows(db, at.link.userId, ids)).map((card) => {
        const plain = plainSides(card);
        return {
          id: card.id,
          stackId: card.stackId,
          stack: found.stackNames.get(card.stackId),
          type: card.cardType,
          front: card.front,
          back: card.back,
          hint: card.hint,
          frontText: plain.front,
          backText: plain.back,
          frontImage: image(card.frontImageId),
          backImage: image(card.backImageId),
          due: found.due.has(card.id),
        };
      }),
    });
  });

  /** Only an image of a card that the link shows. */
  app.get('/:code/media/:id', async (c) => {
    const at = await open(c, Date.now());
    if (!at) return missing(c);
    const id = c.req.param('id');
    const shared = new Set((await sharedStacks(db, at.link)).map((s) => s.id));
    const uses = await db
      .select({ stackId: cards.stackId, userId: cards.userId, suspended: cards.suspended })
      .from(cards)
      .where(or(eq(cards.frontImageId, id), eq(cards.backImageId, id)));
    if (!uses.some((u) => u.userId === at.link.userId && !u.suspended && shared.has(u.stackId))) return missing(c);
    const [row] = await db.select().from(media).where(and(eq(media.id, id), eq(media.userId, at.link.userId)));
    return (row && imageResponse(config, row, c.req.raw)) ?? missing(c);
  });

  return app;
}
