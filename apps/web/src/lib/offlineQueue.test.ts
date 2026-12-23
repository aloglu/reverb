import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearPendingReviews,
  createClientReviewId,
  enqueueReview,
  flushPendingReviews,
  getPendingReviewCount,
  removePendingReview,
} from './offlineQueue';

function installMockStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, val: string) => {
      store.set(key, String(val));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  return store;
}

test('offlineQueue enqueues, sends clientReviewId on flush, and handles permanent vs transient errors', async () => {
  installMockStorage();
  clearPendingReviews();

  const idOk = createClientReviewId();
  const idGone = createClientReviewId();
  const idRetry = createClientReviewId();

  enqueueReview({
    cardId: 'crd_ok',
    rating: 3,
    mode: 'fsrs',
    recallMode: 'flip',
    elapsedMs: 1200,
    clientReviewedAt: 1700000000000,
    clientReviewId: idOk,
  });
  enqueueReview({
    cardId: 'crd_gone',
    rating: 1,
    mode: 'fsrs',
    recallMode: 'flip',
    elapsedMs: 800,
    clientReviewedAt: 1700000001000,
    clientReviewId: idGone,
  });
  enqueueReview({
    cardId: 'crd_retry',
    rating: 4,
    mode: 'free',
    recallMode: 'type',
    elapsedMs: 900,
    clientReviewedAt: 1700000002000,
    clientReviewId: idRetry,
  });

  assert.equal(getPendingReviewCount(), 3);

  const sentBodies: Record<string, unknown>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sentBodies.push(body);
    if (body.cardId === 'crd_ok') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (body.cardId === 'crd_gone') {
      return new Response(JSON.stringify({ error: 'Card not found.' }), { status: 404 });
    }
    return new Response(JSON.stringify({ error: 'Server error' }), { status: 503 });
  }) as typeof fetch;

  try {
    const flushed = await flushPendingReviews();
    assert.deepEqual(flushed, { sent: 1, refused: 1 });
    assert.equal(sentBodies.length, 3);
    assert.equal(sentBodies[0].clientReviewId, idOk);
    assert.equal(sentBodies[1].clientReviewId, idGone);
    assert.equal(sentBodies[2].clientReviewId, idRetry);
    // crd_ok succeeded, crd_gone (404) dropped, crd_retry (503) kept
    assert.equal(getPendingReviewCount(), 1);
  } finally {
    globalThis.fetch = originalFetch;
    clearPendingReviews();
  }
});

test('offlineQueue serializes concurrent flushes and preserves reviews enqueued mid-flush', async () => {
  installMockStorage();
  clearPendingReviews();

  enqueueReview({
    cardId: 'crd_first',
    rating: 3,
    mode: 'fsrs',
    recallMode: 'flip',
    elapsedMs: 1000,
    clientReviewedAt: 1700000010000,
    clientReviewId: 'crev_first',
  });

  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    // Enqueue a second review while the first flush is still in flight
    if (fetchCalls === 1) {
      enqueueReview({
        cardId: 'crd_second',
        rating: 2,
        mode: 'fsrs',
        recallMode: 'flip',
        elapsedMs: 500,
        clientReviewedAt: 1700000020000,
        clientReviewId: 'crev_second',
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const [a, b] = await Promise.all([flushPendingReviews(), flushPendingReviews()]);
    assert.deepEqual(a, { sent: 1, refused: 0 });
    assert.deepEqual(b, { sent: 1, refused: 0 });
    assert.equal(fetchCalls, 1);
    assert.equal(getPendingReviewCount(), 1);
  } finally {
    globalThis.fetch = originalFetch;
    clearPendingReviews();
  }
});

test('removePendingReview cancels a queued review by clientReviewId', () => {
  installMockStorage();
  clearPendingReviews();

  enqueueReview({
    cardId: 'crd_a',
    rating: 1,
    mode: 'fsrs',
    recallMode: 'flip',
    elapsedMs: 400,
    clientReviewedAt: 1700000030000,
    clientReviewId: 'crev_cancel_me',
  });
  enqueueReview({
    cardId: 'crd_b',
    rating: 3,
    mode: 'fsrs',
    recallMode: 'flip',
    elapsedMs: 500,
    clientReviewedAt: 1700000031000,
    clientReviewId: 'crev_keep_me',
  });

  assert.equal(removePendingReview('crev_missing'), false);
  assert.equal(removePendingReview('crev_cancel_me'), true);
  assert.equal(getPendingReviewCount(), 1);
  clearPendingReviews();
});
