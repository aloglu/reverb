import type { RatingValue, RecallMode, StudyMode } from '@reverb/shared';

export interface QueuedReview {
  id: string;
  /** Older saved answers do not carry an account ID. */
  userId?: string;
  clientReviewId?: string;
  cardId: string;
  rating: RatingValue;
  mode: StudyMode;
  recallMode: RecallMode;
  elapsedMs: number;
  clientReviewedAt: number;
}

export function createClientReviewId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `crev_${crypto.randomUUID()}`;
  }
  return `crev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

const STORAGE_KEY = 'reverb:pending-reviews:v1';
const inFlight = new Map<string, Promise<FlushResult>>();

export interface FlushResult {
  /** Answers that the server saved. */
  sent: number;
  /** Answers that the server can never save, because their card is gone. */
  refused: number;
}

/** What to do with an answer that the server did not save, by the status of the reply (0: no reply). */
export function afterFailure(status: number): 'keep' | 'sign-in' | 'refused' {
  if (status === 401) return 'sign-in';
  return status === 400 || status === 404 ? 'refused' : 'keep';
}

function readQueue(): QueuedReview[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedReview[]) : [];
  } catch {
    return [];
  }
}

function writeQueue(items: QueuedReview[]): void {
  try {
    if (items.length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    }
  } catch {
    // Storage unavailable
  }
}

function belongsTo(item: QueuedReview, userId: string): boolean {
  return !item.userId || item.userId === userId;
}

export function getPendingReviewCount(userId?: string): number {
  const queue = readQueue();
  return userId ? queue.filter((item) => belongsTo(item, userId)).length : queue.length;
}

export function clearPendingReviews(userId: string): void {
  writeQueue(readQueue().filter((item) => !belongsTo(item, userId)));
}

/**
 * Takes back an answer that is still on this device. False if it is not here: then the server has it.
 * Waits for answers on their way first, because one of them can be this one.
 */
export async function removePendingReview(clientReviewId: string, userId: string): Promise<boolean> {
  while (inFlight.has(userId)) await inFlight.get(userId);
  const queue = readQueue();
  const next = queue.filter((item) => item.clientReviewId !== clientReviewId && item.id !== clientReviewId);
  if (next.length === queue.length) return false;
  writeQueue(next);
  return true;
}

export function enqueueReview(item: Omit<QueuedReview, 'id'> & { userId: string }): void {
  const queue = readQueue();
  const clientReviewId = item.clientReviewId || createClientReviewId();
  queue.push({ ...item, clientReviewId, id: clientReviewId });
  writeQueue(queue);
}

/**
 * Attempts to flush any queued review submissions from flaky mobile connections.
 * Serialized with an in-flight lock so concurrent callers never duplicate reviews.
 */
export function flushPendingReviews(userId: string): Promise<FlushResult> {
  const flushing = inFlight.get(userId);
  if (flushing) return flushing;
  const task = runFlush(userId).finally(() => inFlight.delete(userId));
  inFlight.set(userId, task);
  return task;
}

async function runFlush(userId: string): Promise<FlushResult> {
  const snapshot = readQueue().filter((item) => belongsTo(item, userId));
  if (snapshot.length === 0) return { sent: 0, refused: 0 };

  const processedIds = new Set<string>();
  let sent = 0;
  let refused = 0;

  for (const item of snapshot) {
    try {
      const res = await fetch('/api/study/review', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userId,
          cardId: item.cardId,
          rating: item.rating,
          mode: item.mode,
          recallMode: item.recallMode,
          elapsedMs: item.elapsedMs,
          clientReviewedAt: item.clientReviewedAt,
          clientReviewId: item.clientReviewId ?? item.id,
        }),
      });
      if (res.ok) {
        sent++;
      } else if (afterFailure(res.status) === 'refused') {
        // The card is gone: sending again cannot help.
        refused++;
      } else {
        // Stop on a session change or a temporary failure. Preserve answer order.
        break;
      }
      processedIds.add(item.id);
    } catch {
      break;
    }
  }

  // Keep answers queued during the request and answers for other accounts.
  if (processedIds.size) writeQueue(readQueue().filter((item) => !processedIds.has(item.id)));
  return { sent, refused };
}
