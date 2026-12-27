import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { eq, and, inArray, asc, desc, like, gte, or, sql } from 'drizzle-orm';
import {
  LEECH_THRESHOLD,
  cardTypeOf,
  createCardSchema,
  createStackSchema,
  type Connection,
  type Permission,
} from '@reverb/shared';
import { cards, stacks, reviewLogs, aiDrafts, aiBoards } from '../db/schema.js';
import { pickUniqueSlug, slugifyStackName, type DatabaseHandle } from '../db/client.js';
import type { ServerConfig } from '../env.js';
import { parseUserPreferences } from '../auth/session.js';
import {
  batchRoom,
  batchWhere,
  itemsWhere,
  check,
  digest,
  makeCards,
  makeStack,
  ownedStack,
  trashBatch,
  trashCards,
} from '../services/library.js';
import { createDuplicateFilter } from '../services/duplicates.js';
import { learningStats, withinScope } from '../routes/stats.js';
import { answerStackId } from '../services/studyPlan.js';
import { member } from './store.js';
import type { DraftBoards } from '../services/draftBoard.js';

export const id = z.string().regex(/^[\w-]{1,128}$/);
export const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(30) };
const cardCount = (n: number) => (n === 1 ? '1 card' : n + ' cards');
const ids = z.array(id).min(1).max(300);
const card = createCardSchema.omit({ stackId: true, frontImageId: true, backImageId: true, cardType: true });
// Defaults belong only to creation. A partial edit must leave absent fields untouched.
const patch = z.strictObject({
  front: card.shape.front.optional(),
  back: card.shape.back.unwrap().optional(),
  hint: card.shape.hint.unwrap().optional(),
});
const batch = z.array(card).min(1).max(300);
export type Row = typeof cards.$inferSelect;
export type Undo =
  | { type: 'restore'; eventId: string }
  | { type: 'cards'; before: Row[]; ids: string[]; after: string }
  | { type: 'review'; reviewLogId: string; cardId: string; after: string };
export type Context = {
  handle: DatabaseHandle;
  config: ServerConfig;
  boards: DraftBoards;
  grant: Connection;
  db: DatabaseHandle['db'];
  userId: string;
  undo?: Undo;
};
export interface Operation {
  summary: string;
  details?: string;
  state?: unknown;
  stacks?: string[];
  needs?: Permission[];
  requireChoice?: boolean;
  run: (rating?: number) => Promise<object>;
}
export type Tool = {
  name: string;
  description: string;
  permission: Permission;
  write: boolean;
  schema: z.ZodObject;
  prepare: (ctx: Context, data: unknown) => Promise<Operation>;
};
export const tools = new Map<string, Tool>();
export function define<T extends z.ZodRawShape>(
  name: string,
  description: string,
  permission: Permission,
  write: boolean,
  shape: T,
  prepare: (ctx: Context, input: z.infer<z.ZodObject<T>>) => Promise<Operation>,
) {
  const schema = z.strictObject({
    ...shape,
    ...(write ? { requestId: id.describe('Unique ID for this action. Reuse it only for retries.') } : {}),
  });
  tools.set(name, {
    name,
    description,
    permission,
    write,
    schema,
    prepare: (ctx, data) => prepare(ctx, schema.parse(data) as z.infer<z.ZodObject<T>>),
  });
}
export async function allowed(ctx: Context) {
  const rows = await ctx.db
    .select()
    .from(stacks)
    .where(eq(stacks.userId, ctx.userId))
    .orderBy(asc(stacks.sortOrder), asc(stacks.id));
  return rows;
}
export async function stack(ctx: Context, stackId: string) {
  return ownedStack(ctx.db, ctx.userId, stackId);
}
export async function readCards(ctx: Context, ids: string[]) {
  const rows = await ctx.db
    .select()
    .from(cards)
    .where(and(eq(cards.userId, ctx.userId), inArray(cards.id, ids)))
    .orderBy(asc(cards.id));
  check(rows.length === ids.length, 'Card unavailable.', 403);
  return rows;
}
export async function rememberCards(ctx: Context, ids: string[], before: Row[] = []) {
  ctx.undo = { type: 'cards', ids, before, after: digest(await readCards(ctx, ids)) };
}
async function preferences(ctx: Context) {
  return parseUserPreferences((await member(ctx.db, ctx.userId)).preferencesJson);
}
const showCard = ({ id, stackId, front, back, hint, cardType, suspended, frontImageId, backImageId }: Row) => ({
  id,
  stackId,
  front,
  back,
  hint,
  cardType,
  suspended,
  frontImage: !!frontImageId,
  backImage: !!backImageId,
});

define('list_stacks', 'List accessible stacks in library order.', 'library', false, page, async (ctx, p) => ({
  summary: 'List stacks',
  run: async () => ({
    stacks: (await allowed(ctx))
      .slice(p.offset, p.offset + p.limit)
      .map(({ id, name, tabColor }) => ({ id, name, tabColor })),
  }),
}));
define('get_stack', 'Read a stack and its card count.', 'library', false, { stackId: id }, async (ctx, p) => {
  const s = await stack(ctx, p.stackId);
  return {
    summary: 'Read ' + s.name,
    state: s,
    stacks: [s.id],
    run: async () => {
      const [row] = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(cards)
        .where(eq(cards.stackId, s.id));
      return { id: s.id, name: s.name, tabColor: s.tabColor, count: row.count };
    },
  };
});
define('get_card', 'Read one Basic or Cloze card.', 'library', false, { cardId: id }, async (ctx, p) => {
  const [row] = await readCards(ctx, [p.cardId]);
  return { summary: 'Read a card', state: row, stacks: [row.stackId], run: async () => showCard(row) };
});
for (const difficult of [false, true])
  define(
    difficult ? 'find_difficult_cards' : 'search_cards',
    difficult ? 'Find cards forgotten eight or more times.' : 'Search fronts and backs in accessible stacks.',
    'library',
    false,
    {
      ...page,
      stackId: id.optional(),
      query: z.string().max(500).optional(),
      suspended: z.boolean().optional(),
      state: z.enum(['new', 'learning', 'review', 'due']).optional(),
    },
    async (ctx, p) => {
      const scope = p.stackId ? [(await stack(ctx, p.stackId)).id] : (await allowed(ctx)).map((s) => s.id);
      return {
        summary: difficult ? 'Find difficult cards' : 'Search cards',
        stacks: scope,
        needs: difficult || p.state ? ['progress'] : [],
        run: async () => {
          const rows = await ctx.db
            .select()
            .from(cards)
            .where(
              and(
                eq(cards.userId, ctx.userId),
                inArray(cards.stackId, scope),
                p.suspended === undefined ? undefined : eq(cards.suspended, p.suspended),
                difficult ? gte(cards.lapses, LEECH_THRESHOLD) : undefined,
                p.state === 'new'
                  ? eq(cards.state, 0)
                  : p.state === 'learning'
                    ? inArray(cards.state, [1, 3])
                    : p.state === 'review'
                      ? eq(cards.state, 2)
                      : p.state === 'due'
                        ? and(eq(cards.suspended, false), sql`${cards.due}<=${Date.now()}`)
                        : undefined,
                p.query ? or(like(cards.front, '%' + p.query + '%'), like(cards.back, '%' + p.query + '%')) : undefined,
              ),
            )
            .orderBy(desc(cards.createdAt), asc(cards.id))
            .limit(p.limit)
            .offset(p.offset);
          return {
            cards: rows.map((r) => ({
              ...showCard(r),
              ...(difficult || p.state ? { lapses: r.lapses, due: r.due, state: r.state } : {}),
            })),
          };
        },
      };
    },
  );
for (const name of ['get_stats', 'get_forecast', 'get_review_history'])
  define(
    name,
    'Read learning progress for the account or one stack. History includes reviews of deleted cards.',
    'progress',
    false,
    { ...page, stackId: id.optional() },
    async (ctx, p) => {
      // Deleted stacks still count toward account history. Only filter an explicit stack request.
      const filter = p.stackId ? [(await stack(ctx, p.stackId)).id] : undefined;
      const scope = filter ?? (await allowed(ctx)).map((s) => s.id);
      return {
        summary: filter ? 'Read learning progress for one stack' : 'Read account learning progress',
        stacks: scope,
        needs: ['library'],
        run: async () => {
          if (name === 'get_review_history')
            return {
              scope,
              reviews: await ctx.db
                .select({
                  cardId: reviewLogs.cardId,
                  stackId: answerStackId,
                  rating: reviewLogs.rating,
                  mode: reviewLogs.mode,
                  reviewedAt: reviewLogs.reviewedAt,
                })
                .from(reviewLogs)
                .leftJoin(cards, eq(cards.id, reviewLogs.cardId))
                .where(and(eq(reviewLogs.userId, ctx.userId), withinScope(ctx.db, ctx.userId, filter)))
                .orderBy(desc(reviewLogs.reviewedAt))
                .limit(p.limit)
                .offset(p.offset),
            };
          const stats = await learningStats(ctx.db, ctx.userId, await preferences(ctx), filter);
          return name === 'get_forecast'
            ? { scope, forecast: stats.forecast }
            : { scope, ...stats, stackHealth: stats.stackHealth.slice(p.offset, p.offset + p.limit) };
        },
      };
    },
  );

define(
  'create_stack',
  'Create a stack and include it in this connection.',
  'newStack',
  true,
  createStackSchema.shape,
  async (ctx, p) => ({
    summary: 'Create stack “' + p.name + '”',
    run: async () => {
      const { id, name } = await makeStack(ctx.db, ctx.userId, p);
      return { id, name };
    },
  }),
);
define(
  'rename_stack',
  'Rename one stack.',
  'organize',
  true,
  { stackId: id, name: createStackSchema.shape.name },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    return {
      summary: 'Rename ' + s.name + ' to ' + p.name,
      state: s,
      stacks: [s.id],
      run: async () => {
        const taken = await ctx.db.select({ slug: stacks.slug }).from(stacks).where(eq(stacks.userId, ctx.userId));
        await ctx.db
          .update(stacks)
          .set({
            name: p.name,
            slug: pickUniqueSlug(
              slugifyStackName(p.name),
              new Set(taken.map((t) => t.slug).filter((v) => v !== s.slug)),
            ),
            updatedAt: Date.now(),
          })
          .where(eq(stacks.id, s.id));
        return { name: p.name };
      },
    };
  },
);
define(
  'reorder_stacks',
  'Put all accessible stacks in the supplied order.',
  'organize',
  true,
  { stackIds: ids },
  async (ctx, p) => {
    const rows = await allowed(ctx);
    check(
      rows.length === p.stackIds.length && rows.every((r) => p.stackIds.includes(r.id)),
      'Include each accessible stack once.',
    );
    return {
      summary: 'Reorder ' + rows.length + ' stacks',
      stacks: p.stackIds,
      state: rows,
      run: async () => {
        for (const [i, s] of p.stackIds.entries())
          await ctx.db
            .update(stacks)
            .set({ sortOrder: rows[i].sortOrder, updatedAt: Date.now() })
            .where(eq(stacks.id, s));
        return { updated: rows.length };
      },
    };
  },
);
define(
  'create_cards',
  'Save cards directly only when requested. Use submit_drafts for review.',
  'create',
  true,
  { stackId: id, cards: batch },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    return {
      summary: 'Add ' + cardCount(p.cards.length) + ' directly to ' + s.name,
      stacks: [s.id],
      state: s,
      run: async () => {
        const ids = await makeCards(ctx.db, ctx.userId, s.id, p.cards);
        await rememberCards(ctx, ids);
        return { ids };
      },
    };
  },
);
define(
  'edit_cards',
  'Change card text while keeping the schedule.',
  'edit',
  true,
  { cards: z.array(patch.extend({ id })).min(1).max(300) },
  async (ctx, p) => {
    const rows = await readCards(
      ctx,
      p.cards.map((d) => d.id),
    );
    const details = JSON.stringify(
      rows.map((r) => ({
        before: { front: r.front, back: r.back, hint: r.hint },
        changes: p.cards.find((c) => c.id === r.id),
      })),
      null,
      2,
    );
    return {
      summary: 'Edit ' + cardCount(rows.length),
      details,
      needs: ['library'],
      state: rows,
      stacks: rows.map((r) => r.stackId),
      run: async () => {
        for (const r of rows) {
          const d = p.cards.find((c) => c.id === r.id)!;
          const front = d.front ?? r.front;
          check(front || r.frontImageId, 'A card needs a front.');
          await ctx.db
            .update(cards)
            .set({ front, back: d.back, hint: d.hint, cardType: cardTypeOf(front), updatedAt: Date.now() })
            .where(eq(cards.id, r.id));
        }
        await rememberCards(
          ctx,
          p.cards.map((c) => c.id),
          rows,
        );
        return { updated: rows.length };
      },
    };
  },
);
for (const [name, permission] of [
  ['move_cards', 'move'],
  ['set_suspension', 'pause'],
  ['trash_cards', 'trash'],
] as const)
  define(
    name,
    'Change a set of cards together. Items moved to Trash can be restored. ',
    permission,
    true,
    { cardIds: ids, stackId: id.optional(), suspended: z.boolean().optional() },
    async (ctx, p) => {
      const rows = await readCards(ctx, p.cardIds);
      check(name !== 'move_cards' || p.stackId, 'Choose a destination.');
      check(name !== 'set_suspension' || p.suspended !== undefined, 'Specify whether to pause cards.');
      const dest = name === 'move_cards' ? await stack(ctx, p.stackId!) : null;
      const count = cardCount(rows.length);
      const summary = dest
        ? 'Move ' + count + ' to ' + dest.name
        : name === 'trash_cards'
          ? 'Move ' + count + ' to Trash'
          : (p.suspended ? 'Pause ' : 'Resume ') + count;
      const details = rows.map((r) => r.front || 'Picture card').join('\n');
      return {
        summary,
        details,
        needs: ['library'],
        state: { rows, dest },
        stacks: [...rows.map((r) => r.stackId), ...(dest ? [dest.id] : [])],
        run: async () => {
          if (name === 'trash_cards') {
            const eventId = await trashCards(ctx.db, ctx.userId, { ids: p.cardIds }, ctx.grant.name);
            ctx.undo = { type: 'restore', eventId };
          } else {
            await ctx.db
              .update(cards)
              .set({ ...(dest ? { stackId: dest.id } : { suspended: p.suspended }), updatedAt: Date.now() })
              .where(inArray(cards.id, p.cardIds));
            await rememberCards(ctx, p.cardIds, rows);
          }
          return { updated: rows.length };
        },
      };
    },
  );
define('trash_stack', 'Move a whole stack to recoverable Trash.', 'trash', true, { stackId: id }, async (ctx, p) => {
  const s = await stack(ctx, p.stackId);
  const rows = await ctx.db.select().from(cards).where(eq(cards.stackId, s.id));
  return {
    summary: 'Move ' + s.name + ' and ' + cardCount(rows.length) + ' to Trash',
    details: rows.map((r) => r.front || 'Picture card').join('\n'),
    state: { s, rows },
    needs: ['library'],
    stacks: [s.id],
    run: async () => {
      const eventId = await trashCards(ctx.db, ctx.userId, { stackId: s.id }, ctx.grant.name);
      ctx.undo = { type: 'restore', eventId };
      return { moved: rows.length };
    },
  };
});

export async function accessibleBatch(ctx: Context, batchId: string) {
  const [board] = await ctx.db.select().from(aiBoards).where(batchWhere(ctx.userId, batchId));
  check(
    board && (board.connectionId === ctx.grant.id || ctx.grant.rights.otherDrafts !== 'off'),
    'Draft batch unavailable.',
    403,
  );
  const rows = await ctx.db
    .select()
    .from(aiDrafts)
    .where(itemsWhere(ctx.userId, batchId))
    .orderBy(asc(aiDrafts.position));
  return {
    board,
    rows,
    needs: board.connectionId === ctx.grant.id ? [] : ['otherDrafts' as const],
    stacks: board.stackId ? [board.stackId] : [],
  };
}
define(
  'submit_drafts',
  'Send proposed cards to Drafts for the owner to review. Supply a batch ID only to append.',
  'submit',
  true,
  { stackId: id.optional(), title: z.string().trim().max(80).optional(), batchId: id.optional(), drafts: batch },
  async (ctx, p) => {
    const prior = p.batchId ? await accessibleBatch(ctx, p.batchId) : null;
    check(
      !prior || (prior.board.connectionId === ctx.grant.id && !prior.board.task),
      'Choose an idle batch from this connection.',
    );
    const target = p.stackId ?? prior?.board.stackId;
    if (target) await stack(ctx, target);
    check(!prior || prior.board.stackId === (target ?? null), 'Destination changed.');
    const size = prior?.rows.length ?? 0;
    check(
      size + p.drafts.length <= 300 && p.drafts.every((d) => d.front),
      'Include a front for each draft and at most 300 drafts.',
    );
    return {
      summary: 'Submit ' + p.drafts.length + ' drafts for review',
      state: prior,
      stacks: target ? [target] : [],
      run: async () => {
        const { db, userId, grant } = ctx;
        const batchId = p.batchId ?? randomUUID(),
          now = Date.now();
        if (!prior) {
          await batchRoom(db, userId);
          await db.insert(aiBoards).values({
            batchId,
            userId,
            stackId: target,
            source: 'mcp',
            connectionId: grant.id,
            label: grant.name,
            title: p.title || p.drafts[0].front.slice(0, 80),
            updatedAt: now,
          });
        } else
          await db
            .update(aiBoards)
            .set({ updatedAt: now, revision: prior.board.revision + 1 })
            .where(batchWhere(userId, batchId));
        const known = target
          ? await db.select({ front: cards.front, back: cards.back }).from(cards).where(eq(cards.stackId, target))
          : [];
        const fresh = createDuplicateFilter(known, { remembers: false });
        const within = createDuplicateFilter(prior?.rows ?? []);
        const position = Math.max(-1, ...(prior?.rows ?? []).map((r) => r.position)) + 1;
        await db.insert(aiDrafts).values(
          p.drafts.map((d, i) => ({
            ...d,
            id: randomUUID(),
            userId,
            batchId,
            position: position + i,
            off: !fresh(d) || !within(d),
            knownIn: !fresh(d) ? target : null,
            hintOn: !!d.hint,
            createdAt: now,
          })),
        );
        return {
          batchId,
          received: p.drafts.length,
          reviewUrl: ctx.config.origin + '/drafts/' + encodeURIComponent(batchId),
        };
      },
    };
  },
);
define(
  'list_draft_batches',
  'List submitted batches. Set includeOthers to include permitted drafts from other sources.',
  'manageDrafts',
  false,
  { ...page, includeOthers: z.boolean().default(false) },
  async (ctx, p) => ({
    summary: p.includeOthers ? 'List batches from all permitted sources' : 'List submitted batches',
    needs: p.includeOthers ? ['otherDrafts'] : [],
    run: async () => ({
      batches: (
        await ctx.db
          .select({
            batchId: aiBoards.batchId,
            title: aiBoards.title,
            stackId: aiBoards.stackId,
            connectionId: aiBoards.connectionId,
          })
          .from(aiBoards)
          .where(eq(aiBoards.userId, ctx.userId))
          .orderBy(desc(aiBoards.updatedAt))
      )
        .filter((b) => b.connectionId === ctx.grant.id || p.includeOthers)
        .slice(p.offset, p.offset + p.limit)
        .map(({ batchId, title, stackId }) => ({ batchId, title, stackId })),
    }),
  }),
);
for (const name of ['get_draft_batch', 'update_drafts', 'discard_batch'])
  define(
    name,
    'Read or change one draft batch. Changes never publish cards.',
    'manageDrafts',
    name !== 'get_draft_batch',
    {
      batchId: id,
      changes: z
        .array(patch.extend({ id, revision: z.number().int(), off: z.boolean().optional() }))
        .max(300)
        .optional(),
    },
    async (ctx, p) => {
      const data = await accessibleBatch(ctx, p.batchId);
      const { board, rows, needs, stacks } = data;
      if (name === 'discard_batch')
        check(
          board.connectionId === ctx.grant.id || ctx.grant.rights.otherDrafts !== 'off',
          'Draft batch unavailable.',
          403,
        );
      check(!board.task, 'Wait for drafting to finish.');
      return {
        summary: name.replaceAll('_', ' ') + ' · ' + board.title,
        needs,
        stacks,
        state: data,
        run: async () => {
          if (name === 'get_draft_batch')
            return {
              drafts: rows.map(({ id, front, back, hint, revision, off }) => ({
                id,
                front,
                back,
                hint,
                revision,
                off: ctx.grant.rights.library === 'allow' ? off : undefined,
              })),
            };
          if (name === 'discard_batch') {
            const eventId = await trashBatch(ctx.db, ctx.userId, p.batchId, ctx.grant.name);
            if (eventId) ctx.undo = { type: 'restore', eventId };
            return { discarded: true };
          }
          check(
            p.changes?.length && new Set(p.changes.map((d) => d.id)).size === p.changes.length,
            'Supply distinct draft changes.',
          );
          for (const { id, revision, ...d } of p.changes) {
            const draft = rows.find((r) => r.id === id && r.revision === revision);
            check(draft, 'Draft changed.', 409);
            check(!d.off || !draft.later, 'This draft is kept for later.', 409);
            await ctx.db
              .update(aiDrafts)
              .set({ ...d, revision: revision + 1, before: null, hintOn: d.hint === undefined ? undefined : !!d.hint })
              .where(eq(aiDrafts.id, id));
          }
          await ctx.db
            .update(aiBoards)
            .set({ updatedAt: Date.now(), revision: board.revision + 1 })
            .where(batchWhere(ctx.userId, p.batchId));
          return { updated: p.changes.length };
        },
      };
    },
  );
