import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialFsrsFields, formatInterval, previewIntervals, scheduleReview } from './fsrs.js';

test('FSRS previewIntervals returns formatted labels for all 4 ratings', () => {
  const now = Date.now();
  const initial = createInitialFsrsFields(now);
  const previews = previewIntervals(initial, now);

  assert.ok(previews[1].startsWith('in '));
  assert.ok(previews[2].startsWith('in '));
  assert.ok(previews[3].startsWith('in '));
  assert.ok(previews[4].startsWith('in '));
});

test('FSRS scheduleReview advances card state and schedules future due date on Good/Easy', () => {
  const now = Date.now();
  const initial = createInitialFsrsFields(now);
  const { next, stateBefore, stateAfter } = scheduleReview(initial, 4, now);

  assert.equal(stateBefore, 0);
  assert.notEqual(stateAfter, 0);
  assert.equal(next.reps, 1);
  assert.ok(next.due > now);
});

function matureCard(now: number) {
  // A card answered Good many times, 30 days apart.
  let fields = createInitialFsrsFields(now - 400 * 86_400_000);
  let t = now - 400 * 86_400_000;
  for (let i = 0; i < 8; i++) {
    fields = scheduleReview(fields, 3, t).next;
    t = Math.max(t + 60_000, fields.due);
  }
  return { fields, at: t };
}

test('FSRS respects the maximum interval setting', () => {
  const { fields, at } = matureCard(Date.now());
  const capped = scheduleReview(fields, 4, at, { desiredRetention: 0.9, maximumIntervalDays: 10 });
  assert.ok(capped.next.scheduledDays <= 10, `got ${capped.next.scheduledDays}`);
});

test('FSRS fuzz spreads the intervals of identical cards', () => {
  const { fields, at } = matureCard(Date.now());
  const days = new Set<number>();
  for (let i = 0; i < 20; i++) {
    days.add(scheduleReview({ ...fields, id: `crd_${i}` }, 3, at).next.scheduledDays);
  }
  assert.ok(days.size > 1, `all 20 intervals were ${[...days][0]} days`);
});

test('the interval shown before an answer is the interval the answer gives (fuzz seeded by card, as in Anki)', () => {
  const { fields, at } = matureCard(Date.now());
  for (let i = 0; i < 50; i++) {
    const card = { ...fields, id: `crd_${i}` };
    const shown = previewIntervals(card, at);
    // The user answers 30 seconds later.
    const answeredAt = at + 30_000;
    for (const rating of [2, 3, 4] as const) {
      const { next } = scheduleReview(card, rating, answeredAt);
      assert.equal(formatInterval(next.due, answeredAt), shown[rating], `card ${i}, rating ${rating}`);
    }
  }
});

test('a higher desired retention gives shorter intervals', () => {
  const { fields, at } = matureCard(Date.now());
  const low = scheduleReview(fields, 3, at, { desiredRetention: 0.8, maximumIntervalDays: 36500 });
  const high = scheduleReview(fields, 3, at, { desiredRetention: 0.95, maximumIntervalDays: 36500 });
  assert.ok(high.next.scheduledDays < low.next.scheduledDays);
});
