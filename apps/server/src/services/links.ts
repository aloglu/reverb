import { and, asc, eq, gte, inArray } from 'drizzle-orm';
import { clozePlainText, markdownToSpeechText, type UserPreferences } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { cards, readOnlyLinks, reviewLogs, stacks } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { decryptSecret, encryptSecret, hashToken, plainCode, randomCode } from './crypto.js';
import { loadStudyPlanInput, planFor, studyCounts, studyDayBounds, studyDayKey, type StudyPlanInput } from './studyPlan.js';

export type LinkRow = typeof readOnlyLinks.$inferSelect;
type Card = typeof cards.$inferSelect;
type Stack = typeof stacks.$inferSelect;

/** 32 to the power of 20 addresses: nobody finds one by trying. */
const CODE_LENGTH = 20;

/** A new secret address, as the columns that keep it. */
export function newAddress(config: ServerConfig) {
  const code = randomCode(CODE_LENGTH);
  const secret = encryptSecret(code, config.keys.linkKey);
  return {
    codeHash: hashToken(code, config.keys.linkKey),
    code: secret.ciphertext,
    iv: secret.iv,
    authTag: secret.authTag,
  };
}

/** The address to copy, or null if REVERB_SECRET is not the one that made it. */
export function addressOf(config: ServerConfig, link: LinkRow): string | null {
  try {
    const code = decryptSecret({ ciphertext: link.code, iv: link.iv, authTag: link.authTag }, config.keys.linkKey);
    return `${config.origin}/api/feed/${code}`;
  } catch {
    return null;
  }
}

export async function findLink(db: ReverbDb, config: ServerConfig, code: string): Promise<LinkRow | undefined> {
  if (code.length !== CODE_LENGTH) return undefined;
  const [link] = await db
    .select()
    .from(readOnlyLinks)
    .where(and(eq(readOnlyLinks.codeHash, hashToken(plainCode(code), config.keys.linkKey)), eq(readOnlyLinks.isOn, true)))
    .limit(1);
  return link;
}

export const chosenIds = (link: Pick<LinkRow, 'stackIds'>) => JSON.parse(link.stackIds) as string[];

/** The stacks a link shows, in the order of the home screen. Deleted stacks are not there, and nothing takes their place. */
export async function sharedStacks(db: ReverbDb, link: LinkRow): Promise<Stack[]> {
  const chosen = new Set(chosenIds(link));
  const own = await db
    .select()
    .from(stacks)
    .where(eq(stacks.userId, link.userId))
    .orderBy(asc(stacks.sortOrder), asc(stacks.createdAt));
  return link.allStacks ? own : own.filter((s) => chosen.has(s.id));
}

export type Show = 'due' | 'studied' | 'all';

/**
 * Today's cards. One stack: what Study shows for that stack. Else: what Today
 * shows, without the stacks that the link does not share.
 */
function dueIds(plan: StudyPlanInput, shared: Set<string>, stackId?: string): string[] {
  if (stackId) {
    const done = plan.doneByStack.get(stackId);
    return planFor(
      {
        ...plan,
        candidates: plan.candidates.filter((c) => c.stackId === stackId),
        doneByStack: new Map(done ? [[stackId, done]] : []),
      },
      false,
    );
  }
  const stackOf = new Map(plan.candidates.map((c) => [c.id, c.stackId]));
  return planFor(plan, true).filter((id) => shared.has(stackOf.get(id)!));
}

/** The shared stacks with their counts, as the app shows them. */
export async function feedStacks(db: ReverbDb, link: LinkRow, prefs: UserPreferences, now: number) {
  const shared = await sharedStacks(db, link);
  const plan = await loadStudyPlanInput(db, link.userId, prefs, now);
  const { byStack } = studyCounts(plan);
  const total = new Map<string, number>();
  for (const c of plan.candidates) total.set(c.stackId, (total.get(c.stackId) ?? 0) + 1);
  return {
    due: dueIds(plan, new Set(shared.map((s) => s.id))).length,
    stacks: shared.map((s) => ({ id: s.id, name: s.name, cards: total.get(s.id) ?? 0, due: byStack.get(s.id) ?? 0 })),
  };
}

/** The shared cards that `show` asks for, in order, and which of them are due. Null: that stack is not shared. */
export async function feedCards(db: ReverbDb, link: LinkRow, prefs: UserPreferences, now: number, show: Show, stackId?: string) {
  const shared = (await sharedStacks(db, link)).filter((s) => !stackId || s.id === stackId);
  if (stackId && !shared.length) return null;
  const place = new Map(shared.map((s, i) => [s.id, i]));
  const plan = await loadStudyPlanInput(db, link.userId, prefs, now);
  const due = dueIds(plan, new Set(place.keys()), stackId);

  let ids: string[];
  if (show === 'due') ids = due;
  else if (show === 'all')
    ids = plan.candidates
      .filter((c) => place.has(c.stackId))
      .sort((a, b) => place.get(a.stackId)! - place.get(b.stackId)! || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((c) => c.id);
  else {
    // Answered today and done for today, newest first. A card that comes back
    // today is not in the list: to read its answer now would spoil that review.
    const done = new Set(plan.candidates.filter((c) => place.has(c.stackId) && c.due >= plan.dayEnd).map((c) => c.id));
    const logs = await db
      .select({ cardId: reviewLogs.cardId, at: reviewLogs.reviewedAt })
      .from(reviewLogs)
      .where(and(eq(reviewLogs.userId, link.userId), gte(reviewLogs.reviewedAt, studyDayBounds(now, prefs.timeZone).start)));
    logs.sort((a, b) => b.at - a.at);
    ids = [...new Set(logs.map((l) => l.cardId).filter((id): id is string => id !== null && done.has(id)))];
  }
  return { ids, due: new Set(due), stackNames: new Map(shared.map((s) => [s.id, s.name])) };
}

/** Full card rows, in the order of `ids`. */
export async function cardRows(db: ReverbDb, userId: string, ids: string[]): Promise<Card[]> {
  if (!ids.length) return [];
  const rows = await db.select().from(cards).where(and(eq(cards.userId, userId), inArray(cards.id, ids)));
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

/** "90m", "6h" or "1d" as a unit and a number, or null. */
export function parseEvery(text: string): { n: number; unit: 'm' | 'h' | 'd' } | null {
  const m = /^([1-9]\d{0,3})(m|h|d)$/.exec(text);
  return m && { n: Number(m[1]), unit: m[2] as 'm' | 'h' | 'd' };
}

/**
 * The cards of this moment, when a screen shows a few at a time. The list is
 * mixed once, always in the same way for a link, and each period takes the next
 * cards. So everything shows once before a card comes again.
 */
export function takeTurn(
  ids: string[],
  count: number,
  every: { n: number; unit: 'm' | 'h' | 'd' },
  seed: string,
  now: number,
  timeZone: string,
): string[] {
  if (!ids.length) return [];
  const key = Buffer.from(seed, 'utf8');
  const mixed = ids.map((id) => ({ id, at: hashToken(id, key) })).sort((a, b) => (a.at < b.at ? -1 : 1));
  // A day changes when the study day does, at 4 AM for the owner.
  const slot =
    every.unit === 'd'
      ? Math.floor(Date.parse(studyDayKey(now, timeZone)) / 86_400_000 / every.n)
      : Math.floor(now / (every.n * (every.unit === 'h' ? 3_600_000 : 60_000)));
  const start = (slot * count) % mixed.length;
  return Array.from({ length: Math.min(count, mixed.length) }, (_, i) => mixed[(start + i) % mixed.length].id);
}

const BLANK = '____';

/** Each side as plain text, for a screen that cannot show Markdown. The front never gives a hidden word away. */
export function plainSides(card: Pick<Card, 'cardType' | 'front' | 'back'>): { front: string; back: string } {
  const back = markdownToSpeechText(card.back).trim();
  if (card.cardType !== 'cloze') return { front: markdownToSpeechText(card.front).trim(), back };
  const words = (show: (word: string) => string) => clozePlainText(card.front, show).trim();
  return { front: words(() => BLANK), back: [words((w) => w), back].filter(Boolean).join('\n') };
}
