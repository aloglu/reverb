import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clozeSegments, segmentsToText } from './cloze';

test('stored text splits into plain parts and hidden words, and joins back the same', () => {
  const text = 'The {{nucleus}} holds the {{DNA}}.';
  const segs = clozeSegments(text);
  assert.deepEqual(segs, [
    { text: 'The ', blank: false },
    { text: 'nucleus', blank: true },
    { text: ' holds the ', blank: false },
    { text: 'DNA', blank: true },
    { text: '.', blank: false },
  ]);
  assert.equal(segmentsToText(segs), text);
});

test('text with no hidden word is one plain part; empty text has no parts', () => {
  assert.deepEqual(clozeSegments('What is ATP?'), [{ text: 'What is ATP?', blank: false }]);
  assert.deepEqual(clozeSegments(''), []);
});

test('a hidden word at the start or the end, and two side by side', () => {
  assert.deepEqual(
    clozeSegments('{{a}}{{b}} c {{d}}').map((s) => s.blank),
    [true, true, false, true],
  );
});
