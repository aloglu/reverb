import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { cardTypeOf } from '@reverb/shared';
import { createCardSchema, createStackSchema } from '@reverb/shared/schemas';
import { pickUniqueSlug, slugifyStackName, type ReverbDb } from '../db/client.js';
import {
  aiBoards,
  aiDrafts,
  cards,
  librarySettings,
  mcpRecords,
  media,
  receipts,
  retainedMedia,
  reviewLogs,
  stacks,
  studyPresets,
  trash,
} from '../db/schema.js';
import { createInitialFsrsFields } from './fsrs.js';
import { foldCase } from './duplicates.js';
import { createHash, randomUUID } from 'node:crypto';

export const DAY = 86_400_000;
export class LibraryError extends Error {
  constructor(
    message: string,
    public status: 400 | 401 | 403 | 404 | 409 | 429 = 400,
  ) {
    super(message);
  }
}

export function check(value: unknown, message: string, status: 400 | 401 | 403 | 404 | 409 | 429 = 400): asserts value {
  if (!value) throw new LibraryError(message, status);
}
export function digest(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/** Use within the caller's transaction. Store the result alongside the change. */
export async function once<T>(
  db: ReverbDb,
  userId: string,
  id: string,
  input: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const hash = digest(input);
  const [row] = await db
    .select()
    .from(receipts)
    .where(and(eq(receipts.userId, userId), eq(receipts.id, id)));
  if (row) {
    const saved = JSON.parse(row.result);
    check(saved.hash === hash, 'This request was already used for a different change.', 409);
    return saved.value;
  }
  const value = await work();
  await db
    .insert(receipts)
    .values({ id, userId, result: JSON.stringify({ hash, value }), expiresAt: Date.now() + DAY });
  return value;
}

export async function ownedStack(db: ReverbDb, userId: string, id: string) {
  const [s] = await db
    .select()
    .from(stacks)
    .where(and(eq(stacks.userId, userId), eq(stacks.id, id)));
  check(s, 'Choose an available stack.', 404);
  return s;
}

/** Strict case-folded key for matching stack names (keeps ı and i apart). */
export function stackNameKey(name: string | null | undefined): string {
  return name ? foldCase(name.trim()) : '';
}

/** True when another batch row targets the same stack (by ID, or by folded name while unresolved). */
export function sameBatchTarget(
  row: { stackId: string | null; newStackName: string | null },
  stackId: string | null,
  targetName: string,
): boolean {
  if (stackId && row.stackId === stackId) return true;
  return !row.stackId && !!targetName && stackNameKey(row.newStackName) === targetName;
}

/** Find an existing stack owned by the user matching `name` (ignoring case and surrounding spaces). */
export async function findStackByName(db: ReverbDb, userId: string, name: string) {
  const needle = stackNameKey(name);
  if (!needle) return undefined;
  const rows = await db
    .select()
    .from(stacks)
    .where(eq(stacks.userId, userId))
    .orderBy(asc(stacks.sortOrder), asc(stacks.id));
  return rows.find((s) => stackNameKey(s.name) === needle);
}
export async function makeStack(db: ReverbDb, userId: string, input: unknown) {
  const data = createStackSchema.parse(input);
  const others = await db.select({ slug: stacks.slug }).from(stacks).where(eq(stacks.userId, userId));
  const slug = pickUniqueSlug(slugifyStackName(data.name), new Set(others.map((s) => s.slug)));
  const now = Date.now();
  const [stack] = await db
    .insert(stacks)
    .values({
      id: 'stk_' + randomUUID(),
      userId,
      name: data.name,
      slug,
      tabColor: data.tabColor ?? 'accent',
      sortOrder: others.length,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return stack;
}
type Images = { frontImageId?: string | null; backImageId?: string | null };
export const imagesOf = (items: Images[]) => [
  ...new Set(items.flatMap((d) => [d.frontImageId, d.backImageId]).filter((id): id is string => !!id)),
];
export async function checkImages(db: ReverbDb, userId: string, items: Images[]) {
  const ids = imagesOf(items);
  if (ids.length)
    check(
      (
        await db
          .select({ id: media.id })
          .from(media)
          .where(and(eq(media.userId, userId), inArray(media.id, ids)))
      ).length === ids.length,
      'Attached image not found.',
    );
}
export async function makeCards(db: ReverbDb, userId: string, stackId: string, items: object[]) {
  await ownedStack(db, userId, stackId);
  const now = Date.now();
  const rows = items.map((item) => {
    const d = createCardSchema.parse({ ...item, stackId });
    check(d.front || d.frontImageId, 'A card needs text or an image on its front.');
    return {
      ...d,
      id: 'crd_' + randomUUID(),
      userId,
      cardType: cardTypeOf(d.front),
      ...createInitialFsrsFields(now),
      createdAt: now,
      updatedAt: now,
    };
  });
  await checkImages(db, userId, rows);
  for (let i = 0; i < rows.length; i += 200) await db.insert(cards).values(rows.slice(i, i + 200));
  return rows.map((d) => d.id);
}

export const batchWhere = (userId: string, id: string) => and(eq(aiBoards.userId, userId), eq(aiBoards.batchId, id));
export const itemsWhere = (userId: string, id: string) => and(eq(aiDrafts.userId, userId), eq(aiDrafts.batchId, id));
export async function settings(db: ReverbDb) {
  return (await db.select().from(librarySettings).where(eq(librarySettings.id, 1)))[0];
}
export async function batchRoom(db: ReverbDb, userId: string) {
  const limit = (await settings(db)).maxBatches;
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(aiBoards)
    .where(eq(aiBoards.userId, userId));
  check(row.n < limit, 'Finish or discard a draft batch to make room.', 409);
}

type Card = typeof cards.$inferSelect;
export type Snapshot = {
  stack?: typeof stacks.$inferSelect;
  cards: Card[];
  links?: { id: string; cardId: string | null }[];
  board?: typeof aiBoards.$inferSelect;
  drafts?: (typeof aiDrafts.$inferSelect)[];
};
export async function retain(db: ReverbDb, eventId: string, items: Images[]) {
  const refs = imagesOf(items).map((mediaId) => ({ mediaId, eventId }));
  for (let i = 0; i < refs.length; i += 500)
    await db
      .insert(retainedMedia)
      .values(refs.slice(i, i + 500))
      .onConflictDoNothing();
}

// A snapshot isolates deleted material from every live query, including the scheduler.
// Keep only review IDs. History cleared by the user must never reappear on restore.
async function archive(db: ReverbDb, userId: string, data: Snapshot, label: string, actor: string) {
  const id = 'bin_' + randomUUID();
  const createdAt = Date.now();
  const expiresAt = createdAt + (await settings(db)).retention * DAY;
  await db.insert(trash).values({
    id,
    userId,
    kind: data.stack ? 'stack' : data.board ? 'drafts' : 'cards',
    label,
    actor,
    createdAt,
    expiresAt,
    payload: JSON.stringify(data),
  });
  await retain(db, id, data.drafts ?? data.cards);
  return id;
}
export async function trashCards(
  db: ReverbDb,
  userId: string,
  selection: { stackId: string } | { ids: string[] },
  actor = 'You',
) {
  const stack = 'stackId' in selection ? await ownedStack(db, userId, selection.stackId) : undefined;
  const filter = and(
    eq(cards.userId, userId),
    'ids' in selection ? inArray(cards.id, selection.ids) : eq(cards.stackId, selection.stackId),
  );
  const rows = await db.select().from(cards).where(filter);
  check(stack || rows.length, 'These cards are no longer available.', 404);
  // The card has left the library. An earlier edit can no longer be
  // undone in place. Drop its old text and release any old images now.
  const ids = new Set(rows.map((r) => r.id));
  const history = await db
    .select({ id: mcpRecords.id, value: mcpRecords.value })
    .from(mcpRecords)
    .where(
      and(eq(mcpRecords.kind, 'activity'), eq(mcpRecords.userId, userId), sql`json_extract(value,'$.undoable')=1`),
    );
  for (const entry of history) {
    const value = JSON.parse(entry.value);
    const undo = value.undo;
    if (!undo || !(undo.ids?.some((i: string) => ids.has(i)) || ids.has(undo.cardId))) continue;
    delete value.undo;
    value.undoable = false;
    await db
      .update(mcpRecords)
      .set({ value: JSON.stringify(value) })
      .where(and(eq(mcpRecords.kind, 'activity'), eq(mcpRecords.id, entry.id)));
    await db.delete(retainedMedia).where(eq(retainedMedia.eventId, entry.id));
  }
  const links = await db
    .select({ id: reviewLogs.id, cardId: reviewLogs.cardId })
    .from(reviewLogs)
    .where(
      and(
        eq(reviewLogs.userId, userId),
        inArray(reviewLogs.cardId, db.select({ id: cards.id }).from(cards).where(filter)),
      ),
    );
  const label =
    stack?.name ?? (rows.length === 1 ? rows[0].front.slice(0, 100) || 'Picture card' : rows.length + ' cards');
  const id = await archive(db, userId, { stack, cards: rows, links }, label, actor);
  if (stack) await db.delete(stacks).where(eq(stacks.id, stack.id));
  else await db.delete(cards).where(filter);
  return id;
}
export async function trashBatch(db: ReverbDb, userId: string, id: string, actor = 'You') {
  const [board] = await db.select().from(aiBoards).where(batchWhere(userId, id));
  if (!board) return null;
  const drafts = await db.select().from(aiDrafts).where(itemsWhere(userId, id));
  const event =
    board.notes || drafts.length
      ? await archive(
          db,
          userId,
          { board: { ...board, task: null, taskDraftId: null }, drafts, cards: [] },
          board.title || board.notes.slice(0, 80) || drafts[0]?.front.slice(0, 80) || 'Drafts',
          actor,
        )
      : null;
  await db.delete(aiDrafts).where(itemsWhere(userId, id));
  await db.delete(aiBoards).where(batchWhere(userId, id));
  return event;
}
async function unlinkUndo(db: ReverbDb, userId: string, id: string) {
  await db
    .update(mcpRecords)
    .set({ value: sql`json_remove(json_set(value,'$.undoable',json('false')),'$.undo')` })
    .where(
      and(
        eq(mcpRecords.kind, 'activity'),
        eq(mcpRecords.userId, userId),
        sql`json_extract(value,'$.undo.eventId')=${id}`,
      ),
    );
}
export async function removeEvent(db: ReverbDb, userId: string, id: string) {
  await unlinkUndo(db, userId, id);
  const removed = await db
    .delete(trash)
    .where(and(eq(trash.id, id), eq(trash.userId, userId)))
    .returning({ id: trash.id });
  if (removed.length) await db.delete(retainedMedia).where(eq(retainedMedia.eventId, id));
}
export function describeTrash({ payload, userId, ...event }: typeof trash.$inferSelect, detail = false) {
  const data: Snapshot = JSON.parse(payload);
  return {
    ...event,
    count: data.drafts?.length ?? data.cards.length,
    items: detail ? data.cards.map((c) => ({ id: c.id, front: c.front, stackId: c.stackId })) : undefined,
  };
}
export async function removeSelected(db: ReverbDb, userId: string, id: string, ids: string[]) {
  const [event] = await db
    .select()
    .from(trash)
    .where(and(eq(trash.id, id), eq(trash.userId, userId)));
  check(event, 'This item is no longer in Trash.', 404);
  const data: Snapshot = JSON.parse(event.payload);
  const remove = new Set(ids);
  const kept = data.cards.filter((c) => !remove.has(c.id));
  check(!data.board && data.cards.length - kept.length === remove.size, 'These cards changed. Reopen Trash.', 409);
  if (!kept.length && !data.stack) return removeEvent(db, userId, id);
  await saveRemaining(db, userId, id, data, kept, remove);
}
async function saveRemaining(
  db: ReverbDb,
  userId: string,
  id: string,
  data: Snapshot,
  kept: Card[],
  removed: Set<string>,
) {
  data.cards = kept;
  data.links = data.links?.filter((l) => !removed.has(l.cardId!));
  const label =
    data.stack?.name ?? (kept.length === 1 ? kept[0].front.slice(0, 100) || 'Picture card' : kept.length + ' cards');
  await db
    .update(trash)
    .set({ payload: JSON.stringify(data), label })
    .where(and(eq(trash.userId, userId), eq(trash.id, id)));
  await db.delete(retainedMedia).where(eq(retainedMedia.eventId, id));
  await retain(db, id, kept);
  await unlinkUndo(db, userId, id);
}
export async function restoreEvent(
  db: ReverbDb,
  userId: string,
  id: string,
  options: { ids?: string[]; stackId?: string; name?: string } = {},
) {
  const [event] = await db
    .select()
    .from(trash)
    .where(and(eq(trash.id, id), eq(trash.userId, userId), gt(trash.expiresAt, Date.now())));
  check(event, 'This item is no longer in Trash.', 404);
  const data: Snapshot = JSON.parse(event.payload);
  const now = Date.now();
  check(
    (!data.stack || data.stack.userId === userId) &&
      (!data.board || data.board.userId === userId) &&
      data.cards.every((c) => c.userId === userId) &&
      (!data.drafts || data.drafts.every((d) => d.userId === userId)),
    'This item is unavailable.',
    403,
  );
  if (data.board) {
    await batchRoom(db, userId);
    const batchId = randomUUID();
    await db.insert(aiBoards).values({ ...data.board, batchId, updatedAt: now });
    const rows = data.drafts ?? [];
    if (rows.length) await db.insert(aiDrafts).values(rows.map((r) => ({ ...r, batchId })));
    await removeEvent(db, userId, id);
    return { batchId };
  }
  const requested = options.ids ? new Set(options.ids) : null;
  const rows = data.cards.filter((c) => !requested || requested.has(c.id));
  if (requested) check(requested.size && rows.length === requested.size, 'Some cards were already restored.', 409);
  const active = await db.select().from(stacks).where(eq(stacks.userId, userId));
  if (options.stackId) await ownedStack(db, userId, options.stackId);
  let name: string | undefined;
  if (data.stack && !requested) {
    const st = data.stack;
    // Both Trash and Undo use the names that are current in this transaction.
    const taken = new Set(active.map((s) => s.name));
    const base = options.name || st.name;
    name = base;
    for (let i = 2; taken.has(name); i++) {
      const suffix = ' (' + i + ')';
      name = base.slice(0, 80 - suffix.length) + suffix;
    }
    const preset =
      st.presetId &&
      (
        await db
          .select()
          .from(studyPresets)
          .where(and(eq(studyPresets.id, st.presetId), eq(studyPresets.userId, userId)))
      )[0];
    const slug = pickUniqueSlug(slugifyStackName(name), new Set(active.map((s) => s.slug)));
    await db.insert(stacks).values({ ...st, name, slug, presetId: preset ? preset.id : null, updatedAt: now });
    active.push(st);
  }
  const restored = new Set(rows.map((c) => c.id));
  const available = new Set(active.map((s) => s.id));
  for (const row of rows) {
    if (options.stackId && (!data.stack || requested)) row.stackId = options.stackId;
    check(available.has(row.stackId), 'Choose a destination stack to restore these cards.', 409);
    row.updatedAt = now;
  }
  for (let i = 0; i < rows.length; i += 200) await db.insert(cards).values(rows.slice(i, i + 200));
  for (const log of data.links ?? [])
    if (log.cardId && restored.has(log.cardId)) {
      await db
        .update(reviewLogs)
        .set({ cardId: log.cardId })
        .where(and(eq(reviewLogs.userId, userId), eq(reviewLogs.id, log.id)));
    }
  const kept = data.cards.filter((c) => !restored.has(c.id));
  if (requested && (kept.length || data.stack)) await saveRemaining(db, userId, id, data, kept, restored);
  else await removeEvent(db, userId, id);
  return { restored: rows.length, name };
}
