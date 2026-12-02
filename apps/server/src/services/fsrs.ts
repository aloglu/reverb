import { fsrs, createEmptyCard, Rating, type Card as FsrsCard, type Grade, type State } from 'ts-fsrs';
import type { RatingValue } from '@reverb/shared';

const scheduler = fsrs({ enable_fuzz: false });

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

export function toFsrsCard(fields: CardFsrsFields): FsrsCard {
  return {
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

export function previewIntervals(fields: CardFsrsFields, now = Date.now()): Record<RatingValue, string> {
  const card = toFsrsCard(fields);
  const nowDate = new Date(now);
  const outcomes = scheduler.repeat(card, nowDate);
  return {
    1: formatInterval(outcomes[Rating.Again].card.due.getTime(), now),
    2: formatInterval(outcomes[Rating.Hard].card.due.getTime(), now),
    3: formatInterval(outcomes[Rating.Good].card.due.getTime(), now),
    4: formatInterval(outcomes[Rating.Easy].card.due.getTime(), now),
  };
}

export function scheduleReview(
  fields: CardFsrsFields,
  rating: RatingValue,
  now = Date.now(),
): { next: CardFsrsFields; stateBefore: number; stateAfter: number } {
  const card = toFsrsCard(fields);
  const nowDate = new Date(now);
  const grade = toFsrsGrade(rating);
  const record = scheduler.next(card, nowDate, grade);
  const updated = record.card;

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
