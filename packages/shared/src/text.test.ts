import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCloze,
  hasClozeBlanks,
  extractClozeAnswers,
  stripClozeSyntax,
  diffTypedRecall,
} from './text.js';

test('parseCloze handles multiple {{word}} blanks and preserves brackets', () => {
  const input = 'Use arr[0] to {{access}} the {{first}} element.';
  const segments = parseCloze(input);

  assert.equal(hasClozeBlanks(input), true);
  assert.deepEqual(extractClozeAnswers(input), ['access', 'first']);
  assert.equal(stripClozeSyntax(input), 'Use arr[0] to access the first element.');
  assert.deepEqual(segments, [
    { type: 'text', value: 'Use arr[0] to ' },
    { type: 'blank', value: 'access', index: 0 },
    { type: 'text', value: ' the ' },
    { type: 'blank', value: 'first', index: 1 },
    { type: 'text', value: ' element.' },
  ]);
});

test('diffTypedRecall normalizes case and punctuation', () => {
  const res = diffTypedRecall('  Gloss over! ', 'gloss over');
  assert.equal(res.exactMatch, true);
  assert.deepEqual(res.parts, [{ kind: 'match', text: 'gloss over' }]);
});

test('diffTypedRecall produces character diff for typos', () => {
  const res = diffTypedRecall('recieve', 'receive');
  assert.equal(res.exactMatch, false);
  assert.ok(res.parts.some((p) => p.kind === 'extra'));
  assert.ok(res.parts.some((p) => p.kind === 'missing'));
});

test('leech warning shows at 8 lapses and again every 4 lapses after', async () => {
  const { isLeechWarning } = await import('./schemas.js');
  const warned = Array.from({ length: 21 }, (_, n) => n).filter((n) => isLeechWarning(n));
  assert.deepEqual(warned, [8, 12, 16, 20]);
});
