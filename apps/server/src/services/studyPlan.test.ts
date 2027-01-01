import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateStudyCards, countBucketsByStudyDay, safeTimeZone, studyDayBounds, studyDayKey, type DoneToday, type PlanCandidate } from './studyPlan.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY_END = NOW + 6 * 60 * 60 * 1000;
const LIMITS = { newPerDay: 20, reviewsPerDay: 200 };
const every = (l: { newPerDay: number; reviewsPerDay: number }) => () => l;

function cardsOf(stackId: string, state: number, n: number, due = NOW - 1000): PlanCandidate[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${stackId}-${state}-${i}`, stackId, state, due, createdAt: i }));
}
const none = new Map<string, DoneToday>();

test('new cards stop at the daily new-card limit', () => {
  const picked = allocateStudyCards(cardsOf('a', 0, 30), none, every(LIMITS), null, NOW, DAY_END);
  assert.equal(picked.length, 20);
});

test('new cards count toward the review limit, and reviews come first', () => {
  const candidates = [...cardsOf('a', 2, 10), ...cardsOf('a', 0, 30)];
  const picked = allocateStudyCards(candidates, none, every({ newPerDay: 20, reviewsPerDay: 25 }), null, NOW, DAY_END);
  assert.equal(picked.length, 25);
  assert.ok(picked.slice(0, 10).every((id) => id.startsWith('a-2-')));
});

test("today's answers use up the limits", () => {
  const done = new Map([['a', { newDone: 15, reviewsDone: 0 }]]);
  const picked = allocateStudyCards(cardsOf('a', 0, 30), done, every(LIMITS), null, NOW, DAY_END);
  assert.equal(picked.length, 5);
});

test('each stack has its own limits, and "all stacks" also caps the total', () => {
  const candidates = [...cardsOf('a', 0, 30), ...cardsOf('b', 0, 30)];
  assert.equal(allocateStudyCards(candidates, none, every(LIMITS), null, NOW, DAY_END).length, 40);
  assert.equal(allocateStudyCards(candidates, none, every(LIMITS), LIMITS, NOW, DAY_END).length, 20);
});

test('same-day learning cards are always shown; reviews due later today count, tomorrow does not', () => {
  const candidates = [
    ...cardsOf('a', 1, 3),
    ...cardsOf('a', 2, 2, DAY_END - 1),
    ...cardsOf('a', 2, 2, DAY_END + 1),
  ];
  const zero = { newPerDay: 0, reviewsPerDay: 0 };
  assert.equal(allocateStudyCards(candidates, none, every(zero), zero, NOW, DAY_END).length, 3);
  assert.equal(allocateStudyCards(candidates, none, every(LIMITS), LIMITS, NOW, DAY_END).length, 5);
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

test('each stack uses its own preset limits; "all stacks" is capped by the Default preset', () => {
  const candidates = [...cardsOf('a', 0, 30), ...cardsOf('b', 0, 30)];
  const limitsFor = (stackId: string) =>
    stackId === 'a' ? { newPerDay: 5, reviewsPerDay: 200 } : { newPerDay: 15, reviewsPerDay: 200 };
  const own = allocateStudyCards(candidates, none, limitsFor, null, NOW, DAY_END);
  assert.equal(own.filter((id) => id.startsWith('a-')).length, 5);
  assert.equal(own.filter((id) => id.startsWith('b-')).length, 15);
  assert.equal(allocateStudyCards(candidates, none, limitsFor, { newPerDay: 10, reviewsPerDay: 200 }, NOW, DAY_END).length, 10);
});

test('countBucketsByStudyDay matches studyDayKey across clock changes and zones', () => {
  const BUCKET_MS = 15 * 60 * 1000;
  const zones = ['America/New_York', 'Australia/Lord_Howe', 'Asia/Kathmandu', 'UTC'];
  // 10 days spanning spring and fall clock changes in both hemispheres.
  const windows = [
    Date.UTC(2026, 2, 4),  // March (America/New_York spring forward Mar 8)
    Date.UTC(2026, 3, 1),  // April (Australia/Lord_Howe fall back Apr 5)
    Date.UTC(2026, 8, 30), // October (Australia/Lord_Howe spring forward Oct 4)
    Date.UTC(2026, 9, 28), // November (America/New_York fall back Nov 1)
  ];
  const rows: { bucket: number; n: number }[] = [];
  for (const start of windows) {
    const first = Math.floor(start / BUCKET_MS);
    for (let i = 0; i < 10 * 96; i++) {
      rows.push({ bucket: first + i, n: (i % 3) + 1 });
    }
  }
  // Unsorted order too, to verify order independence.
  const shuffled = [...rows].reverse();

  for (const zone of zones) {
    const expected = new Map<string, number>();
    for (const r of rows) {
      const key = studyDayKey(r.bucket * BUCKET_MS, zone);
      expected.set(key, (expected.get(key) ?? 0) + r.n);
    }
    assert.deepEqual(countBucketsByStudyDay(shuffled, zone, BUCKET_MS), expected, zone);
  }
  assert.equal(safeTimeZone('Invalid/Zone_1'), 'UTC');
  assert.equal(safeTimeZone('America/New_York'), 'America/New_York');
});
