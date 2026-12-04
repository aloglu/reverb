import { fsrs, type FSRSState } from 'ts-fsrs';
import type { AnkiRevlog } from './reader.js';

/**
 * FSRS memory state (stability, difficulty) for a card that has none in its
 * package, computed as Anki computes it when FSRS is turned on: replay the
 * review history, or, with no usable history, convert the SM-2 values.
 * Source: Anki rslib/src/scheduler/fsrs/{memory_state,params}.rs and
 * fsrs-rs 6.6.2 (the version Anki uses) inference.rs.
 */

const S_MIN = 0.001;
const D_MIN = 1;
const D_MAX = 10;
const DAY = 86_400;

const engines = new Map<string, ReturnType<typeof fsrs>>();
export function engineFor(params: number[] | null) {
  const key = params ? params.join(',') : 'default';
  let engine = engines.get(key);
  if (!engine) {
    engine = fsrs(params ? { w: params } : {});
    engines.set(key, engine);
  }
  return engine;
}

/** fsrs-rs memory_state_from_sm2. */
export function memoryFromSm2(
  params: number[] | null,
  easeFactor: number,
  interval: number,
  retention = 0.9,
): FSRSState {
  const w = engineFor(params).parameters.w;
  const decay = -w[20];
  const factor = 0.9 ** (1 / decay) - 1;
  const stability = (Math.max(interval, S_MIN) * factor) / (retention ** (1 / decay) - 1);
  const difficulty =
    11 - (easeFactor - 1) / (Math.exp(w[8]) * stability ** -w[9] * Math.expm1((1 - retention) * w[10]));
  return { stability, difficulty: Math.min(D_MAX, Math.max(D_MIN, difficulty)) };
}

const hasRating = (e: AnkiRevlog) => e.ease > 0;
const isCramming = (e: AnkiRevlog) => e.type === 3 && e.factor === 0;
const isReset = (e: AnkiRevlog) => e.type === 4 && e.factor === 0;
const affectsScheduling = (e: AnkiRevlog) => hasRating(e) && !isCramming(e);

/** Anki reviews_for_fsrs (not training) and fsrs_item_for_memory_state, then the FSRS replay. */
export function memoryFromHistory(
  params: number[] | null,
  history: AnkiRevlog[],
  nextDayAt: number,
  historicalRetention = 0.9,
): FSRSState | null {
  if (history.length === 0) return null;
  let entries = [...history].sort((a, b) => a.id - b.id);
  let firstOfLastLearn: number | null = null;
  let firstUserGrade: number | null = null;
  let complete = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (isCramming(e)) continue;
    const interday = e.ivl >= 1 || e.ivl <= -DAY;
    if (hasRating(e) && interday) firstUserGrade = i;
    if (hasRating(e) && e.type === 0) {
      firstOfLastLearn = i;
      complete = true;
    } else if (isReset(e)) {
      if (firstOfLastLearn !== null) {
        complete = true;
        break;
      } else if (firstUserGrade !== null) {
        complete = false;
        break;
      } else return null;
    } else if (firstOfLastLearn !== null) {
      break;
    }
  }
  if (firstOfLastLearn !== null) entries = entries.slice(firstOfLastLearn);
  else if (firstUserGrade !== null) entries = entries.slice(firstUserGrade);
  else return null;

  entries = entries.filter(affectsScheduling);
  if (entries.length === 0) return null;
  const daysElapsed = (e: AnkiRevlog) => Math.max(0, Math.floor((nextDayAt - Math.floor(e.id / 1000)) / DAY));
  const reviews = entries.map((e, i) => ({
    rating: e.ease,
    deltaT: i === 0 ? 0 : daysElapsed(entries[i - 1]) - daysElapsed(e),
  }));

  const engine = engineFor(params);
  let state: FSRSState | null = null;
  let start = 0;
  if (!complete) {
    // Truncated history: start from the SM-2 values of the first graded review.
    const first = entries[0];
    const ease = (first.factor === 0 ? 2500 : first.factor) / 1000;
    state = memoryFromSm2(params, ease, Math.max(1, first.ivl), historicalRetention);
    if (ease <= 1.1) state = { ...state, difficulty: (ease - 0.1) * 9 + 1 };
    start = 1;
  }
  for (let i = start; i < reviews.length; i++) {
    state = engine.next_state(state, reviews[i].deltaT, reviews[i].rating);
  }
  return state;
}
