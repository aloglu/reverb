import { MAX_DRAFT_NOTES, draftStyleSchema } from '@reverb/shared';
import { Hono } from 'hono';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import {
  aiBoards,
  aiDrafts,
  cards,
  librarySettings,
  receipts,
  retainedMedia,
  studyPresets,
  trash,
} from '../db/schema.js';
import { getSessionUser, type AuthUser } from '../auth/session.js';
import type { ServerConfig } from '../env.js';
import type { DraftBoards } from '../services/draftBoard.js';
import { describeTrashItem, forgetTrash, lineOfTrash, markUndone, record, recordCards, recordTrashed } from '../services/history.js';
import { createDuplicateFilter } from '../services/duplicates.js';
import { libraryRevision } from '../mcp/store.js';
import {
  batchRoom,
  batchWhere,
  itemsWhere,
  check,
  checkImages,
  findStackByName,
  makeCards,
  makeStack,
  once,
  ownedStack,
  settings,
  describeTrash,
  removeEvent,
  removeSelected,
  restoreEvent,
} from '../services/library.js';
import { cleanupOrphanedMedia } from './media.js';

const key = z.string().regex(/^[\w-]{1,100}$/);
const content = z.object({
  front: z.string().max(4000),
  back: z.string().max(4000),
  hint: z.string().max(500),
  frontImageId: key.nullable(),
  backImageId: key.nullable(),
});
const publish = z.object({
  revision: z.number().int().positive(),
  excluded: z
    .array(z.object({ id: key, revision: z.number().int() }))
    .max(300)
    .default([]),
  requestId: key,
  stackId: key.nullable(),
  newStackName: z.string().trim().min(1).max(80).nullable(),
  items: z
    .array(z.object({ id: key, revision: z.number().int() }))
    .min(1)
    .max(300),
});
const copy = z.object({
  requestId: key,
  notes: z.string().max(MAX_DRAFT_NOTES),
  style: draftStyleSchema,
  stackId: key.nullable(),
  newStackName: z.string().trim().max(80).nullable(),
  drafts: z
    .array(
      content.extend({
        hintOn: z.boolean(),
        off: z.boolean(),
        later: z.boolean().default(false),
      }),
    )
    .max(300),
});
const restore = z.object({
  ids: z.array(key).min(1).max(20000).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  stackId: key.optional(),
});

export function createLibraryRoutes(db: ReverbDb, config: ServerConfig, tx: TransactionRunner, boards: DraftBoards) {
  const app = new Hono<{ Variables: { user: AuthUser } }>();
  app.use('*', async (c, next) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    c.set('user', session.user);
    await next();
  });
  app.get('/settings', async (c) => {
    check(c.get('user').role === 'admin', 'Administrator access required.', 403);
    return c.json(await settings(db));
  });
  app.patch('/settings', async (c) => {
    check(c.get('user').role === 'admin', 'Administrator access required.', 403);
    const data = z
      .object({ retention: z.number().int().min(1).max(365), maxBatches: z.number().int().min(1).max(500) })
      .parse(await c.req.json());
    await db.update(librarySettings).set(data).where(eq(librarySettings.id, 1));
    return c.json(await settings(db));
  });

  app.get('/drafts', async (c) => {
    const userId = c.get('user').id;
    const batches = await db
      .select({
        id: aiBoards.batchId,
        revision: aiBoards.revision,
        title: aiBoards.title,
        source: aiBoards.source,
        label: aiBoards.label,
        stackId: aiBoards.stackId,
        newStackName: aiBoards.newStackName,
        updatedAt: aiBoards.updatedAt,
        task: aiBoards.task,
        notes: sql<string>`substr(${aiBoards.notes},1,80)`,
        first: sql<string>`substr(min(${aiDrafts.front}),1,80)`,
        count: sql<number>`count(${aiDrafts.id})`,
        unfinished: sql<string | null>`max(case when ${aiDrafts.unfinished}=1 then ${aiDrafts.id} end)`,
      })
      .from(aiBoards)
      .leftJoin(aiDrafts, and(eq(aiBoards.userId, aiDrafts.userId), eq(aiBoards.batchId, aiDrafts.batchId)))
      .where(eq(aiBoards.userId, userId))
      .groupBy(aiBoards.batchId)
      .orderBy(desc(aiBoards.updatedAt));
    return c.json({
      libraryRevision: await libraryRevision(db, userId),
      batches: batches
        .filter((b) => b.count || b.notes || b.task || b.title)
        .map(({ notes, first, ...b }) => ({ ...b, title: b.title || notes || first || 'Untitled drafts' })),
    });
  });
  app.get('/drafts/:id', async (c) => {
    const userId = c.get('user').id;
    const current = boards.forBatch(c.req.param('id'));
    await tx(() => current.checkDuplicates(userId));
    const board = await current.read(userId);
    check(board.revision, 'This batch is no longer available.', 404);
    return c.json(board);
  });
  app.patch('/drafts/:id', async (c) => {
    const userId = c.get('user').id;
    const { title, revision } = z
      .object({ title: z.string().trim().min(1).max(80), revision: z.number().int() })
      .parse(await c.req.json());
    const changed = await db
      .update(aiBoards)
      // Preserve the content timestamp so a rename does not move a row out of view.
      .set({ title, revision: revision + 1 })
      .where(and(batchWhere(userId, c.req.param('id')), eq(aiBoards.revision, revision)))
      .returning();
    check(changed.length, 'This batch changed. Reopen it before renaming.', 409);
    return c.json({ ok: true });
  });
  app.post('/drafts/copy', async (c) => {
    const userId = c.get('user').id;
    const input = copy.parse(await c.req.json());
    const { drafts, requestId, ...options } = input;
    return c.json(
      await tx(() =>
        once(db, userId, 'copy:' + requestId, input, async () => {
          await batchRoom(db, userId);
          await checkImages(db, userId, drafts);
          if (options.stackId) await ownedStack(db, userId, options.stackId);
          const batchId = randomUUID(),
            now = Date.now();
          await db
            .insert(aiBoards)
            .values({ ...options, userId, batchId, title: 'Recovered edits', source: 'manual', updatedAt: now });
          if (drafts.length)
            await db
              .insert(aiDrafts)
              .values(
                drafts.map((d, position) => ({ ...d, userId, batchId, position, id: randomUUID(), createdAt: now })),
              );
          return { id: batchId };
        }),
      ),
    );
  });
  app.patch('/drafts/:id/target', async (c) => {
    const userId = c.get('user').id;
    const board = boards.forBatch(c.req.param('id'));
    const { revision, ...patch } = z
      .object({
        revision: z.number().int().positive(),
        stackId: key.nullable().optional(),
        newStackName: z.string().trim().max(80).nullable().optional(),
      })
      .strict()
      .parse(await c.req.json());
    return tx(async () => {
      if (patch.stackId) await ownedStack(db, userId, patch.stackId);
      await board.choose(userId, patch, revision);
      return c.json({ ok: true, board: await board.read(userId) });
    });
  });
  app.patch('/drafts/:id/items/:item', async (c) => {
    const userId = c.get('user').id;
    const board = boards.forBatch(c.req.param('id'));
    const { revision, ...patch } = content
      .partial()
      .extend({
        hintOn: z.boolean().optional(),
        off: z.boolean().optional(),
        later: z.boolean().optional(),
        revision: z.number().int().positive(),
      })
      .strict()
      .parse(await c.req.json());
    return tx(async () => {
      await checkImages(db, userId, [patch]);
      check(
        await board.updateDraft(userId, c.req.param('item'), patch, revision),
        'This draft is no longer available.',
        404,
      );
      return c.json({ ok: true });
    });
  });
  app.post('/drafts/:id/add', async (c) => {
    const userId = c.get('user').id;
    const batch = c.req.param('id');
    const req = publish.parse(await c.req.json());
    return c.json(
      await tx(() =>
        once(db, userId, 'add:' + req.requestId, { batch, ...req }, async () => {
          const board = boards.forBatch(batch);
          const items = await db
            .select()
            .from(aiDrafts)
            .where(itemsWhere(userId, batch))
            .orderBy(asc(aiDrafts.position));
          const [current] = await db
            .select({ revision: aiBoards.revision })
            .from(aiBoards)
            .where(batchWhere(userId, batch));
          const excluded = new Map(req.excluded.map((d) => [d.id, d.revision]));
          check(
            current?.revision === req.revision && items.every((d) => !d.off || excluded.get(d.id) === d.revision),
            'The batch changed. Reopen it before adding cards.',
            409,
          );
          const selected = new Map(req.items.map((d) => [d.id, d.revision]));
          const rows = items.filter((d) => selected.get(d.id) === d.revision && !d.off && !d.later);
          check(rows.length === req.items.length, 'The drafts changed. Reopen the batch.', 409);
          let stack = req.stackId
            ? await ownedStack(db, userId, req.stackId)
            : req.newStackName ? await findStackByName(db, userId, req.newStackName) : undefined;
          if (!stack) {
            stack = await makeStack(db, userId, { name: req.newStackName });
            await record(db, userId, { icon: 'stack', summary: 'Created the stack ' + stack.name });
          }
          const existing = await db
            .select({ front: cards.front, back: cards.back })
            .from(cards)
            .where(eq(cards.stackId, stack.id));
          const fresh = createDuplicateFilter(existing, { remembers: false });
          check(
            rows.every((d) => !d.front || fresh(d) || d.knownIn === stack.id),
            'This stack has new duplicates. Select the stack again to review them.',
            409,
          );
          const ids = await makeCards(
            db,
            userId,
            stack.id,
            rows.map((d) => ({ ...d, hint: d.hintOn ? d.hint : '' })),
          );
          await recordCards(db, userId, [], ids);
          await board.saved(
            userId,
            rows.map((d) => d.id),
          );
          await db
            .update(aiBoards)
            .set({ stackId: stack.id, newStackName: null, revision: req.revision + 1, updatedAt: Date.now() })
            .where(batchWhere(userId, batch));
          return { ids, stackId: stack.id, revision: req.revision + 1 };
        }),
      ),
    );
  });
  app.delete('/drafts/:id', async (c) => {
    const userId = c.get('user').id,
      id = c.req.param('id');
    await tx(async () => {
      const [batch] = await db.select().from(aiBoards).where(batchWhere(userId, id));
      check(batch, 'Batch unavailable.', 404);
      check(
        String(batch.revision) === c.req.header('X-Batch-Revision'),
        'This batch changed. Review it before discarding.',
        409,
      );
      await recordTrashed(db, userId, await boards.forBatch(id).clear(userId));
    });
    return c.json({ ok: true });
  });
  app.get('/trash', async (c) => {
    const userId = c.get('user').id;
    const events = await db
      .select({
        id: trash.id,
        kind: trash.kind,
        label: trash.label,
        actor: trash.actor,
        createdAt: trash.createdAt,
        expiresAt: trash.expiresAt,
        count: sql<number>`coalesce(json_array_length(${trash.payload},'$.drafts'),json_array_length(${trash.payload},'$.cards'))`,
      })
      .from(trash)
      .where(and(eq(trash.userId, userId), gt(trash.expiresAt, Date.now())))
      .orderBy(desc(trash.createdAt));
    return c.json({ events, days: (await settings(db)).retention });
  });
  app.get('/trash/:id', async (c) => {
    const [item] = await db
      .select()
      .from(trash)
      .where(and(eq(trash.userId, c.get('user').id), eq(trash.id, c.req.param('id')), gt(trash.expiresAt, Date.now())));
    check(item, 'Item not found.', 404);
    const data = JSON.parse(item.payload);
    const preset = data.stack?.presetId;
    const missingPreset =
      preset &&
      !(
        await db
          .select({ id: studyPresets.id })
          .from(studyPresets)
          .where(and(eq(studyPresets.id, preset), eq(studyPresets.userId, item.userId)))
          .limit(1)
      ).length;
    return c.json({ ...describeTrash(item, true), missingPreset: !!missingPreset });
  });
  app.post('/trash/:id/restore', async (c) => {
    const opts = restore.parse(await c.req.json().catch(() => null));
    const userId = c.get('user').id, id = c.req.param('id');
    return c.json(await tx(async () => {
      // To bring all of it back is the Undo of its line in History. Only other restores get their own.
      const line = opts.ids || opts.stackId ? undefined : await lineOfTrash(db, userId, id);
      const change = line ? null : await describeTrashItem(db, userId, id, 'restore', opts);
      if (line) await markUndone(db, line);
      const result = await restoreEvent(db, userId, id, opts);
      if (change) await record(db, userId, change);
      return result;
    }));
  });
  app.delete('/trash/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    check(c.req.header('X-Confirm-Delete') === id, 'Confirm permanent deletion.');
    const payload = await c.req.text();
    const selection = payload ? z.object({ ids: z.array(key).min(1).max(20000) }).parse(JSON.parse(payload)) : null;
    check(!selection || id !== 'all', 'Choose a single event.');
    const files = await tx(async () => {
      const events = await db
        .select({ id: trash.id })
        .from(trash)
        .where(and(eq(trash.userId, userId), id === 'all' ? undefined : eq(trash.id, id)));
      const refs = await db
        .select()
        .from(retainedMedia)
        .where(
          inArray(
            retainedMedia.eventId,
            events.map((e) => e.id),
          ),
        );
      const change = id === 'all' ? null : await describeTrashItem(db, userId, id, 'remove', { ids: selection?.ids });
      // The names of cards that are deleted for good leave History too.
      for (const event of events) await forgetTrash(db, userId, event.id);
      if (selection) await removeSelected(db, userId, id, selection.ids);
      else for (const event of events) await removeEvent(db, userId, event.id);
      if (events.length) await record(db, userId, change ?? { icon: 'trash', summary: 'Emptied Trash' });
      return refs.map((r) => r.mediaId);
    });
    await cleanupOrphanedMedia(db, config, userId, files);
    return c.json({ ok: true });
  });
  return app;
}
