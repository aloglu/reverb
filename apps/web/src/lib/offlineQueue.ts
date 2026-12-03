import type { RatingValue, RecallMode, StudyMode } from '@reverb/shared';

export interface QueuedReview {
  id: string;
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
let inFlightFlush: Promise<number> | null = null;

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

export function getPendingReviewCount(): number {
  return readQueue().length;
}

export function clearPendingReviews(): void {
  writeQueue([]);
}

export function removePendingReview(clientReviewId: string): boolean {
  const queue = readQueue();
  const next = queue.filter((item) => item.clientReviewId !== clientReviewId && item.id !== clientReviewId);
  if (next.length === queue.length) return false;
  writeQueue(next);
  return true;
}

export function enqueueReview(item: Omit<QueuedReview, 'id'>): void {
  const queue = readQueue();
  const clientReviewId = item.clientReviewId || createClientReviewId();
  queue.push({ ...item, clientReviewId, id: clientReviewId });
  writeQueue(queue);
}

/**
 * Attempts to flush any queued review submissions from flaky mobile connections.
 * Serialized with an in-flight lock so concurrent callers never duplicate reviews.
 */
export function flushPendingReviews(): Promise<number> {
  if (inFlightFlush) return inFlightFlush;
  inFlightFlush = runFlush().finally(() => {
    inFlightFlush = null;
  });
  return inFlightFlush;
}

async function runFlush(): Promise<number> {
  const snapshot = readQueue();
  if (snapshot.length === 0) return 0;

  const processedIds = new Set<string>();
  const retryIds = new Set<string>();
  let flushed = 0;

  for (const item of snapshot) {
    processedIds.add(item.id);
    try {
      const res = await fetch('/api/study/review', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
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
        flushed++;
      } else if (res.status === 400 || res.status === 404) {
        // Permanent error (e.g. card deleted) — drop from queue instead of looping forever
      } else {
        retryIds.add(item.id);
      }
    } catch {
      retryIds.add(item.id);
    }
  }

  // Merge with any new reviews enqueued while the flush was running
  const latest = readQueue();
  const nextQueue = latest.filter((item) => !processedIds.has(item.id) || retryIds.has(item.id));
  writeQueue(nextQueue);
  return flushed;
}
