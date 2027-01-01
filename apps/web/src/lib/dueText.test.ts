import test from 'node:test';
import assert from 'node:assert/strict';
import { dueText } from './dueText';

const local = (y: number, m: number, d: number, hh: number, mm = 0) => new Date(y, m - 1, d, hh, mm, 0, 0).getTime();

test('dueText shows Due at <time> before the next 4 AM study day end, and Due tomorrow / Due <date> after', () => {
  // 11:50 PM: a learning card just after midnight (12:05 AM) or at 3:59 AM is still in this study day.
  const late = local(2026, 5, 10, 23, 50);
  assert.equal(dueText(local(2026, 5, 10, 23, 55), late, 'en-US'), 'Due at 11:55 PM');
  assert.equal(dueText(local(2026, 5, 11, 0, 5), late, 'en-US'), 'Due at 12:05 AM');
  assert.equal(dueText(local(2026, 5, 11, 3, 59), late, 'en-US'), 'Due at 3:59 AM');
  assert.equal(dueText(local(2026, 5, 11, 4, 0), late, 'en-US'), 'Due tomorrow');
  assert.equal(dueText(local(2026, 5, 12, 4, 0), late, 'en-US'), 'Due May 12');

  // 1:30 AM (between midnight and 4 AM): 2:00 AM and 4:00 AM today both read as a time, next day is tomorrow.
  const early = local(2026, 5, 11, 1, 30);
  assert.equal(dueText(local(2026, 5, 11, 2, 0), early, 'en-US'), 'Due at 2:00 AM');
  assert.equal(dueText(local(2026, 5, 11, 4, 0), early, 'en-US'), 'Due at 4:00 AM');
  assert.equal(dueText(local(2026, 5, 12, 4, 0), early, 'en-US'), 'Due tomorrow');
  assert.equal(dueText(local(2026, 5, 13, 4, 0), early, 'en-US'), 'Due May 13');

  // Daytime (10:00 AM): tomorrow 4 AM is Due tomorrow, later is Due <date>.
  const day = local(2026, 5, 11, 10, 0);
  assert.equal(dueText(local(2026, 5, 11, 18, 40), day, 'en-US'), 'Due at 6:40 PM');
  assert.equal(dueText(local(2026, 5, 12, 4, 0), day, 'en-US'), 'Due tomorrow');
  assert.equal(dueText(local(2026, 5, 14, 4, 0), day, 'en-US'), 'Due May 14');
});
