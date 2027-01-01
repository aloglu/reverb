import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, gte, inArray, sql } from 'drizzle-orm';
import { clozePlainText, type Activity, type ActivityIcon, type ActivityPart, type Connection } from '@reverb/shared';
import { cards, mcpRecords, retainedMedia, reviewLogs, stacks, trash } from '../db/schema.js';
import type { ReverbDb } from '../db/client.js';
import { put } from '../mcp/store.js';
import { DAY, digest, retain, type Snapshot } from './library.js';
import { answerStackId } from './studyPlan.js';

/**
 * History: what changed in the library in the last 30 days, and who did it.
 * Changes of members and assistants are records of kind "activity". Study
 * sessions are not stored: they come from the answers in review_logs.
 * Write a change in the same transaction as the change itself.
 */
export const KEEP_DAYS = 30;
/** Changes that save on their own, such as typing, join the last line for this long. */
const JOIN_MS = 10 * 60_000;
/** Answers with a longer pause between them are two sessions. */
const SESSION_GAP_MS = 30 * 60_000;
const MAX_LINES = 1000;
const MAX_TEXT = 600;

type Row = typeof cards.$inferSelect;
const CONTENT = ['stackId', 'front', 'back', 'cardType', 'hint', 'suspended', 'frontImageId', 'backImageId'] as const;
type Field = (typeof CONTENT)[number];

export type Undo =
  | { type: 'restore'; eventId: string }
  /**
   * `before` has only the fields that changed, and is empty for new cards.
   * `after` is the digest of those fields. Records from before 0.7 have no
   * `fields`: there, `before` has whole rows and `after` is their digest.
   */
  | { type: 'cards'; before: (Pick<Row, 'id'> & Partial<Row>)[]; ids: string[]; fields?: Field[]; after: string }
  | { type: 'review'; reviewLogId: string; cardId: string; after: string };

export interface Change {
  icon: ActivityIcon;
  summary: string;
  parts?: ActivityPart[];
  /** The cards or drafts whose text is in `summary` or `parts`, and the summary without that text. */
  cards?: string[];
  plain?: string;
  /** The change is about drafts that wait in Drafts. */
  drafts?: boolean;
}
type Value = { label: string; before: string; after: string };
export type Entry = Omit<Activity, 'undone' | 'icon' | 'parts'> & {
  // Records from before 0.7 have neither.
  icon?: ActivityIcon;
  parts?: ActivityPart[];
  outcome: string;
  userId: string;
  revision: number;
  undo?: Undo;
  /** The answer of an assistant. History shows it as part of a study session. */
  reviewLogId?: string;
  cards?: string[];
  plain?: string;
  drafts?: boolean;
  /** What a settings change is about, so that the next one can join it. */
  target?: string;
  values?: Value[];
};

const isActivity = eq(mcpRecords.kind, 'activity');
/** The cut never goes through the middle of an emoji. */
const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…' : text;
const cardName = (front: string) => clip(clozePlainText(front, (word) => word).replace(/\s+/g, ' ').trim(), 60);
const cardCount = (n: number) => (n === 1 ? '1 card' : n.toLocaleString('en-US') + ' cards');
type Front = { id: string; front: string };
const MAX_NAMES = 10;
const idsShown = (rows: Front[]) => rows.slice(0, MAX_NAMES).map((r) => r.id);
const named = (rows: Front[]) =>
  rows.length !== 1 ? cardCount(rows.length) : rows[0].front ? '“' + cardName(rows[0].front) + '”' : 'a picture card';
/** The names of more than one card: "a, b, c and 9 more". */
function cardsPart(rows: Front[]): ActivityPart[] {
  if (rows.length < 2) return [];
  const shown = rows.slice(0, MAX_NAMES).map((r) => cardName(r.front) || 'Picture card');
  const more = rows.length - shown.length;
  return [{ label: 'Cards', value: shown.join(', ') + (more ? ' and ' + more.toLocaleString('en-US') + ' more' : '') }];
}
/** One change reads as "Before" and "After". With more, each line says what it is. */
const valueParts = (values: Value[]): ActivityPart[] =>
  values.length === 1
    ? [{ label: 'Before', value: clip(values[0].before, MAX_TEXT) }, { label: 'After', value: clip(values[0].after, MAX_TEXT) }]
    : values.flatMap((v) => [
        { label: v.label + ' before', value: clip(v.before, MAX_TEXT) },
        { label: v.label + ' after', value: clip(v.after, MAX_TEXT) },
      ]);

const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const contentDigest = (rows: Row[], fields: readonly Field[]) => digest(byId(rows).map((r) => [r.id, ...fields.map((f) => r[f])]));
function changedFields(before: Row[], after: Row[]): Field[] {
  const old = new Map(before.map((r) => [r.id, r]));
  return CONTENT.filter((f) => after.some((r) => old.has(r.id) && old.get(r.id)![f] !== r[f]));
}
/** How to take a change to cards back. New cards have no `before`. */
export function cardsUndo(before: Row[], after: Row[]): Undo | undefined {
  const fields = before.length ? changedFields(before, after) : [...CONTENT];
  if (!fields.length) return undefined;
  return {
    type: 'cards',
    ids: after.map((r) => r.id),
    fields,
    before: before.map((r) => ({ id: r.id, ...Object.fromEntries(fields.map((f) => [f, r[f]])) })),
    after: contentDigest(after, fields),
  };
}
/** True while the cards still have what the change gave them. Answers and other fields do not matter. */
export const undoHolds = (undo: Extract<Undo, { type: 'cards' }>, rows: Row[]) =>
  rows.length === undo.ids.length &&
  (undo.fields ? contentDigest(rows, undo.fields) : digest(byId(rows))) === undo.after;

/** True while undoing the change leaves every card with front text or a front image. */
export function undoKeepsFront(undo: Extract<Undo, { type: 'cards' }>, rows: Row[]) {
  const current = new Map(rows.map((r) => [r.id, r]));
  return undo.before.every((old) => {
    const row = current.get(old.id);
    if (!row) return false;
    const front = old.front !== undefined ? old.front : row.front;
    const image = old.frontImageId !== undefined ? old.frontImageId : row.frontImageId;
    return !!(front.trim() || image);
  });
}

async function stackNames(db: ReverbDb, userId: string) {
  const rows = await db.select({ id: stacks.id, name: stacks.name }).from(stacks).where(eq(stacks.userId, userId));
  return new Map(rows.map((s) => [s.id, s.name]));
}
function textValues(before: Row, after: Row, names: Map<string, string>): Value[] {
  const image = (old: string | null, now: string | null, id: string | null) => (id ? (old && id === now ? 'New image' : 'Image') : 'No image');
  const show = (row: Row, field: Field) =>
    field === 'stackId' ? (names.get(row.stackId) ?? 'Deleted stack')
    : field === 'suspended' ? (row.suspended ? 'Yes' : 'No')
    : field === 'frontImageId' || field === 'backImageId' ? image(before[field], after[field], row[field])
    : String(row[field]) || 'Empty';
  const labels: Partial<Record<Field, string>> = {
    front: 'Front', back: 'Back', hint: 'Hint', frontImageId: 'Front image', backImageId: 'Back image', stackId: 'Stack', suspended: 'Paused',
  };
  return changedFields([before], [after]).flatMap((f) => (labels[f] ? [{ label: labels[f], before: show(before, f), after: show(after, f) }] : []));
}

/** What happened to these cards, in words. Null if nothing did. */
export async function describeCards(db: ReverbDb, userId: string, before: Row[], after: Row[]): Promise<Change | null> {
  if (!after.length) return null;
  const names = await stackNames(db, userId);
  const only = (rows: Row[]) => {
    const ids = new Set(rows.map((r) => r.stackId));
    return ids.size === 1 ? names.get(rows[0].stackId) : undefined;
  };
  const here = only(after);
  const inStack = (word: string) => (here ? ' ' + word + ' ' + here : '');
  const count = cardCount(after.length);
  const shown = idsShown(after);
  if (!before.length)
    return {
      icon: 'add',
      summary: 'Added ' + named(after) + inStack('to'),
      plain: 'Added ' + count + inStack('to'),
      cards: shown,
      parts: after.length === 1 && after[0].back ? [{ label: 'Back', value: clip(after[0].back, MAX_TEXT) }] : cardsPart(after),
    };
  const fields = changedFields(before, after);
  if (!fields.length) return null;
  if (fields.length === 1 && fields[0] === 'stackId') {
    const from = [...new Set(before.map((r) => names.get(r.stackId) ?? 'Deleted stack'))];
    return {
      icon: 'move',
      summary: 'Moved ' + named(after) + inStack('to'),
      plain: 'Moved ' + count + inStack('to'),
      cards: shown,
      parts: [{ label: 'From', value: from.join(', ') }, { label: 'To', value: here ?? 'Other stacks' }, ...cardsPart(after)],
    };
  }
  if (fields.length === 1 && fields[0] === 'suspended') {
    const paused = after[0].suspended;
    const say = (what: string) => (paused ? 'Paused ' : 'Resumed ') + what + inStack('in');
    return { icon: paused ? 'pause' : 'resume', summary: say(named(after)), plain: say(count), cards: shown, parts: cardsPart(after) };
  }
  const old = new Map(before.map((r) => [r.id, r]));
  const where = after.length > 1 ? inStack('in') : '';
  const summary = 'Edited ' + named(after) + where;
  const plain = 'Edited ' + count + where;
  const icon = fields.every((f) => f === 'frontImageId' || f === 'backImageId') ? 'image' : 'edit';
  if (after.length === 1) return { icon, summary, plain, cards: shown, parts: valueParts(textValues(before[0], after[0], names)) };
  const edited = after.filter((r) => changedFields([old.get(r.id)!], [r]).length);
  const parts = edited.slice(0, MAX_NAMES).map((r) => ({
    label: cardName(old.get(r.id)!.front) || 'Picture card',
    value: textValues(old.get(r.id)!, r, names).map((v) => clip(v.before, 200) + ' → ' + clip(v.after, 200)).join('\n'),
  }));
  if (edited.length > parts.length) parts.push({ label: 'More', value: cardCount(edited.length - parts.length) });
  return { icon, summary, plain, cards: idsShown(edited), parts };
}

/** The name of a deleted item in Trash, and its cards. */
function describeItem(data: Snapshot, label: string, rows: Front[], whole = true) {
  if (data.board) return { what: 'the drafts “' + clip(label, 80) + '”', plain: 'drafts', drafts: true, parts: cardsPart(rows) };
  if (data.stack && whole)
    return { what: 'the stack ' + data.stack.name, plain: 'the stack ' + data.stack.name, drafts: false, parts: rows.length === 1 ? [{ label: 'Card', value: cardName(rows[0].front) || 'Picture card' }] : cardsPart(rows) };
  return { what: named(rows), plain: cardCount(rows.length), drafts: false, parts: cardsPart(rows) };
}
async function trashItem(db: ReverbDb, userId: string, eventId: string) {
  const [row] = await db.select().from(trash).where(and(eq(trash.id, eventId), eq(trash.userId, userId)));
  if (!row) return null;
  const data: Snapshot = JSON.parse(row.payload);
  return { data, label: row.label, rows: data.board ? (data.drafts ?? []) : data.cards };
}
export async function describeTrashed(db: ReverbDb, userId: string, eventId: string): Promise<Change | null> {
  const item = await trashItem(db, userId, eventId);
  if (!item) return null;
  const { what, plain, drafts, parts } = describeItem(item.data, item.label, item.rows);
  const from = new Set(item.data.cards.map((c) => c.stackId));
  const name = !item.data.stack && from.size === 1 ? (await stackNames(db, userId)).get([...from][0]) : undefined;
  const place = name ? ' from ' + name : '';
  return { icon: 'trash', summary: 'Deleted ' + what + place, plain: 'Deleted ' + plain + place, drafts, cards: idsShown(item.rows), parts };
}
/** Call it before the change: the item is gone from Trash after. */
export async function describeTrashItem(
  db: ReverbDb,
  userId: string,
  eventId: string,
  action: 'restore' | 'remove',
  options: { ids?: string[]; stackId?: string } = {},
): Promise<Change | null> {
  const item = await trashItem(db, userId, eventId);
  if (!item) return null;
  const chosen = options.ids && new Set(options.ids);
  const rows = chosen ? item.data.cards.filter((c) => chosen.has(c.id)) : item.rows;
  const { what, plain, drafts, parts } = describeItem(item.data, item.label, rows, !chosen);
  // The text of cards that are deleted for good does not stay behind.
  if (action === 'remove') return { icon: 'trash', summary: 'Permanently deleted ' + plain };
  const to = options.stackId ? (await stackNames(db, userId)).get(options.stackId) : undefined;
  const place = to ? ' to ' + to : '';
  return { icon: 'restore', summary: 'Restored ' + what + place, plain: 'Restored ' + plain + place, drafts, cards: idsShown(rows), parts };
}

type Actor = { id: string; name: string; revision: number };
const YOU: Actor = { id: '', name: 'You', revision: 0 };
export async function record(
  db: ReverbDb,
  userId: string,
  change: Change,
  extra: Partial<Pick<Entry, 'id' | 'undo' | 'reviewLogId' | 'target' | 'values'>> = {},
  actor = YOU,
): Promise<string> {
  const time = Date.now();
  const entry: Entry = {
    id: randomUUID(),
    time,
    connectionId: actor.id,
    name: actor.name,
    revision: actor.revision,
    userId,
    summary: clip(change.summary, 250),
    icon: change.icon,
    parts: change.parts ?? [],
    cards: change.cards,
    plain: change.plain && clip(change.plain, 250),
    drafts: change.drafts || undefined,
    outcome: 'Completed',
    undoable: !!extra.undo,
    ...extra,
  };
  await put(db, 'activity', entry.id, entry, userId, actor.id, time + KEEP_DAYS * DAY);
  await db.delete(retainedMedia).where(eq(retainedMedia.eventId, entry.id));
  if (extra.undo?.type === 'cards') await retain(db, entry.id, extra.undo.before);
  return entry.id;
}
export async function markUndone(db: ReverbDb, id: string) {
  await db
    .update(mcpRecords)
    .set({ value: sql`json_remove(json_set(value,'$.undoable',json('false'),'$.outcome','Undone'),'$.undo')` })
    .where(and(isActivity, eq(mcpRecords.id, id)));
  await db.delete(retainedMedia).where(eq(retainedMedia.eventId, id));
}

/** The member's own changes of the last minutes, newest first. */
async function recentOwn(db: ReverbDb, userId: string): Promise<Entry[]> {
  const rows = await db
    .select({ value: mcpRecords.value })
    .from(mcpRecords)
    .where(
      and(
        isActivity,
        eq(mcpRecords.userId, userId),
        eq(mcpRecords.connectionId, ''),
        gt(mcpRecords.expiresAt, Date.now() + KEEP_DAYS * DAY - JOIN_MS),
      ),
    )
    .orderBy(sql`expires_at DESC, rowid DESC`)
    .limit(20);
  return rows.map((r) => JSON.parse(r.value)).filter((e: Entry) => e.outcome !== 'Undone');
}
const readRows = async (db: ReverbDb, userId: string, ids: string[]) =>
  db.select().from(cards).where(and(eq(cards.userId, userId), inArray(cards.id, ids))).orderBy(asc(cards.id));
const isText = (undo: { fields?: Field[] }) => !!undo.fields?.every((f) => f !== 'stackId' && f !== 'suspended');

/**
 * The member changed these cards, or made them if `before` is empty. Typing in
 * one card and adding one card after another stay one line each. A change that
 * puts everything back, such as Undo in a message, marks the last line as undone.
 */
export async function recordCards(db: ReverbDb, userId: string, before: Row[], ids: string[], options: { imported?: boolean } = {}) {
  const after = await readRows(db, userId, ids);
  const recent = options.imported ? [] : await recentOwn(db, userId);
  const touched = new Set(ids);
  if (!before.length) {
    const last = recent[0];
    const undo = last?.undo;
    if (after.length === 1 && last?.icon === 'add' && undo?.type === 'cards' && !undo.before.length && undo.ids.length < 300) {
      const earlier = await readRows(db, userId, undo.ids);
      if (undoHolds(undo, earlier) && earlier.every((r) => r.stackId === after[0].stackId)) {
        // In the order of adding: ids are random.
        const order = new Map([...undo.ids, ids[0]].map((id, i) => [id, i]));
        const all = [...earlier, ...after].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
        await record(db, userId, (await describeCards(db, userId, [], all))!, { id: last.id, undo: cardsUndo([], all) });
        return;
      }
    }
    const order = new Map(ids.map((id, i) => [id, i]));
    after.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  } else {
    const last = recent.find((e) => e.undo?.type === 'cards' && e.undo.ids.some((id) => touched.has(id)));
    const undo = last?.undo;
    if (last && undo?.type === 'cards' && undo.fields && undo.before.length && undo.ids.length === ids.length && undoHolds(undo, before)) {
      const old = new Map(undo.before.map((r) => [r.id, r]));
      const first = before.map((r) => ({ ...r, ...old.get(r.id) }));
      if (!changedFields(first, after).length) return markUndone(db, last.id);
      const now = cardsUndo(before, after);
      if (ids.length === 1 && isText(undo) && now?.type === 'cards' && isText(now)) {
        await record(db, userId, (await describeCards(db, userId, first, after))!, { id: last.id, undo: cardsUndo(first, after) });
        return;
      }
    }
  }
  const change = await describeCards(db, userId, before, after);
  if (!change) return;
  if (options.imported) {
    change.summary = change.summary.replace('Added', 'Imported');
    change.plain = change.plain?.replace('Added', 'Imported');
  }
  await record(db, userId, change, { undo: cardsUndo(before, after) });
}
/** The member moved something to Trash. */
export async function recordTrashed(db: ReverbDb, userId: string, eventId: string | null) {
  const change = eventId && (await describeTrashed(db, userId, eventId));
  if (change) await record(db, userId, change, { undo: { type: 'restore', eventId } });
}
/** The member's line for this item in Trash, if its Undo is still there. */
export async function lineOfTrash(db: ReverbDb, userId: string, eventId: string) {
  const [row] = await db
    .select({ id: mcpRecords.id })
    .from(mcpRecords)
    .where(and(isActivity, eq(mcpRecords.userId, userId), sql`json_extract(value,'$.undo.eventId')=${eventId}`));
  return row?.id;
}
/**
 * Cards or drafts in Trash are about to go for good: take their text out of every line.
 * With `ids`, only those cards go. Call it before the change.
 */
export async function forgetText(db: ReverbDb, userId: string, eventId: string, ids?: string[]) {
  const item = ids ? null : await trashItem(db, userId, eventId);
  const gone = new Set(ids ?? item?.rows.map((r) => r.id));
  if (!gone.size) return;
  const rows = await db
    .select({ value: mcpRecords.value })
    .from(mcpRecords)
    .where(and(isActivity, eq(mcpRecords.userId, userId), sql`json_extract(value,'$.cards') IS NOT NULL`));
  for (const { value } of rows) {
    const { cards: shown, plain, ...entry }: Entry = JSON.parse(value);
    if (!shown?.some((id) => gone.has(id))) continue;
    const next = { ...entry, summary: plain ?? entry.summary, parts: [] };
    await db.update(mcpRecords).set({ value: JSON.stringify(next) }).where(and(isActivity, eq(mcpRecords.id, entry.id)));
  }
}

export function describeValues(kind: 'stack' | 'preset', name: string, values: Value[]): Change | null {
  if (!values.length) return null;
  const words = values.map((v) => v.label);
  if (words.length === 1 && words[0] === 'Name') return { icon: kind === 'stack' ? 'stack' : 'options', summary: 'Renamed ' + values[0].before + ' to ' + values[0].after };
  if (words.length === 1 && words[0] === 'Color') return { icon: 'stack', summary: 'Changed the color of ' + name };
  const shown = values.filter((v) => v.label !== 'Color');
  return {
    icon: 'options',
    summary: 'Changed ' + (words.length === 1 || words.length === 2 ? words.join(' and ') : 'the options') + ' in ' + name,
    parts: shown.length === 1 ? valueParts(shown) : shown.map((v) => ({ label: v.label, value: v.before + ' → ' + v.after })),
  };
}
/** The member changed the settings of a stack or a preset. Changes one after another stay one line. */
export async function recordValues(db: ReverbDb, userId: string, kind: 'stack' | 'preset', id: string, name: string, values: Value[]) {
  const target = kind + ':' + id;
  const last = (await recentOwn(db, userId)).find((e) => e.target === target);
  const all = new Map((last?.values ?? []).map((v) => [v.label, v]));
  for (const v of values) all.set(v.label, { ...v, before: all.get(v.label)?.before ?? v.before });
  const left = [...all.values()].filter((v) => v.before !== v.after);
  if (left.length) await record(db, userId, describeValues(kind, name, left)!, { ...(last ? { id: last.id } : {}), target, values: left });
  else if (last) await db.delete(mcpRecords).where(and(isActivity, eq(mcpRecords.id, last.id)));
}

type Answer = { id: string; cardId: string | null; stackId: string | null; mode: 'fsrs' | 'free'; time: number };
/** One line for each study session. `by` names the assistant that an answer came through. Answers are oldest first. */
export function studySessions(answers: Answer[], by: Map<string, { connectionId: string; name: string }>, names: Map<string, string>): Activity[] {
  type Session = { first: string; who: { connectionId: string; name: string }; mode: string; time: number; cards: Set<string>; stacks: Set<string | null> };
  const open = new Map<string, Session>();
  const all: Session[] = [];
  for (const a of answers) {
    const who = by.get(a.id) ?? { connectionId: YOU.id, name: YOU.name };
    const key = who.connectionId + '|' + a.mode;
    let s = open.get(key);
    if (!s || a.time - s.time > SESSION_GAP_MS) {
      s = { first: a.id, who, mode: a.mode, time: a.time, cards: new Set(), stacks: new Set() };
      open.set(key, s);
      all.push(s);
    }
    s.time = a.time;
    s.cards.add(a.cardId ?? a.id);
    s.stacks.add(a.stackId);
  }
  return all.map((s) => {
    const known = [...s.stacks].flatMap((id) => names.get(id ?? '') ?? []);
    const gone = known.length < s.stacks.size;
    const where = gone || known.length > 2 ? (s.stacks.size > 1 ? s.stacks.size + ' stacks' : '') : known.join(' and ');
    return {
      id: 'study:' + s.first,
      ...s.who,
      icon: 'study',
      summary: (s.mode === 'free' ? 'Practiced' : 'Studied') + (where ? ' ' + where + ',' : '') + ' ' + cardCount(s.cards.size),
      parts: s.stacks.size > 1 && (gone || known.length > 2) && known.length ? [{ label: 'Stacks', value: known.join(', ') + (gone ? ' and deleted stacks' : '') }] : [],
      time: s.time,
      undoable: false,
      undone: false,
    };
  });
}

/**
 * Everything in History, newest first. For an assistant (`reader`), its other permissions
 * still count: no drafts from other sources and no study sessions unless those are allowed,
 * and Undo only for its own changes.
 */
export async function loadHistory(db: ReverbDb, userId: string, reader?: Connection): Promise<Activity[]> {
  const now = Date.now();
  const entries: Entry[] = (
    await db
      .select({ value: mcpRecords.value })
      .from(mcpRecords)
      .where(and(isActivity, eq(mcpRecords.userId, userId), gt(mcpRecords.expiresAt, now)))
      .orderBy(sql`expires_at DESC, rowid DESC`)
  ).map((r) => JSON.parse(r.value));
  const names = await stackNames(db, userId);

  // Show Undo only where it works: the cards have not changed, and the item is still in Trash.
  const ids = new Set(entries.flatMap((e) => (e.undo?.type === 'cards' ? e.undo.ids : [])));
  const rows = !ids.size ? [] : ids.size > 2000
    ? await db.select().from(cards).where(eq(cards.userId, userId))
    : await readRows(db, userId, [...ids]);
  const live = new Map(rows.map((r) => [r.id, r]));
  const inTrash = await db
    .select({
      id: trash.id,
      whole: sql<number>`json_extract(payload,'$.stack.id') IS NOT NULL OR json_extract(payload,'$.board') IS NOT NULL`,
      from: sql<string>`(SELECT json_group_array(DISTINCT json_extract(c.value,'$.stackId')) FROM json_each(payload,'$.cards') c)`,
    })
    .from(trash)
    .where(and(eq(trash.userId, userId), gt(trash.expiresAt, now)));
  // Cards need their stack. A stack or a batch of drafts comes back as a whole.
  const kept = new Set(inTrash.filter((t) => t.whole || (JSON.parse(t.from) as string[]).every((id) => names.has(id))).map((t) => t.id));
  const works = ({ undo, undoable }: Entry) => {
    if (!undoable || !undo) return false;
    if (undo.type === 'restore') return kept.has(undo.eventId);
    if (undo.type !== 'cards') return false;
    const nowRows = undo.ids.flatMap((id) => live.get(id) ?? []);
    return undoHolds(undo, nowRows) && undoKeepsFront(undo, nowRows) && undo.before.every((r) => !r.stackId || names.has(r.stackId));
  };

  const by = new Map<string, { connectionId: string; name: string }>();
  const lines: Activity[] = [];
  for (const e of entries) {
    const own = !reader || (e.connectionId === reader.id && e.revision === reader.revision && reader.rights.undo !== 'off');
    const answer = e.reviewLogId ?? (e.undo?.type === 'review' ? e.undo.reviewLogId : undefined);
    if (answer) by.set(answer, { connectionId: e.connectionId, name: e.name });
    else if (!reader || (e.icon && !e.drafts) || e.connectionId === reader.id || reader.rights.otherDrafts === 'allow')
      lines.push({
        id: e.id,
        connectionId: e.connectionId,
        name: e.name,
        summary: e.summary,
        icon: e.icon ?? 'edit',
        parts: e.parts ?? [],
        time: e.time,
        undoable: own && works(e),
        undone: e.outcome === 'Undone',
      });
  }
  const answers = reader && reader.rights.progress !== 'allow' ? [] : await db
    .select({ id: reviewLogs.id, cardId: reviewLogs.cardId, stackId: answerStackId, mode: reviewLogs.mode, time: reviewLogs.reviewedAt })
    .from(reviewLogs)
    .leftJoin(cards, eq(reviewLogs.cardId, cards.id))
    .where(and(eq(reviewLogs.userId, userId), gte(reviewLogs.reviewedAt, now - KEEP_DAYS * DAY)))
    .orderBy(asc(reviewLogs.reviewedAt));
  // The sort is stable: lines of the same moment keep their order.
  return [...lines, ...studySessions(answers, by, names)].sort((a, b) => b.time - a.time).slice(0, MAX_LINES);
}
