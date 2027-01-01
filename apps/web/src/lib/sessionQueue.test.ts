import test from 'node:test';
import assert from 'node:assert/strict';
import { formatWait, msUntilShowable, pickWaiting, practiceRepeatAt, type WaitingCard } from './sessionQueue';

const MIN = 60_000;
const NOW = 1_000_000;
const w = (due: number, card = 'c'): WaitingCard<string> => ({ card, due, fromIdx: 0 });

test('a due waiting card goes before the next card of the queue', () => {
  assert.equal(pickWaiting([w(NOW + 5 * MIN, 'later'), w(NOW - 1, 'due')], 3, 10, NOW, 20 * MIN), 1);
});

test('a waiting card that is not due yet waits while other cards are left', () => {
  assert.equal(pickWaiting([w(NOW + MIN)], 3, 10, NOW, 20 * MIN), -1);
});

test('at the end of the queue, the learn ahead limit shows a card early', () => {
  assert.equal(pickWaiting([w(NOW + 10 * MIN)], 10, 10, NOW, 20 * MIN), 0);
  assert.equal(pickWaiting([w(NOW + 30 * MIN)], 10, 10, NOW, 20 * MIN), -1);
  assert.equal(pickWaiting([w(NOW + MIN)], 10, 10, NOW, 0), -1, 'limit 0: always wait');
  assert.equal(pickWaiting([w(NOW)], 10, 10, NOW, 0), 0, 'limit 0: shown when due');
});

test('the earliest waiting card comes first', () => {
  assert.equal(pickWaiting([w(NOW + 9 * MIN, 'b'), w(NOW + 2 * MIN, 'a')], 5, 5, NOW, 20 * MIN), 1);
});

test('in Free Practice, a forgotten card comes back after ten others, or last', () => {
  assert.equal(practiceRepeatAt(0, 264), 11);
  assert.equal(practiceRepeatAt(2, 5), 5);
  assert.equal(practiceRepeatAt(4, 5), 5, 'the last card comes straight back');
});

test('time until a waiting card can be shown, and its label', () => {
  assert.equal(msUntilShowable([], NOW, 0), null);
  assert.equal(msUntilShowable([w(NOW + 30 * MIN)], NOW, 20 * MIN), 10 * MIN);
  assert.equal(msUntilShowable([w(NOW + 5 * MIN)], NOW, 20 * MIN), 0);
  assert.equal(formatWait(30_000), 'in 1 min');
  assert.equal(formatWait(25 * MIN), 'in 25 min');
  assert.equal(formatWait(130 * MIN), 'in 2 h 10 min');
  assert.equal(formatWait(120 * MIN), 'in 2 h');
});
