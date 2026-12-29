import test from 'node:test';
import assert from 'node:assert/strict';
import { createDuplicateFilter, createExactFilter, normalizeCardKey } from './duplicates.js';

test('normalizeCardKey handles Turkish letters, cloze markers, and punctuation', () => {
  assert.equal(normalizeCardKey('İstanbul'), normalizeCardKey('istanbul'));
  assert.equal(normalizeCardKey('{{mitokondri}}de enerji üretilir.'), normalizeCardKey('mitokondride enerji üretilir'));
  assert.notEqual(normalizeCardKey('ol'), normalizeCardKey('öl'));
  assert.notEqual(normalizeCardKey('şeker'), normalizeCardKey('seker'));
});

test('the duplicate filter drops stack duplicates, rephrased same-answer duplicates, and within-batch duplicates', () => {
  const isNew = createDuplicateFilter([
    { front: 'istanbul hangi kıtadadır', back: 'Avrupa ve Asya' },
    { front: 'Sivas Kongresi hangi tarihler arasında toplandı?', back: '4–11 Eylül 1919' },
  ]);
  const kept = [
    { front: 'İstanbul hangi kıtadadır?', back: 'Avrupa ve Asya' },
    { front: '{{Arduino}} nedir?', back: '' },
    { front: 'Arduino nedir', back: '' },
    { front: 'ESP32 nedir?', back: 'Wi-Fi ve Bluetooth destekli mikrodenetleyici' },
    { front: 'Sivas Kongresi hangi tarihte toplandı?', back: '4–11 Eylül 1919' },
    { front: 'Amasya Genelgesi hangi tarihte yayımlandı?', back: '22 Haziran 1919' },
    { front: 'Amasya Genelgesi hangi tarihte yayımlandı', back: '22 Haziran 1919' },
  ].filter(isNew);
  assert.deepEqual(
    kept.map((c) => c.front),
    ['{{Arduino}} nedir?', 'ESP32 nedir?', 'Amasya Genelgesi hangi tarihte yayımlandı?'],
  );
});

test('signs that change the meaning make a different card, and other punctuation does not', () => {
  const different = [['2 + 3', '2 × 3'], ['5-3', '5+3'], ['6/3', '6*3'], ['C++', 'C#'], ['C', 'C#'], ['x < 2', 'x > 2'], ['-5', '5']];
  for (const [a, b] of different) assert.notEqual(normalizeCardKey(a), normalizeCardKey(b), a + ' and ' + b);
  const same = [['2+3', '2 + 3 ?'], ['5 - 3', '5−3'], ['**well-known**', 'Well known!'], ['# Title', 'title'], ['COVID-19', 'COVID 19'], ['and/or', 'and or']];
  for (const [a, b] of same) assert.equal(normalizeCardKey(a), normalizeCardKey(b), a + ' and ' + b);
});

test('an import leaves out only the same front with the same back', () => {
  const isNew = createExactFilter([{ front: 'Bank', back: 'Ufer' }]);
  const file = [
    { front: 'bank', back: 'ufer.' },
    { front: 'Bank', back: 'Geldinstitut' },
    { front: '!', back: 'a' },
    { front: '?', back: 'a' },
    { front: '?', back: 'a' },
  ];
  assert.deepEqual(file.map(isNew), [false, true, true, true, false]);
});

test('similar words do not cancel out different signs in drafts', () => {
  const fresh = createDuplicateFilter([{ front: 'Is this program written in C++?', back: 'Yes' }]);
  assert.ok(fresh({ front: 'Is this program written in C#?', back: 'Yes' }));
});

test('another hidden word in the same sentence is another card, and an import ignores line endings', () => {
  const fresh = createDuplicateFilter([{ front: '{{Paris}} is in France' }]);
  assert.deepEqual([fresh({ front: 'Paris is in {{France}}' }), fresh({ front: '{{Paris}} is in France.' })], [true, false]);
  assert.equal(createExactFilter([{ front: 'a\nb', back: 'x' }])({ front: 'a\r\nb', back: 'x' }), false);
});
