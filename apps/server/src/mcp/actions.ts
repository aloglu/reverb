import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { eq, and, inArray, asc, desc, gte, lt, ne, or, isNull, sql } from 'drizzle-orm';
import {
  LEECH_THRESHOLD,
  permissions,
  cardTypeOf,
  hasBrokenCloze,
  hasClozeBlanks,
  searchKey,
  stackColorKeys,
  stackHexColor,
  type ApprovalPreview,
  type Connection,
  type Permission,
} from '@reverb/shared';
import { createCardSchema, createStackSchema } from '@reverb/shared/schemas';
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
  findStackByName,
  makeCards,
  makeStack,
  ownedStack,
  sameBatchTarget,
  settings,
  stackNameKey,
  trashBatch,
  trashCards,
} from '../services/library.js';
import { cardsUndo, describeCards, describeTrashed, loadHistory, type Change, type Undo } from '../services/history.js';
import { createDuplicateFilter } from '../services/duplicates.js';
import type { OpenImage } from '../services/imageLinks.js';
import { loadStudyOptions } from '../services/presets.js';
import { learningForecast, learningStats, withinScope } from '../routes/stats.js';
import { answerStackId, studyDayBounds, studyDayKey } from '../services/studyPlan.js';
import { member } from './store.js';
import type { DraftBoards } from '../services/draftBoard.js';

export const id = z.string().regex(/^[\w-]{1,128}$/);
export const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(30) };
export const cardCount = (n: number) => (n === 1 ? '1 card' : n + ' cards');
const labelOf = (key: string) => key[0].toUpperCase() + key.slice(1).replace(/[A-Z]/g, (c) => ' ' + c.toLowerCase());
const showValue = (value: unknown) =>
  value === null || value === '' ? 'none' : value === true ? 'yes' : value === false ? 'no' : typeof value === 'object' ? JSON.stringify(value) : String(value);
/** A request in plain lines, for the person who approves it. With `before`, each line shows the old value too. */
export const showFields = (data: object, before?: Record<string, unknown>) =>
  Object.entries(data)
    .filter(([key, value]) => key !== 'requestId' && value !== undefined)
    .map(([key, value]) => labelOf(key) + ': ' + (before ? showValue(before[key]) + ' → ' : '') + (key === 'data' ? '[image]' : showValue(value)))
    .join('\n');
/** A list for the person who approves it. Numbers keep the items apart in an app that shows no line breaks. */
export const showList = (items: string[], gap = '\n') =>
  (items.length > 1 ? items.map((item, i) => i + 1 + '. ' + item) : items).join(gap);
export const showFronts = (rows: { front: string }[]) => showList(rows.map((r) => r.front || 'Picture card'));
type CardText = { front: string; back: string; hint: string };
export const showCards = (list: CardText[]) =>
  showList(
    list.map((c) =>
      ['Front: ' + (c.front || 'Picture card'), c.back && 'Back: ' + c.back, c.hint && 'Hint: ' + c.hint].filter(Boolean).join('\n'),
    ),
    '\n\n',
  );
/** The old and the new text of one card. `before` is null if the reader may not see the old text. */
function showEdit(before: CardText | null, change: Partial<CardText> & { off?: boolean }) {
  const lines = before
    ? change.front === undefined ? ['Card: ' + (before.front || 'Picture card')] : []
    : ['This draft changed after it was sent. Its old text shows only in reverb.'];
  for (const key of ['front', 'back', 'hint'] as const) {
    const text = change[key];
    if (text === undefined) continue;
    if (before) lines.push(labelOf(key) + ' before: ' + showValue(before[key]));
    lines.push(labelOf(key) + ' after: ' + showValue(text));
  }
  if (change.off !== undefined) lines.push(change.off ? 'Leave this draft out' : 'Include this draft');
  return lines.join('\n');
}
const ids = z.array(id).min(1).max(300);
const card = createCardSchema.omit({ stackId: true, frontImageId: true, backImageId: true, cardType: true });
// Defaults belong only to creation. A partial edit must leave absent fields untouched.
const patch = z.strictObject({
  front: card.shape.front.optional(),
  back: card.shape.back.unwrap().optional(),
  hint: card.shape.hint.unwrap().optional(),
});
const batch = z.array(card).min(1).max(300);
/** What a card can show. Without this, an assistant sends tables and headings, which a card shows as raw signs. */
const cardGuide =
  ' Card text: {{word}} in front hides that word and makes a fill-in-the-blank card. front and back take simple Markdown: **bold**, *italic*, ~~strike~~, `code`, fenced code blocks, "- " lists and [label](https://…) links. Headings, tables, numbered lists, quotes, math and image links show as plain text, so do not use them. hint is plain text. To put an image on a card, send the card first, then use add_images.';
export type Row = typeof cards.$inferSelect;
/** One side shown for approval, or selected before a download without an approval. */
export type ImageTarget = {
  target: string;
  side: 'front' | 'back';
  url: string;
  previous: string | null;
  front: string;
  stackId: string | null;
  batchId?: string;
  otherDrafts?: boolean;
};
export type Context = {
  handle: DatabaseHandle;
  config: ServerConfig;
  boards: DraftBoards;
  grant: Connection;
  db: DatabaseHandle['db'];
  userId: string;
  undo?: Undo;
  /** What happened, as History says it. Without it, History shows the summary of the request. */
  done?: Change | null;
  approvedImages?: ImageTarget[];
  /** What `Operation.load` gave. */
  loaded?: unknown;
  /** A test puts its own images here. */
  openImage?: OpenImage;
};
export interface Operation {
  summary: string;
  /** The rating that the assistant suggests. The dialog selects it first. */
  suggested?: number;
  /** What the user approves, in plain lines. Without it, every field of the request shows. */
  details?: string;
  /** The same for a form, which the assistant can read too. Leave out what it may not know yet. */
  formDetails?: string;
  preview?: ApprovalPreview;
  imageTargets?: ImageTarget[];
  temporaryScope?: string;
  state?: unknown;
  stacks?: string[];
  needs?: Permission[];
  requireChoice?: boolean;
  /**
   * Slow work, such as a download, that `run` needs. It runs outside the
   * transaction and must not use the database. Then everything is checked
   * again, and `run` finds the answer in `ctx.loaded`.
   */
  load?: (signal?: AbortSignal) => Promise<{
    data: unknown;
    cleanup: (committed: boolean) => Promise<void>;
  }>;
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
/** Stop, and name the permissions that are off. */
export function checkNotOff(ctx: Context, keys: Permission[]) {
  const off = [...new Set(keys)].filter((k) => !['ask', 'allow'].includes(ctx.grant.rights[k]));
  check(
    !off.length,
    off.map((k) => '“' + permissions[k] + '”').join(' and ') +
      (off.length === 1 ? ' is' : ' are') +
      ' off in reverb. The user can change this in Settings → Connections → Edit.',
    403,
  );
}
// Preserve the types of fields included only on one variant of a tool.
type ToolInput<T extends z.ZodRawShape> = { [K in keyof T]: z.output<NonNullable<T[K]>> };
export function define<T extends z.ZodRawShape>(
  name: string,
  description: string,
  permission: Permission,
  write: boolean,
  shape: T,
  prepare: (ctx: Context, input: ToolInput<T>) => Promise<Operation>,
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
    prepare: (ctx, data) => prepare(ctx, schema.parse(data) as ToolInput<T>),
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
  check(rows.length === ids.length, ids.length === 1 ? 'Card not found.' : 'One or more cards were not found.', 404);
  return rows;
}
export async function rememberCards(ctx: Context, ids: string[], before: Row[] = []) {
  const after = await readCards(ctx, ids);
  ctx.undo = cardsUndo(before, after);
  ctx.done = await describeCards(ctx.db, ctx.userId, before, after);
}
async function rememberTrash(ctx: Context, eventId: string) {
  ctx.undo = { type: 'restore', eventId };
  ctx.done = await describeTrashed(ctx.db, ctx.userId, eventId);
}
export async function preferences(ctx: Context) {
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

const stateNames = ['new', 'learning', 'review', 'relearning'];
/** A new card has no due date yet: the stored one is only the time it was made. */
const showSchedule = ({ state, due, lapses }: Row) => ({
  state: stateNames[state],
  due: state === 0 ? null : new Date(due).toISOString(),
  lapses,
});

export function pagination(offset: number, returned: number, total: number) {
  const end = offset + returned;
  return { total, nextOffset: end < total ? end : null };
}

define(
  'list_stacks',
  'Find stack IDs, colors and card counts in library order. Pass nextOffset as offset until it is null.',
  'library',
  false,
  page,
  async (ctx, p) => ({
    summary: 'List stacks',
    run: async () => {
      const owner = eq(stacks.userId, ctx.userId);
      const rows = await ctx.db
        .select({
          id: stacks.id,
          name: stacks.name,
          tabColor: stacks.tabColor,
          count: ctx.db.$count(cards, and(eq(cards.stackId, stacks.id), eq(cards.userId, ctx.userId))),
        })
        .from(stacks)
        .where(owner)
        .orderBy(asc(stacks.sortOrder), asc(stacks.id))
        .limit(p.limit)
        .offset(p.offset);
      return { stacks: rows, ...pagination(p.offset, rows.length, await ctx.db.$count(stacks, owner)) };
    },
  }),
);
define(
  'get_stack',
  'Read the name, color, card count and study options for one known stack ID. newPerDay and reviewsPerDay are the limits in use today. A null stack limit means the preset decides. Use search_cards for its contents.',
  'library',
  false,
  { stackId: id },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    return {
      summary: 'Read ' + s.name,
      state: s,
      stacks: [s.id],
      run: async () => {
        const count = await ctx.db.$count(cards, and(eq(cards.stackId, s.id), eq(cards.userId, ctx.userId)));
        const day = studyDayKey(Date.now(), (await preferences(ctx)).timeZone);
        const options = await loadStudyOptions(ctx.db, ctx.userId, day);
        const preset = (s.presetId && options.presets.get(s.presetId)) || options.defaultPreset;
        const today = s.limitsTodayDay === day;
        return {
          id: s.id,
          name: s.name,
          tabColor: s.tabColor,
          count,
          study: {
            presetId: preset.id,
            presetName: preset.name,
            ...options.limitsFor(s.id),
            newLimit: s.newLimit,
            reviewLimit: s.reviewLimit,
            newLimitToday: today ? s.newLimitToday : null,
            reviewLimitToday: today ? s.reviewLimitToday : null,
          },
        };
      },
    };
  },
);
define(
  'get_card',
  'Read both sides, hint and image flags for a known card ID, and its schedule if reading progress is allowed. Use get_image for the image itself.',
  'library',
  false,
  { cardId: id },
  async (ctx, p) => {
    const [row] = await readCards(ctx, [p.cardId]);
    return {
      summary: 'Read a card',
      state: row,
      stacks: [row.stackId],
      run: async () => ({
        ...showCard(row),
        ...(ctx.grant.rights.progress === 'allow' ? showSchedule(row) : {}),
      }),
    };
  },
);
for (const difficult of [false, true])
  define(
    difficult ? 'find_difficult_cards' : 'search_cards',
    (difficult
      ? 'Find cards forgotten at least minLapses times (' + LEECH_THRESHOLD + ' if omitted). Use a lower number if there is little history.'
      : 'Search fronts, backs and hints across stacks or list cards by omitting query. The state due means cards already in study that are overdue or scheduled for today. It leaves out new cards and ignores daily limits: use dueToday from get_stats for how much there is to study today.') +
      ' Results include the filtered total. Repeat with the same filters and nextOffset as offset until it is null.',
    'library',
    false,
    {
      ...page,
      stackId: id.optional(),
      query: z.string().max(500).optional(),
      suspended: z.boolean().optional(),
      state: z.enum(['new', 'learning', 'review', 'due']).optional(),
      ...(difficult ? { minLapses: z.number().int().min(1).max(1000).default(LEECH_THRESHOLD) } : {}),
    },
    async (ctx, p) => {
      const scope = p.stackId ? [(await stack(ctx, p.stackId)).id] : (await allowed(ctx)).map((s) => s.id);
      return {
        summary: difficult ? 'Find difficult cards' : 'Search cards',
        stacks: scope,
        needs: difficult || p.state ? ['progress'] : [],
        run: async () => {
          // The end of the study day, as in get_forecast, so that both count the same cards.
          const today = p.state === 'due' ? studyDayBounds(Date.now(), (await preferences(ctx)).timeZone).end : 0;
          const filter = and(
            eq(cards.userId, ctx.userId),
            inArray(cards.stackId, scope),
            p.suspended === undefined ? undefined : eq(cards.suspended, p.suspended),
            difficult ? gte(cards.lapses, p.minLapses ?? LEECH_THRESHOLD) : undefined,
            p.state === 'new'
              ? eq(cards.state, 0)
              : p.state === 'learning'
                ? inArray(cards.state, [1, 3])
                : p.state === 'review'
                  ? eq(cards.state, 2)
                  : p.state === 'due'
                    ? and(eq(cards.suspended, false), ne(cards.state, 0), lt(cards.due, today))
                    : undefined,
          );
          const found = ctx.db.select().from(cards).where(filter).orderBy(desc(cards.createdAt), asc(cards.id));
          let rows: Row[], total: number;
          if (p.query) {
            // SQLite ignores case only in plain English letters. Compare here, as the app's own search does.
            const q = searchKey(p.query.trim());
            const all = (await found).filter((r) => [r.front, r.back, r.hint].some((side) => searchKey(side).includes(q)));
            rows = all.slice(p.offset, p.offset + p.limit);
            total = all.length;
          } else {
            rows = await found.limit(p.limit).offset(p.offset);
            total = await ctx.db.$count(cards, filter);
          }
          return {
            ...pagination(p.offset, rows.length, total),
            cards: rows.map((r) => ({
              ...showCard(r),
              ...(difficult || p.state || ctx.grant.rights.progress === 'allow' ? showSchedule(r) : {}),
            })),
          };
        },
      };
    },
  );
for (const name of ['get_stats', 'get_forecast', 'get_review_history'])
  define(
    name,
    name === 'get_review_history'
      ? 'List individual reviews newest first, including reviews of deleted cards, which have no cardId or front. Optionally filter by stack.'
      : name === 'get_forecast'
        ? 'See scheduled reviews for the next seven days across the account or for one stack. Now includes overdue cards. New cards are not counted and daily limits are ignored: use dueToday from get_stats for how much there is to study today.'
        : 'Summarize learning progress, retention, activity and stack health for the account or one stack. dueToday is how much there is to study today, within the daily limits. For a stack with nothing due, nextDue says when it has cards again. Account totals include deleted stacks. Pagination applies to stack health.',
    'progress',
    false,
    { ...(name === 'get_forecast' ? {} : page), stackId: id.optional() },
    async (ctx, p) => {
      // Deleted stacks still count toward account history. Only filter an explicit stack request.
      const filter = p.stackId ? [(await stack(ctx, p.stackId)).id] : undefined;
      const scope = filter ?? (await allowed(ctx)).map((s) => s.id);
      return {
        summary: filter ? 'Read learning progress for one stack' : 'Read account learning progress',
        stacks: scope,
        needs: ['library'],
        run: async () => {
          if (name === 'get_forecast')
            return {
              scope,
              forecast: await learningForecast(ctx.db, ctx.userId, (await preferences(ctx)).timeZone, filter),
            };
          const { limit = 30, offset = 0 } = p;
          if (name === 'get_review_history') {
            const where = and(eq(reviewLogs.userId, ctx.userId), withinScope(ctx.db, ctx.userId, filter));
            const reviews = await ctx.db
              .select({
                cardId: reviewLogs.cardId,
                front: cards.front,
                stackId: answerStackId,
                rating: reviewLogs.rating,
                mode: reviewLogs.mode,
                reviewedAt: reviewLogs.reviewedAt,
              })
              .from(reviewLogs)
              .leftJoin(cards, eq(cards.id, reviewLogs.cardId))
              .where(where)
              .orderBy(desc(reviewLogs.reviewedAt), asc(reviewLogs.id))
              .limit(limit)
              .offset(offset);
            const [count] = await ctx.db
              .select({ total: sql<number>`count(*)` })
              .from(reviewLogs)
              .leftJoin(cards, eq(cards.id, reviewLogs.cardId))
              .where(where);
            return {
              scope,
              reviews: reviews.map((r) => ({ ...r, reviewedAt: new Date(r.reviewedAt).toISOString() })),
              ...pagination(offset, reviews.length, count.total),
            };
          }
          const stats = await learningStats(ctx.db, ctx.userId, await preferences(ctx), filter);
          const order = new Map(scope.map((id, index) => [id, index]));
          stats.stackHealth.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
          const stackHealth = stats.stackHealth.slice(offset, offset + limit);
          return { scope, ...stats, stackHealth, ...pagination(offset, stackHealth.length, stats.stackHealth.length) };
        },
      };
    },
  );

define(
  'list_changes',
  'List what changed in the library in the last 30 days, newest first: changes by the user, by you and by other assistants, with the old and new text. Ratings show as one line for each study session. Pass the activityId to undo_action only if canUndo is true.',
  'history',
  false,
  page,
  async (ctx, p) => ({
    summary: 'Read the History of changes',
    needs: ['library'],
    run: async () => {
      const all = await loadHistory(ctx.db, ctx.userId, ctx.grant);
      const changes = all.slice(p.offset, p.offset + p.limit).map((a) => ({
        activityId: a.icon === 'study' ? null : a.id,
        by: a.connectionId ? a.name : 'The user',
        summary: a.summary,
        details: a.parts,
        time: new Date(a.time).toISOString(),
        undone: a.undone,
        canUndo: a.undoable,
      }));
      return { changes, ...pagination(p.offset, changes.length, all.length) };
    },
  }),
);

const colorGuide =
  'Use ' + stackColorKeys.join(', ') + ' or a six-digit hex color such as #57e389. Defaults to accent.';
const stackColor = z.union([z.enum(stackColorKeys), z.string().regex(stackHexColor)]);
define(
  'create_stack',
  'Create an empty stack and return its ID. Do not use this just to hold drafts; pass newStackName to submit_drafts instead. ' + colorGuide,
  'newStack',
  true,
  {
    name: createStackSchema.shape.name,
    tabColor: stackColor.optional().describe(colorGuide),
  },
  async (ctx, p) => ({
    summary: 'Create stack “' + p.name + '”',
    run: async () => {
      const { id, name } = await makeStack(ctx.db, ctx.userId, p);
      ctx.done = { icon: 'stack', summary: 'Created the stack ' + name };
      return { id, name };
    },
  }),
);
define(
  'rename_stack',
  'Change a stack’s name while keeping its ID, cards and study schedule.',
  'organize',
  true,
  { stackId: id, name: createStackSchema.shape.name },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    return {
      summary: 'Rename ' + s.name + ' to ' + p.name,
      details: '',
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
        ctx.done = p.name === s.name ? null : { icon: 'stack', summary: 'Renamed ' + s.name + ' to ' + p.name };
        return { name: p.name };
      },
    };
  },
);
define(
  'set_stack_color',
  'Change the color of an existing stack. ' + colorGuide,
  'organize',
  true,
  { stackId: id, tabColor: stackColor },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    return {
      summary: 'Change the color of ' + s.name + ' to ' + p.tabColor,
      details: '',
      state: s,
      stacks: [s.id],
      run: async () => {
        await ctx.db.update(stacks).set({ tabColor: p.tabColor, updatedAt: Date.now() }).where(eq(stacks.id, s.id));
        ctx.done = p.tabColor === s.tabColor ? null : { icon: 'stack', summary: 'Changed the color of ' + s.name };
        return { tabColor: p.tabColor };
      },
    };
  },
);
define(
  'reorder_stacks',
  'Set the library order. Supply every stack ID from list_stacks exactly once.',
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
      details: showList(p.stackIds.map((id) => rows.find((r) => r.id === id)!.name)),
      stacks: p.stackIds,
      state: rows,
      run: async () => {
        for (const [i, s] of p.stackIds.entries())
          await ctx.db
            .update(stacks)
            .set({ sortOrder: rows[i].sortOrder, updatedAt: Date.now() })
            .where(eq(stacks.id, s));
        ctx.done = p.stackIds.every((id, i) => rows[i].id === id) ? null : { icon: 'stack', summary: 'Reordered the stacks' };
        return { updated: rows.length };
      },
    };
  },
);
export const stackCards = (ctx: Context, stackId: string) =>
  ctx.db.select({ front: cards.front, back: cards.back }).from(cards).where(and(eq(cards.stackId, stackId), eq(cards.userId, ctx.userId)));
define(
  'create_cards',
  'Add cards to a stack. With direct saves enabled this saves immediately. For review use submit_drafts. Cards already in the stack are left out and returned in duplicates: tell the user about them.' + cardGuide,
  'create',
  true,
  {
    stackId: id,
    cards: batch,
    allowDuplicates: z.boolean().default(false).describe('Set to true only if the user asks to add the duplicates anyway.'),
  },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    const fresh = p.allowDuplicates ? p.cards : p.cards.filter(createDuplicateFilter(await stackCards(ctx, s.id)));
    return {
      summary: 'Add ' + (fresh.length ? cardCount(fresh.length) : 'no new cards') + ' directly to ' + s.name,
      details: showCards(fresh),
      preview: {
        kind: 'cards',
        action: 'add',
        cards: fresh.map(({ front, back, hint }) => ({ stack: s.name, front, back, hint })),
      },
      stacks: [s.id],
      state: [s, fresh],
      needs: p.allowDuplicates ? [] : ['library'],
      run: async () => {
        const ids = await makeCards(ctx.db, ctx.userId, s.id, fresh);
        if (ids.length) await rememberCards(ctx, ids);
        else ctx.done = null;
        return { ids, duplicates: p.cards.filter((c) => !fresh.includes(c)).map((c) => c.front) };
      },
    };
  },
);
define(
  'edit_cards',
  'Update only the supplied text fields on saved cards and keep their schedules. Use update_drafts for unsaved drafts.' + cardGuide,
  'edit',
  true,
  { cards: z.array(patch.extend({ id })).min(1).max(300) },
  async (ctx, p) => {
    const cardIds = p.cards.map((d) => d.id);
    check(new Set(cardIds).size === cardIds.length, 'Supply each card once, with all its changes together.');
    const rows = await readCards(ctx, cardIds);
    const details = showList(rows.map((r) => showEdit(r, p.cards.find((c) => c.id === r.id)!)), '\n\n');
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
type CardChange = { stackId: string } | { suspended: boolean } | { trash: true };
async function changeCards(ctx: Context, given: string[], change: CardChange): Promise<Operation> {
  const cardIds = [...new Set(given)];
  const rows = await readCards(ctx, cardIds);
  const dest = 'stackId' in change ? await stack(ctx, change.stackId) : null;
  const sourceIds = [...new Set(rows.map((r) => r.stackId))];
  const sources = await ctx.db
    .select({ id: stacks.id, name: stacks.name })
    .from(stacks)
    .where(and(eq(stacks.userId, ctx.userId), inArray(stacks.id, sourceIds)))
    .orderBy(asc(stacks.id));
  const names = new Map(sources.map((s) => [s.id, s.name]));
  const retention = 'trash' in change ? (await settings(ctx.db)).retention : undefined;
  const action = 'trash' in change ? 'trash' : 'suspended' in change ? (change.suspended ? 'pause' : 'resume') : 'move';
  const count = cardCount(rows.length);
  const summary = dest
    ? 'Move ' + count + ' to ' + dest.name
    : 'suspended' in change
      ? (change.suspended ? 'Pause ' : 'Resume ') + count
      : 'Move ' + count + ' to Trash';
  return {
    summary,
    details: showFronts(rows),
    needs: ['library'],
    state: { rows, dest, sources, retention },
    temporaryScope: dest?.id ?? action,
    preview: {
      kind: 'cards',
      action,
      retention,
      destination: dest?.name,
      cards: rows.map((r) => ({
        stack: names.get(r.stackId)!,
        front: r.front || 'Picture card',
        back: r.back || (r.backImageId ? 'Picture' : ''),
        hint: r.hint,
      })),
    },
    stacks: [...rows.map((r) => r.stackId), ...(dest ? [dest.id] : [])],
    run: async () => {
      if ('trash' in change) {
        const eventId = await trashCards(ctx.db, ctx.userId, { ids: cardIds }, ctx.grant.name);
        await rememberTrash(ctx, eventId);
      } else {
        await ctx.db
          .update(cards)
          .set({ ...change, updatedAt: Date.now() })
          .where(inArray(cards.id, cardIds));
        await rememberCards(ctx, cardIds, rows);
      }
      return { updated: rows.length };
    },
  };
}

define(
  'move_cards',
  'Move saved cards to the specified destination stack without changing their schedules.',
  'move',
  true,
  { cardIds: ids, stackId: id },
  (ctx, p) => changeCards(ctx, p.cardIds, { stackId: p.stackId }),
);
define(
  'set_suspension',
  'Set suspended to true to pause cards or false to resume them. Cards stay in their stack.',
  'pause',
  true,
  { cardIds: ids, suspended: z.boolean() },
  (ctx, p) => changeCards(ctx, p.cardIds, { suspended: p.suspended }),
);
define(
  'trash_cards',
  'Move only the selected saved cards to recoverable Trash. Use set_suspension to pause them instead.',
  'trash',
  true,
  { cardIds: ids },
  (ctx, p) => changeCards(ctx, p.cardIds, { trash: true }),
);
define(
  'trash_stack',
  'Move a stack and all its cards to recoverable Trash. Use trash_cards to keep the stack.',
  'trash',
  true,
  { stackId: id },
  async (ctx, p) => {
    const s = await stack(ctx, p.stackId);
    const rows = await ctx.db
      .select()
      .from(cards)
      .where(and(eq(cards.stackId, s.id), eq(cards.userId, ctx.userId)))
      .orderBy(asc(cards.createdAt), asc(cards.id));
    const { retention } = await settings(ctx.db);
    const fronts = rows.map((r) => r.front || 'Picture card');
    return {
      summary: 'Move ' + s.name + ' and ' + cardCount(rows.length) + ' to Trash',
      details: showList(fronts),
      preview: { kind: 'stack', stack: s.name, fronts, retention },
      state: { s, rows, retention },
      needs: ['library'],
      stacks: [s.id],
      run: async () => {
        const eventId = await trashCards(ctx.db, ctx.userId, { stackId: s.id }, ctx.grant.name);
        await rememberTrash(ctx, eventId);
        return { moved: rows.length };
      },
    };
  },
);

export async function accessibleBatch(ctx: Context, batchId: string) {
  const [board] = await ctx.db.select().from(aiBoards).where(batchWhere(ctx.userId, batchId));
  check(
    board && (board.connectionId === ctx.grant.id || ctx.grant.rights.otherDrafts !== 'off'),
    'Draft batch not found.',
    404,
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
/**
 * Drafts that wait in other batches for the same stack. Batches from other sources
 * stay private until the assistant may read them.
 */
async function waitingElsewhere(ctx: Context, batchId: string, stackId: string | null, stackName: string | null) {
  const targetName = stackNameKey(stackName);
  const rows = await ctx.db
    .select({
      front: aiDrafts.front,
      back: aiDrafts.back,
      stackId: aiBoards.stackId,
      newStackName: aiBoards.newStackName,
    })
    .from(aiDrafts)
    .innerJoin(aiBoards, and(eq(aiBoards.userId, aiDrafts.userId), eq(aiBoards.batchId, aiDrafts.batchId)))
    .where(
      and(
        eq(aiBoards.userId, ctx.userId),
        ne(aiBoards.batchId, batchId),
        eq(aiDrafts.off, false),
        ctx.grant.rights.otherDrafts === 'allow' ? undefined : eq(aiBoards.connectionId, ctx.grant.id),
        stackId ? or(eq(aiBoards.stackId, stackId), isNull(aiBoards.stackId)) : isNull(aiBoards.stackId),
      ),
    );
  return rows.filter((r) => sameBatchTarget(r, stackId, targetName));
}
define(
  'submit_drafts',
  'Propose cards for review and return a review link. Every new batch requires either stackId or newStackName, never both. Use the stack name the user gave; if an existing stack fits, ask the user before adding there; if nothing fits or there are no stacks, pick a short, relevant newStackName yourself without asking. Use batchId only to append to your own batch (needs neither stackId nor newStackName). Use create_cards when asked to add cards to a stack without a review request. Drafts already in the stack or batch start switched off and are returned in duplicates: tell the user about them. warnings names drafts that look wrong or also wait in another batch: they are kept, so correct them with update_drafts or tell the user.' + cardGuide,
  'submit',
  true,
  {
    stackId: id.optional(),
    newStackName: createStackSchema.shape.name.optional(),
    title: z.string().trim().max(80).optional(),
    batchId: id.optional(),
    drafts: batch,
  },
  async (ctx, p) => {
    const prior = p.batchId ? await accessibleBatch(ctx, p.batchId) : null;
    check(
      !prior || (prior.board.connectionId === ctx.grant.id && !prior.board.task),
      'Choose an idle batch from this connection.',
    );
    check(!(p.stackId && p.newStackName), 'Provide either stackId or newStackName, not both.');
    if (!prior) {
      check(
        p.stackId || p.newStackName,
        'Provide stackId for an existing stack or newStackName for a new stack. Use the name the user gave, ask if an existing stack fits, or pick a short, relevant name if none fits.',
      );
    }
    let priorStackId: string | null = prior?.board.stackId ?? null;
    let priorNewStackName: string | null = prior?.board.newStackName ?? null;
    if (prior && !priorStackId && priorNewStackName) {
      const matched = await findStackByName(ctx.db, ctx.userId, priorNewStackName);
      if (matched) {
        priorStackId = matched.id;
        priorNewStackName = null;
      }
    }
    let target: string | null = p.stackId ?? priorStackId;
    let newStackName: string | null = p.stackId ? null : priorNewStackName;
    if (p.newStackName) {
      const matched = await findStackByName(ctx.db, ctx.userId, p.newStackName);
      if (matched) {
        target = matched.id;
        newStackName = null;
      } else {
        target = null;
        newStackName = p.newStackName;
      }
    }
    const targetStack = target ? await stack(ctx, target) : null;
    if (prior) {
      const sameStack = priorStackId === target;
      const sameNewName = stackNameKey(priorNewStackName) === stackNameKey(newStackName);
      check(sameStack && sameNewName, 'This batch goes to another stack. To change that, use update_drafts first.');
    }
    const size = prior?.rows.length ?? 0;
    check(
      size + p.drafts.length <= 300 && p.drafts.every((d) => d.front),
      'Include a front for each draft and at most 300 drafts.',
    );
    return {
      summary: 'Submit ' + p.drafts.length + ' drafts for review',
      details: showCards(p.drafts),
      state: prior,
      temporaryScope: prior ? 'batch:' + prior.board.batchId : newStackName ? 'new:' + stackNameKey(newStackName) : undefined,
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
            newStackName,
            source: 'mcp',
            connectionId: grant.id,
            label: grant.name,
            title: p.title || p.drafts[0].front.slice(0, 80),
            updatedAt: now,
          });
        } else
          await db
            .update(aiBoards)
            .set({ stackId: target, newStackName, updatedAt: now, revision: prior.board.revision + 1 })
            .where(batchWhere(userId, batchId));
        const known = target ? await stackCards(ctx, target) : [];
        const fresh = createDuplicateFilter(known, { remembers: false });
        const within = createDuplicateFilter(prior?.rows ?? []);
        const position = Math.max(-1, ...(prior?.rows ?? []).map((r) => r.position)) + 1;
        const rows = p.drafts.map((d, i) => {
          const inStack = !fresh(d);
          return {
            ...d,
            id: randomUUID(),
            userId,
            batchId,
            position: position + i,
            off: inStack || !within(d),
            knownIn: inStack ? target : null,
            hintOn: !!d.hint,
            createdAt: now,
          };
        });
        await db.insert(aiDrafts).values(rows);
        const notWaiting = createDuplicateFilter(
          await waitingElsewhere(ctx, batchId, target, targetStack?.name ?? newStackName),
          { remembers: false },
        );
        ctx.done = {
          icon: 'drafts',
          drafts: true,
          summary: 'Sent ' + (rows.length === 1 ? '1 draft' : rows.length + ' drafts') + ' for ' + (targetStack?.name ?? newStackName ?? 'review'),
          parts: p.title ? [{ label: 'Batch', value: p.title }] : [],
        };
        const warnings = rows.flatMap((r) => {
          const broken = hasBrokenCloze(r.front);
          const problems = [
            broken && 'The front has a {{hidden word}} that is empty or not closed.',
            !broken && !r.back && !hasClozeBlanks(r.front) && 'The back is empty.',
            !notWaiting(r) && 'This card also waits in another draft batch for the same stack.',
          ].filter((problem) => problem !== false);
          return problems.length ? [{ draftId: r.id, front: r.front, problems }] : [];
        });
        return {
          batchId,
          draftIds: rows.map((r) => r.id),
          received: p.drafts.length,
          // What is in the stack stays private until the assistant may read it.
          duplicates:
            grant.rights.library === 'allow' ? rows.filter((r) => r.off).map((r) => r.front) : undefined,
          warnings,
          reviewUrl: ctx.config.origin + '/drafts/' + encodeURIComponent(batchId),
        };
      },
    };
  },
);
define(
  'list_draft_batches',
  'Find this connection’s draft batch IDs. Set includeOthers to include permitted batches from other sources. Use get_draft_batch for contents.',
  'manageDrafts',
  false,
  { ...page, includeOthers: z.boolean().default(false) },
  async (ctx, p) => ({
    summary: p.includeOthers ? 'List batches from all permitted sources' : 'List submitted batches',
    needs: p.includeOthers ? ['otherDrafts'] : [],
    run: async () => {
      const rows = (
        await ctx.db
          .select({
            batchId: aiBoards.batchId,
            title: aiBoards.title,
            stackId: aiBoards.stackId,
            newStackName: aiBoards.newStackName,
            connectionId: aiBoards.connectionId,
          })
          .from(aiBoards)
          .where(eq(aiBoards.userId, ctx.userId))
          .orderBy(desc(aiBoards.updatedAt), asc(aiBoards.batchId))
      ).filter((b) => b.connectionId === ctx.grant.id || p.includeOthers);
      const batches = rows
        .slice(p.offset, p.offset + p.limit)
        .map(({ batchId, title, stackId, newStackName }) => ({ batchId, title, stackId, newStackName }));
      return { batches, ...pagination(p.offset, batches.length, rows.length) };
    },
  }),
);
async function draftOperation(ctx: Context, batchId: string, action: string) {
  const data = await accessibleBatch(ctx, batchId);
  check(!data.board.task, 'Wait for drafting to finish.');
  return { summary: action + ' · ' + data.board.title, details: '', needs: data.needs, stacks: data.stacks, temporaryScope: batchId, state: data };
}

define(
  'get_draft_batch',
  'Read a batch: its drafts with their current IDs and revisions, which sides have an image, and the stack it goes to. Use update_drafts to edit.',
  'manageDrafts',
  false,
  { batchId: id },
  async (ctx, p) => {
    const op = await draftOperation(ctx, p.batchId, 'Read drafts');
    return {
      ...op,
      run: async () => ({
        title: op.state.board.title,
        stackId: op.state.board.stackId,
        newStackName: op.state.board.newStackName,
        drafts: op.state.rows.map(({ id, front, back, hint, revision, off, frontImageId, backImageId }) => ({
          id,
          front,
          back,
          hint,
          revision,
          frontImage: !!frontImageId,
          backImage: !!backImageId,
          off: ctx.grant.rights.library === 'allow' ? off : undefined,
        })),
      }),
    };
  },
);

define(
  'discard_batch',
  'Move an entire draft batch to Trash. To exclude individual drafts, use update_drafts with off set to true.',
  'manageDrafts',
  true,
  { batchId: id },
  async (ctx, p) => ({
    ...(await draftOperation(ctx, p.batchId, 'Discard drafts')),
    run: async () => {
      const eventId = await trashBatch(ctx.db, ctx.userId, p.batchId, ctx.grant.name);
      if (eventId) await rememberTrash(ctx, eventId);
      else ctx.done = null;
      return { discarded: true };
    },
  }),
);

define(
  'update_drafts',
  'Edit drafts without publishing them. Use IDs and revisions from get_draft_batch. Set off to true to exclude a draft or false to include it. To send the whole batch to another stack, supply stackId, or newStackName for a new stack. Drafts that the new stack has already are switched off and returned in duplicates.' + cardGuide,
  'manageDrafts',
  true,
  {
    batchId: id,
    changes: z
      .array(patch.extend({ id, revision: z.number().int(), off: z.boolean().optional() }))
      .max(300)
      .default([]),
    stackId: id.optional(),
    newStackName: createStackSchema.shape.name.optional(),
  },
  async (ctx, p) => {
    const moves = !!(p.stackId || p.newStackName);
    check(p.changes.length || moves, 'Supply changes, or a stack for the batch.');
    check(!(p.stackId && p.newStackName), 'Provide either stackId or newStackName, not both.');
    const op = await draftOperation(ctx, p.batchId, 'Edit drafts');
    const { board, rows } = op.state;
    // A name that is in use means that stack, as in submit_drafts.
    const dest = p.stackId
      ? await stack(ctx, p.stackId)
      : p.newStackName ? await findStackByName(ctx.db, ctx.userId, p.newStackName) : undefined;
    const destName = dest?.name ?? p.newStackName;
    const show = (known: (r: (typeof rows)[number]) => boolean) =>
      showList(
        p.changes.flatMap((change) => {
          const row = rows.find((r) => r.id === change.id);
          return row ? [showEdit(known(row) ? row : null, change)] : [];
        }),
        '\n\n',
      );
    check(new Set(p.changes.map((d) => d.id)).size === p.changes.length, 'Supply distinct draft changes.');
    return {
      ...op,
      summary: moves
        ? (p.changes.length ? 'Edit drafts and send them to ' : 'Send drafts to ') + destName + ' · ' + board.title
        : op.summary,
      details: show(() => true),
      // The first revision is what this assistant sent. Later text can be the user's own.
      formDetails: show((r) => r.revision === 1 && !op.needs.length),
      state: [op.state, dest],
      stacks: dest ? [...op.stacks, dest.id] : op.stacks,
      temporaryScope: moves && !dest ? digest([p.batchId, stackNameKey(p.newStackName)]) : op.temporaryScope,
      run: async () => {
        for (const { id, revision, ...d } of p.changes) {
          const draft = rows.find((r) => r.id === id && r.revision === revision);
          check(draft, 'Draft changed.', 409);
          check(d.front !== '' || draft.frontImageId, 'Add a front or a picture.');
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
        ctx.done = { icon: 'drafts', drafts: true, summary: moves ? 'Sent the drafts “' + board.title + '” to ' + destName : 'Edited the drafts “' + board.title + '”' };
        if (!moves) return { updated: p.changes.length };
        await ctx.boards
          .forBatch(p.batchId)
          .choose(ctx.userId, { stackId: dest?.id ?? null, newStackName: dest ? null : p.newStackName });
        const inStack = (await accessibleBatch(ctx, p.batchId)).rows.filter((r) => r.off && r.knownIn);
        return {
          updated: p.changes.length,
          stackId: dest?.id ?? null,
          newStackName: dest ? null : p.newStackName,
          duplicates: ctx.grant.rights.library === 'allow' ? inStack.map((r) => r.front) : undefined,
        };
      },
    };
  },
);
