/**
 * Cards answered with a short learning step ("Again") come back in the same
 * session:
 * - A waiting card that is due goes in front of the next card.
 * - When no other cards are left, a waiting card that is due within the learn
 *   ahead limit is shown early.
 * - A card that is due later waits. The session shows when it comes back.
 */
export interface WaitingCard<T> {
  card: T;
  /** When the card is due again, in ms since 1970. */
  due: number;
  /** The queue position of the answer that sent the card back (for undo). */
  fromIdx: number;
}

/**
 * The waiting card to show at `nextIdx`, or -1 to show the next card of the queue
 * (or the end of the session). `queueLength` is the queue length before any insert.
 */
export function pickWaiting<T>(
  waiting: WaitingCard<T>[],
  nextIdx: number,
  queueLength: number,
  now: number,
  learnAheadMs: number,
): number {
  if (waiting.length === 0) return -1;
  let first = 0;
  for (let i = 1; i < waiting.length; i++) if (waiting[i].due < waiting[first].due) first = i;
  const due = waiting[first].due;
  if (due <= now) return first;
  if (nextIdx >= queueLength && due <= now + learnAheadMs) return first;
  return -1;
}

/** Free Practice: how many other cards come before a card answered "Again" is shown again. */
const PRACTICE_GAP = 10;

/** The queue position where a practice card answered "Again" at `idx` comes back. With few cards left, it comes last. */
export function practiceRepeatAt(idx: number, queueLength: number): number {
  return Math.min(idx + 1 + PRACTICE_GAP, queueLength);
}

/** Milliseconds until the first waiting card can be shown at the end of a session. */
export function msUntilShowable<T>(waiting: WaitingCard<T>[], now: number, learnAheadMs: number): number | null {
  if (waiting.length === 0) return null;
  const due = Math.min(...waiting.map((w) => w.due));
  return Math.max(0, due - learnAheadMs - now);
}

/** "in 25 min", "in 2 h 10 min": when a waiting card comes back. */
export function formatWait(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  if (mins < 60) return `in ${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `in ${h} h` : `in ${h} h ${m} min`;
}
