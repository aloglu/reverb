import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialFsrsFields, previewIntervals, scheduleReview } from './fsrs.js';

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
