import { and, desc, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { trash } from '../db/schema.js';
import { check, restoreEvent } from '../services/library.js';
import { describeTrashItem } from '../services/history.js';
import { cardCount, define, id, page, pagination, showFronts, stack, type Context } from './actions.js';

type Item = { id?: string; stackId?: string; front: string; back: string; hint: string };
type Payload = { stack?: { id: string }; cards: Item[]; drafts?: Item[]; board?: { connectionId: string | null } };

/** Everything in Trash that this connection may see. Drafts from other sources need their own permission. */
async function readTrash(ctx: Context, trashId?: string) {
  const rows = await ctx.db
    .select()
    .from(trash)
    .where(
      and(
        eq(trash.userId, ctx.userId),
        gt(trash.expiresAt, Date.now()),
        trashId ? eq(trash.id, trashId) : undefined,
      ),
    )
    .orderBy(desc(trash.createdAt), desc(trash.id));
  return rows
    .map((row) => {
      const data: Payload = JSON.parse(row.payload);
      const other = !!data.board && data.board.connectionId !== ctx.grant.id;
      return { row, data, items: data.drafts ?? data.cards, other };
    })
    .filter(({ other }) => !other || ctx.grant.rights.otherDrafts !== 'off');
}
async function readItem(ctx: Context, trashId: string) {
  const [item] = await readTrash(ctx, trashId);
  check(item, 'This item is no longer in Trash.', 404);
  return item;
}

define(
  'list_trash',
  'List deleted stacks, cards and draft batches that can still be restored, newest first. Times are in milliseconds. Use get_trash_item for the cards inside one.',
  'library',
  false,
  page,
  async (ctx, p) => {
    const all = await readTrash(ctx);
    const others = all.some((item) => item.other);
    return {
      summary: others ? 'List items in Trash including drafts from other sources' : 'List items in Trash',
      needs: others ? ['otherDrafts'] : [],
      run: async () => {
        const items = all.slice(p.offset, p.offset + p.limit).map(({ row, items }) => ({
          trashId: row.id,
          kind: row.kind,
          label: row.label,
          count: items.length,
          deletedBy: row.actor,
          deletedAt: row.createdAt,
          expiresAt: row.expiresAt,
        }));
        return { items, ...pagination(p.offset, items.length, all.length) };
      },
    };
  },
);
define(
  'get_trash_item',
  'Read the cards or drafts inside one item from list_trash.',
  'library',
  false,
  { trashId: id, ...page },
  async (ctx, p) => {
    const { row, items, other } = await readItem(ctx, p.trashId);
    return {
      summary: 'Read ' + row.label + ' in Trash',
      details: '',
      needs: other ? ['otherDrafts'] : [],
      state: row,
      run: async () => {
        const cards = items
          .slice(p.offset, p.offset + p.limit)
          .map(({ id, front, back, hint }) => ({ id, front, back, hint }));
        return { kind: row.kind, label: row.label, cards, ...pagination(p.offset, cards.length, items.length) };
      },
    };
  },
);
define(
  'restore_from_trash',
  'Put an item from list_trash back. Supply cardIds to restore only some cards of a deleted group or stack. Supply stackId if their stack is gone or the user wants them elsewhere. A draft batch returns to Drafts as a whole.',
  'undo',
  true,
  { trashId: id, cardIds: z.array(id).min(1).max(300).optional(), stackId: id.optional() },
  async (ctx, p) => {
    const { row, data, items, other } = await readItem(ctx, p.trashId);
    const whole = data.board ? 'drafts' : data.stack && !p.cardIds ? 'stack' : null;
    check(!data.board || (!p.cardIds && !p.stackId), 'A draft batch returns as a whole. Supply only trashId.');
    check(whole !== 'stack' || !p.stackId, 'A stack returns as a whole. Supply cardIds to restore its cards elsewhere.');
    const chosen = p.cardIds ? items.filter((c) => p.cardIds!.includes(c.id!)) : items;
    const dest = p.stackId ? await stack(ctx, p.stackId) : null;
    const move = dest && chosen.some((c) => c.stackId !== dest.id);
    return {
      summary: 'Restore ' + (whole ? row.label : cardCount(chosen.length)) + ' from Trash' + (dest ? ' to ' + dest.name : ''),
      details: showFronts(chosen),
      state: [row, dest],
      needs: other ? ['library', 'otherDrafts'] : move ? ['library', 'move'] : ['library'],
      temporaryScope: whole ? row.id : dest?.id,
      stacks: [...new Set([...chosen.flatMap((c) => c.stackId ?? []), ...(p.stackId ? [p.stackId] : [])])],
      run: async () => {
        ctx.done = await describeTrashItem(ctx.db, ctx.userId, row.id, 'restore', { ids: p.cardIds, stackId: p.stackId });
        const result = await restoreEvent(ctx.db, ctx.userId, row.id, { ids: p.cardIds, stackId: p.stackId });
        return 'batchId' in result
          ? { ...result, reviewUrl: ctx.config.origin + '/drafts/' + encodeURIComponent(result.batchId!) }
          : result;
      },
    };
  },
);
