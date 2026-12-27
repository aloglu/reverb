import test from 'node:test';
import assert from 'node:assert/strict';
import { createDuplicateFilter, normalizeCardKey } from './duplicates.js';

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
