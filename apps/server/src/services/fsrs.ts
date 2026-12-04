import { fsrs, createEmptyCard, Rating, StrategyMode, type AbstractScheduler, type Card as FsrsCard, type Grade, type State } from 'ts-fsrs';
import type { RatingValue } from '@reverb/shared';

export interface SchedulerOptions {
  /** FSRS target retention, 0.7–0.99. */
  desiredRetention: number;
  /** Longest interval in days. */
  maximumIntervalDays: number;
  /** FSRS parameters (from an Anki preset), or null/undefined for the defaults. */
  weights?: number[] | null;
}

export const DEFAULT_SCHEDULER_OPTIONS: SchedulerOptions = {
  desiredRetention: 0.9,
  maximumIntervalDays: 36500,
};

const DAY_MS = 86_400_000;

/**
 * ts-fsrs keeps Hard < Good < Easy by adding a day to the next interval, and
 * this can go 1–2 days past maximum_interval. Clamp, so the maximum holds.
 */
function clampToMaximum(card: FsrsCard, reviewTime: number, opts: SchedulerOptions): FsrsCard {
  if (card.scheduled_days <= opts.maximumIntervalDays) return card;
  return {
    ...card,
    scheduled_days: opts.maximumIntervalDays,
    due: new Date(reviewTime + opts.maximumIntervalDays * DAY_MS),
  };
}

const schedulers = new Map<string, ReturnType<typeof fsrs>>();

/**
 * The fuzz seed, as in Anki: the card and its review count. The preview
 * ("Good: in 8d") and the answer then get the same fuzz, and so the same
 * interval. Without a card id (tests), the default seed (time-based) is used.
 */
function cardSeed(this: AbstractScheduler): string {
  // `current` and `review_time` are protected in the type; the library's own seed strategies read them the same way.
  const current = Reflect.get(this, 'current') as { reps: number; card_id?: unknown };
  const reviewTime = Reflect.get(this, 'review_time') as Date;
  if (typeof current.card_id === 'string' && current.card_id) return `${current.card_id}_${current.reps}`;
  return `${reviewTime.getTime()}_${current.reps}`;
}

/**
 * One FSRS scheduler for each set of options. Fuzz is on, as in Anki: a small
 * random spread on review intervals, so that cards made together do not stay
 * due on the same days.
 */
function getScheduler(opts: SchedulerOptions = DEFAULT_SCHEDULER_OPTIONS) {
  const key = `${opts.desiredRetention}:${opts.maximumIntervalDays}:${opts.weights?.join(',') ?? ''}`;
  let scheduler = schedulers.get(key);
  if (!scheduler) {
    scheduler = fsrs({
      enable_fuzz: true,
      request_retention: opts.desiredRetention,
      maximum_interval: opts.maximumIntervalDays,
      ...(opts.weights ? { w: opts.weights } : {}),
    }).useStrategy(StrategyMode.SEED, cardSeed);
    schedulers.set(key, scheduler);
  }
  return scheduler;
}

export interface CardFsrsFields {
  due: number;
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  learningSteps: number;
  reps: number;
  lapses: number;
  state: number;
  lastReview: number | null;
}

export function createInitialFsrsFields(now = Date.now()): CardFsrsFields {
  const empty = createEmptyCard(new Date(now));
  return {
    due: empty.due.getTime(),
    stability: empty.stability,
    difficulty: empty.difficulty,
    elapsedDays: empty.elapsed_days,
    scheduledDays: empty.scheduled_days,
    learningSteps: empty.learning_steps,
    reps: empty.reps,
    lapses: empty.lapses,
    state: empty.state,
    lastReview: null,
  };
}

export function toFsrsCard(fields: CardFsrsFields & { id?: string }): FsrsCard {
  return {
    // For the fuzz seed: see cardSeed.
    ...(fields.id ? { card_id: fields.id } : {}),
    due: new Date(fields.due),
    stability: fields.stability,
    difficulty: fields.difficulty,
    elapsed_days: fields.elapsedDays,
    scheduled_days: fields.scheduledDays,
    learning_steps: fields.learningSteps ?? 0,
    reps: fields.reps,
    lapses: fields.lapses,
    state: fields.state as State,
    last_review: fields.lastReview ? new Date(fields.lastReview) : undefined,
  };
}

function toFsrsGrade(rating: RatingValue): Grade {
  switch (rating) {
    case 1:
      return Rating.Again;
    case 2:
      return Rating.Hard;
    case 3:
      return Rating.Good;
    case 4:
      return Rating.Easy;
  }
}

export function formatInterval(targetMs: number, nowMs: number): string {
  const diffSec = Math.max(60, Math.round((targetMs - nowMs) / 1000));
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `in ${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `in ${days}d`;
  const months = Math.round(days / 30);
  if (months < 12) return `in ${months}mo`;
  const years = Math.round(days / 365);
  return `in ${years}y`;
}

export function formatDueShort(dueMs: number, nowMs: number, suspended: boolean): string {
  if (suspended) return 'paused';
  if (dueMs <= nowMs) return 'due';
  const diffHours = Math.round((dueMs - nowMs) / (1000 * 60 * 60));
  if (diffHours < 24) return `in ${Math.max(1, diffHours)}h`;
  const days = Math.round(diffHours / 24);
  if (days < 30) return `in ${days}d`;
  const months = Math.round(days / 30);
  return `in ${months}mo`;
}

export function previewIntervals(
  fields: CardFsrsFields & { id?: string },
  now = Date.now(),
  opts?: SchedulerOptions,
): Record<RatingValue, string> {
  const card = toFsrsCard(fields);
  const nowDate = new Date(now);
  const options = opts ?? DEFAULT_SCHEDULER_OPTIONS;
  const outcomes = getScheduler(options).repeat(card, nowDate);
  const due = (r: Grade) => clampToMaximum(outcomes[r].card, now, options).due.getTime();
  return {
    1: formatInterval(due(Rating.Again), now),
    2: formatInterval(due(Rating.Hard), now),
    3: formatInterval(due(Rating.Good), now),
    4: formatInterval(due(Rating.Easy), now),
  };
}

export function scheduleReview(
  fields: CardFsrsFields & { id?: string },
  rating: RatingValue,
  now = Date.now(),
  opts?: SchedulerOptions,
): { next: CardFsrsFields; stateBefore: number; stateAfter: number } {
  const card = toFsrsCard(fields);
  const nowDate = new Date(now);
  const grade = toFsrsGrade(rating);
  const options = opts ?? DEFAULT_SCHEDULER_OPTIONS;
  const record = getScheduler(options).next(card, nowDate, grade);
  const updated = clampToMaximum(record.card, now, options);

  return {
    stateBefore: fields.state,
    stateAfter: updated.state,
    next: {
      due: updated.due.getTime(),
      stability: updated.stability,
      difficulty: updated.difficulty,
      elapsedDays: updated.elapsed_days,
      scheduledDays: updated.scheduled_days,
      learningSteps: updated.learning_steps,
      reps: updated.reps,
      lapses: updated.lapses,
      state: updated.state,
      lastReview: now,
    },
  };
}
