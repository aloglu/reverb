import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateStudyCards, studyDayBounds, type DoneToday, type PlanCandidate } from './studyPlan.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY_END = NOW + 6 * 60 * 60 * 1000;
const LIMITS = { newCardsPerDay: 20, reviewsPerDay: 200 };

function cardsOf(stackId: string, state: number, n: number, due = NOW - 1000): PlanCandidate[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${stackId}-${state}-${i}`, stackId, state, due, createdAt: i }));
}
const none = new Map<string, DoneToday>();

test('new cards stop at the daily new-card limit', () => {
  const picked = allocateStudyCards(cardsOf('a', 0, 30), none, LIMITS, false, NOW, DAY_END);
  assert.equal(picked.length, 20);
});

test('new cards count toward the review limit, and reviews come first', () => {
  const candidates = [...cardsOf('a', 2, 10), ...cardsOf('a', 0, 30)];
  const picked = allocateStudyCards(candidates, none, { newCardsPerDay: 20, reviewsPerDay: 25 }, false, NOW, DAY_END);
  assert.equal(picked.length, 25);
  assert.ok(picked.slice(0, 10).every((id) => id.startsWith('a-2-')));
});

test("today's answers use up the limits", () => {
  const done = new Map([['a', { newDone: 15, reviewsDone: 0 }]]);
  const picked = allocateStudyCards(cardsOf('a', 0, 30), done, LIMITS, false, NOW, DAY_END);
  assert.equal(picked.length, 5);
});

test('each stack has its own limits, and "all stacks" also caps the total', () => {
  const candidates = [...cardsOf('a', 0, 30), ...cardsOf('b', 0, 30)];
  assert.equal(allocateStudyCards(candidates, none, LIMITS, false, NOW, DAY_END).length, 40);
  assert.equal(allocateStudyCards(candidates, none, LIMITS, true, NOW, DAY_END).length, 20);
});

test('same-day learning cards are always shown; reviews due later today count, tomorrow does not', () => {
  const candidates = [
    ...cardsOf('a', 1, 3),
    ...cardsOf('a', 2, 2, DAY_END - 1),
    ...cardsOf('a', 2, 2, DAY_END + 1),
  ];
  const zero = { newCardsPerDay: 0, reviewsPerDay: 0 };
  assert.equal(allocateStudyCards(candidates, none, zero, true, NOW, DAY_END).length, 3);
  assert.equal(allocateStudyCards(candidates, none, LIMITS, true, NOW, DAY_END).length, 5);
});

test('the study day starts at 4 AM local time', () => {
  // 03:30 in Istanbul (UTC+3) still belongs to the day that started yesterday at 04:00.
  const ist = studyDayBounds(Date.UTC(2026, 11, 4, 0, 30), 'Europe/Istanbul');
  assert.equal(ist.start, Date.UTC(2026, 11, 3, 1));
  assert.equal(ist.end, Date.UTC(2026, 11, 4, 1));

  // On the day New York leaves daylight-saving time, the study day is 25 hours long.
  const ny = studyDayBounds(Date.UTC(2026, 9, 31, 20), 'America/New_York');
  assert.equal(ny.start, Date.UTC(2026, 9, 31, 8));
  assert.equal(ny.end, Date.UTC(2026, 10, 1, 9));

  // An unknown zone falls back to UTC.
  const bad = studyDayBounds(Date.UTC(2026, 11, 4, 12), 'Not/AZone');
  assert.equal(bad.start, Date.UTC(2026, 11, 4, 4));
});
