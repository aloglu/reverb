import { and, count, eq, gte, inArray, sql } from 'drizzle-orm';
import { STUDY_DAY_START_HOUR, type UserPreferences } from '@reverb/shared';
import { loadStudyOptions, type StudyLimits, type StudyOptions } from './presets.js';
import type { ReverbDb } from '../db/client.js';
import { cards, mcpRecords, reviewLogs, users } from '../db/schema.js';

/**
 * The stack an answer counts for: the card's stack now, or, for a deleted
 * card, the stack it was in. Needs a left join of cards.
 */
export const answerStackId = sql<string | null>`coalesce(${cards.stackId}, ${reviewLogs.stackId})`;

// FSRS card states (ts-fsrs State enum).
const STATE_NEW = 0;
const STATE_LEARNING = 1;
const STATE_REVIEW = 2;
const STATE_RELEARNING = 3;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_CACHED_ZONES = 100;

const validZones = new Set<string>(['UTC']);

/** Return the zone if the runtime knows it, otherwise UTC. */
export function safeTimeZone(timeZone: string | undefined): string {
  if (!timeZone) return 'UTC';
  if (validZones.has(timeZone)) return timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    if (validZones.size < MAX_CACHED_ZONES) validZones.add(timeZone);
    return timeZone;
  } catch {
    return 'UTC';
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Offset of the zone from UTC at a given instant, in milliseconds. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  if (timeZone === 'UTC') return 0;
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    if (formatters.size < MAX_CACHED_ZONES) formatters.set(timeZone, formatter);
  }
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
  for (const p of formatter.formatToParts(new Date(utcMs))) {
    switch (p.type) {
      case 'year': year = Number(p.value); break;
      case 'month': month = Number(p.value); break;
      case 'day': day = Number(p.value); break;
      case 'hour': hour = Number(p.value); break;
      case 'minute': minute = Number(p.value); break;
      case 'second': second = Number(p.value); break;
    }
  }
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Convert a local wall-clock time (expressed as a UTC timestamp) to the real UTC instant. */
function localToUtc(localMs: number, timeZone: string): number {
  const guess = localMs - zoneOffsetMs(localMs, timeZone);
  return localMs - zoneOffsetMs(guess, timeZone);
}

/**
 * The current study day: it starts at 4 AM local time and
 * ends at 4 AM on the next day.
 */
export function studyDayBounds(
  nowMs: number,
  timeZone: string,
  startHour = STUDY_DAY_START_HOUR,
): { start: number; end: number } {
  const zone = safeTimeZone(timeZone);
  const localNow = nowMs + zoneOffsetMs(nowMs, zone);
  const day = new Date(localNow - startHour * HOUR_MS);
  const y = day.getUTCFullYear();
  const m = day.getUTCMonth();
  const d = day.getUTCDate();
  return {
    start: localToUtc(Date.UTC(y, m, d, startHour), zone),
    end: localToUtc(Date.UTC(y, m, d + 1, startHour), zone),
  };
}

/**
 * The study day that contains an instant, as "YYYY-MM-DD" (the local date on
 * which that study day started). Times before 4 AM belong to the day before.
 */
export function studyDayKey(utcMs: number, timeZone: string, startHour = STUDY_DAY_START_HOUR): string {
  const zone = safeTimeZone(timeZone);
  const local = utcMs + zoneOffsetMs(utcMs, zone) - startHour * HOUR_MS;
  return new Date(local).toISOString().slice(0, 10);
}

/**
 * Group UTC buckets into study-day counts ("YYYY-MM-DD").
 * Reuses a constant zone offset across 7-day spans without clock changes, and
 * falls back to `studyDayKey` on spans that cross a clock change.
 */
export function countBucketsByStudyDay(
  rows: { bucket: number; n: number }[],
  timeZone: string,
  bucketMs: number,
  startHour = STUDY_DAY_START_HOUR,
): Map<string, number> {
  const zone = safeTimeZone(timeZone);
  const counts = new Map<string, number>();
  if (!rows.length) return counts;
  const sorted = [...rows].sort((a, b) => a.bucket - b.bucket);
  const shift = startHour * HOUR_MS;
  const spanMs = 7 * DAY_MS;
  let spanEnd = -Infinity;
  let spanOffset: number | null = null;
  let lastDay = Number.NaN;
  let lastKey = '';

  for (const row of sorted) {
    const ms = row.bucket * bucketMs;
    if (ms > spanEnd) {
      spanEnd = ms + spanMs;
      const startOff = zoneOffsetMs(ms, zone);
      spanOffset = startOff === zoneOffsetMs(spanEnd, zone) ? startOff : null;
    }
    let key: string;
    if (spanOffset !== null) {
      const day = Math.floor((ms + spanOffset - shift) / DAY_MS);
      if (day !== lastDay) {
        lastDay = day;
        lastKey = new Date(day * DAY_MS).toISOString().slice(0, 10);
      }
      key = lastKey;
    } else {
      key = studyDayKey(ms, zone, startHour);
    }
    counts.set(key, (counts.get(key) ?? 0) + row.n);
  }
  return counts;
}

export interface PlanCandidate {
  id: string;
  stackId: string;
  state: number;
  due: number;
  createdAt: number;
}

export interface DoneToday {
  /** New cards shown for the first time today. */
  newDone: number;
  /** Review cards answered today. */
  reviewsDone: number;
}

/**
 * Choose today's cards:
 * - Cards in same-day learning steps are always shown. They do not use a limit.
 * - Review cards that are due today use the review limit.
 * - New cards use the new-card limit, and they also count toward the review limit.
 * - Each stack has its own limits (`limitsFor`). When `total` is given (study
 *   all stacks), those limits also cap the total.
 *
 * - Cards in learning that are due within the learn ahead limit (`learnAheadMs`)
 *   come last: they are shown early when nothing else is left.
 *
 * Returns card ids in study order: learning, then reviews, then new cards, then learning ahead.
 */
export function allocateStudyCards(
  candidates: PlanCandidate[],
  doneByStack: Map<string, DoneToday>,
  limitsFor: (stackId: string) => StudyLimits,
  total: StudyLimits | null,
  now: number,
  dayEnd: number,
  learnAheadMs = 0,
): string[] {
  const done = (stackId: string) => doneByStack.get(stackId) ?? { newDone: 0, reviewsDone: 0 };
  const newLeft = new Map<string, number>();
  const reviewLeft = new Map<string, number>();
  const left = (map: Map<string, number>, stackId: string, initial: () => number) => {
    if (!map.has(stackId)) map.set(stackId, Math.max(0, initial()));
    return map.get(stackId)!;
  };

  let totalNew = Infinity;
  let totalReview = Infinity;
  if (total) {
    let newSum = 0;
    let reviewSum = 0;
    for (const d of doneByStack.values()) {
      newSum += d.newDone;
      reviewSum += d.reviewsDone;
    }
    totalNew = Math.max(0, total.newPerDay - newSum);
    totalReview = Math.max(0, total.reviewsPerDay - reviewSum - newSum);
  }

  const learning = candidates
    .filter((c) => (c.state === STATE_LEARNING || c.state === STATE_RELEARNING) && c.due <= now)
    .sort((a, b) => a.due - b.due);
  const reviews = candidates
    .filter((c) => c.state === STATE_REVIEW && c.due < dayEnd)
    .sort((a, b) => a.due - b.due);
  const fresh = candidates
    .filter((c) => c.state === STATE_NEW)
    .sort((a, b) => a.createdAt - b.createdAt);

  const picked: string[] = learning.map((c) => c.id);

  for (const card of reviews) {
    if (totalReview <= 0) break;
    const rLeft = left(reviewLeft, card.stackId, () => {
      const d = done(card.stackId);
      return limitsFor(card.stackId).reviewsPerDay - d.reviewsDone - d.newDone;
    });
    if (rLeft <= 0) continue;
    picked.push(card.id);
    reviewLeft.set(card.stackId, rLeft - 1);
    totalReview -= 1;
  }

  for (const card of fresh) {
    if (totalNew <= 0 || totalReview <= 0) break;
    const nLeft = left(newLeft, card.stackId, () => limitsFor(card.stackId).newPerDay - done(card.stackId).newDone);
    const rLeft = left(reviewLeft, card.stackId, () => {
      const d = done(card.stackId);
      return limitsFor(card.stackId).reviewsPerDay - d.reviewsDone - d.newDone;
    });
    if (nLeft <= 0 || rLeft <= 0) continue;
    picked.push(card.id);
    newLeft.set(card.stackId, nLeft - 1);
    reviewLeft.set(card.stackId, rLeft - 1);
    totalNew -= 1;
    totalReview -= 1;
  }

  const ahead = candidates
    .filter(
      (c) => (c.state === STATE_LEARNING || c.state === STATE_RELEARNING) && c.due > now && c.due <= now + learnAheadMs,
    )
    .sort((a, b) => a.due - b.due);
  for (const card of ahead) picked.push(card.id);

  return picked;
}

export interface StudyPlanInput {
  candidates: PlanCandidate[];
  doneByStack: Map<string, DoneToday>;
  options: StudyOptions;
  now: number;
  dayEnd: number;
  /** The user's learn ahead limit, in milliseconds. */
  learnAheadMs: number;
}

/** Today's scheduled answers, by stack: what the daily limits count. */
async function loadDoneToday(
  db: ReverbDb,
  userId: string,
  timeZone: string,
  now: number,
  stackId?: string,
): Promise<Map<string, DoneToday>> {
  const conditions = [
    eq(reviewLogs.userId, userId),
    eq(reviewLogs.mode, 'fsrs'),
    gte(reviewLogs.reviewedAt, studyDayBounds(now, timeZone).start),
    inArray(reviewLogs.stateBefore, [STATE_NEW, STATE_REVIEW]),
  ];
  if (stackId) conditions.push(eq(answerStackId, stackId));
  const [rows, user] = await Promise.all([
    db
      .select({ stackId: answerStackId, stateBefore: reviewLogs.stateBefore, n: count() })
      .from(reviewLogs)
      .leftJoin(cards, eq(reviewLogs.cardId, cards.id))
      .where(and(...conditions))
      .groupBy(answerStackId, reviewLogs.stateBefore),
    db.select({ cleared: users.clearedTodayJson }).from(users).where(eq(users.id, userId)).limit(1),
  ]);

  const doneByStack = new Map<string, DoneToday>();
  const add = (key: string, newDone: number, reviewsDone: number) => {
    const d = doneByStack.get(key) ?? { newDone: 0, reviewsDone: 0 };
    doneByStack.set(key, { newDone: d.newDone + newDone, reviewsDone: d.reviewsDone + reviewsDone });
  };
  for (const row of rows) {
    // An old answer without a stack: it still counts toward today's total.
    if (row.stateBefore === STATE_NEW) add(row.stackId ?? '', row.n, 0);
    else add(row.stackId ?? '', 0, row.n);
  }
  // Answers from today that the user cleared from the history.
  const cleared = user[0]?.cleared ? (JSON.parse(user[0].cleared) as ClearedToday) : null;
  if (cleared?.day === studyDayKey(now, timeZone)) {
    for (const [id, d] of Object.entries(cleared.stacks)) {
      if (!stackId || id === stackId) add(id, d.newDone, d.reviewsDone);
    }
  }
  return doneByStack;
}

/** What `users.cleared_today_json` holds. It counts only on its own study day. */
interface ClearedToday {
  day: string;
  stacks: Record<string, DoneToday>;
}

/**
 * Delete all of a user's answers. The cards keep their schedule, and today's
 * limits stay used. Run it in a transaction.
 */
export async function clearHistory(db: ReverbDb, userId: string, timeZone: string, now: number): Promise<void> {
  const cleared: ClearedToday = {
    day: studyDayKey(now, timeZone),
    stacks: Object.fromEntries(await loadDoneToday(db, userId, timeZone, now)),
  };
  await db.update(users).set({ clearedTodayJson: JSON.stringify(cleared) }).where(eq(users.id, userId));
  await db.delete(reviewLogs).where(eq(reviewLogs.userId, userId));
  // The records of assistants' ratings also store the card front, rating and an undo link.
  await db.delete(mcpRecords).where(and(
    eq(mcpRecords.userId, userId),
    eq(mcpRecords.kind, 'activity'),
    sql`(json_extract(value,'$.undo.type')='review' OR json_extract(value,'$.reviewLogId') IS NOT NULL)`,
  ));
  await db.update(mcpRecords).set({ value: sql`json_remove(value,'$.last')` })
    .where(and(eq(mcpRecords.userId, userId), eq(mcpRecords.kind, 'study')));
}

/** Load the data that `allocateStudyCards` needs for one user. */
export async function loadStudyPlanInput(
  db: ReverbDb,
  userId: string,
  prefs: UserPreferences,
  now: number,
  stackId?: string,
): Promise<StudyPlanInput> {
  const { end } = studyDayBounds(now, prefs.timeZone);
  const options = await loadStudyOptions(db, userId, studyDayKey(now, prefs.timeZone));

  const cardConditions = [eq(cards.userId, userId), eq(cards.suspended, false)];
  if (stackId) cardConditions.push(eq(cards.stackId, stackId));
  const candidates = await db
    .select({
      id: cards.id,
      stackId: cards.stackId,
      state: cards.state,
      due: cards.due,
      createdAt: cards.createdAt,
    })
    .from(cards)
    .where(and(...cardConditions));

  const doneByStack = await loadDoneToday(db, userId, prefs.timeZone, now, stackId);

  return {
    candidates,
    doneByStack,
    options,
    now,
    dayEnd: end,
    learnAheadMs: prefs.learnAheadMinutes * 60_000,
  };
}

/** Card ids to study now, in order. Studying all stacks caps the total with the Default preset's limits. */
export function planFor(input: StudyPlanInput, allStacks: boolean): string[] {
  const { options } = input;
  const total = allStacks ? options.limitsFor('') : null; // '' = no stack: the Default preset
  return allocateStudyCards(
    input.candidates,
    input.doneByStack,
    options.limitsFor,
    total,
    input.now,
    input.dayEnd,
    input.learnAheadMs,
  );
}

/**
 * How many cards each stack has to study today, and the total for "study all stacks".
 * `newByStack` and `newTotal` say how many of them are new.
 */
export function studyCounts(input: StudyPlanInput) {
  const byStack = new Map<string, number>();
  const newByStack = new Map<string, number>();
  const fresh = new Set(input.candidates.filter((c) => c.state === STATE_NEW).map((c) => c.id));
  const countNew = (ids: string[]) => ids.filter((id) => fresh.has(id)).length;
  const candidatesByStack = new Map<string, PlanCandidate[]>();
  for (const card of input.candidates) {
    const own = candidatesByStack.get(card.stackId);
    if (own) own.push(card);
    else candidatesByStack.set(card.stackId, [card]);
  }
  for (const [stackId, own] of candidatesByStack) {
    const done = new Map<string, DoneToday>();
    const d = input.doneByStack.get(stackId);
    if (d) done.set(stackId, d);
    const ids = allocateStudyCards(own, done, input.options.limitsFor, null, input.now, input.dayEnd, input.learnAheadMs);
    byStack.set(stackId, ids.length);
    newByStack.set(stackId, countNew(ids));
  }
  const all = planFor(input, true);
  return { byStack, newByStack, total: all.length, newTotal: countNew(all) };
}

/**
 * When each stack with nothing left to study today has cards again, by the planner's rules
 * (see todaySummary in routes/stacks.ts). Cards that today's limits hold back come with the next study day.
 */
export async function nextDueByStack(
  db: ReverbDb,
  userId: string,
  plan: StudyPlanInput,
  dueByStack: Map<string, number>,
  timeZone: string,
): Promise<Map<string, number>> {
  // "Today only" limits end with the day, so tomorrow's limits say what comes back then.
  const tomorrow = studyDayKey(plan.dayEnd, timeZone);
  const first = new Map<string, { review: number; learning: number; held: boolean }>();
  for (const card of plan.candidates) {
    if (dueByStack.get(card.stackId)) continue;
    let own = first.get(card.stackId);
    if (!own) first.set(card.stackId, (own = { review: Infinity, learning: Infinity, held: false }));
    if (card.state === STATE_NEW) {
      const limits = plan.options.limitsFor(card.stackId, tomorrow);
      own.held ||= limits.newPerDay > 0 && limits.reviewsPerDay > 0;
    } else if (card.state === STATE_REVIEW) {
      if (plan.options.limitsFor(card.stackId, tomorrow).reviewsPerDay > 0) {
        if (card.due >= plan.dayEnd) own.review = Math.min(own.review, card.due);
        else own.held = true;
      }
    } else own.learning = Math.min(own.learning, card.due);
  }
  const next = new Map<string, number>();
  for (const [stackId, own] of first) {
    const at = Math.min(
      own.held ? plan.dayEnd : Infinity,
      own.review === Infinity ? Infinity : studyDayBounds(own.review, timeZone).start,
      own.learning - plan.learnAheadMs,
    );
    if (at !== Infinity) next.set(stackId, at);
  }
  return next;
}
