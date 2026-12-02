import type { RatingValue, RecallMode, StudyMode } from '@reverb/shared';
import { apiFetch } from './api';

export interface QueuedReview {
  id: string;
  cardId: string;
  rating: RatingValue;
  mode: StudyMode;
  recallMode: RecallMode;
  elapsedMs: number;
  clientReviewedAt: number;
}

const STORAGE_KEY = 'reverb:pending-reviews:v1';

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
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Storage unavailable
  }
}

export function getPendingReviewCount(): number {
  return readQueue().length;
}

export function enqueueReview(item: Omit<QueuedReview, 'id'>): void {
  const queue = readQueue();
  queue.push({ ...item, id: `${item.cardId}:${item.clientReviewedAt}` });
  writeQueue(queue);
}

/**
 * Attempts to flush any queued review submissions from flaky mobile connections.
 * Returns the number of successfully synced reviews.
 */
export async function flushPendingReviews(): Promise<number> {
  const queue = readQueue();
  if (queue.length === 0) return 0;

  const remaining: QueuedReview[] = [];
  let flushed = 0;

  for (const item of queue) {
    try {
      await apiFetch('/api/study/review', {
        method: 'POST',
        body: JSON.stringify({
          cardId: item.cardId,
          rating: item.rating,
          mode: item.mode,
          recallMode: item.recallMode,
          elapsedMs: item.elapsedMs,
          clientReviewedAt: item.clientReviewedAt,
        }),
      });
      flushed++;
    } catch {
      remaining.push(item);
    }
  }

  writeQueue(remaining);
  return flushed;
}
