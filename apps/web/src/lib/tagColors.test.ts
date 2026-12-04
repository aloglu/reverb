import test from 'node:test';
import assert from 'node:assert/strict';
import { isHexColor, resolveTagBackground, resolveTagInk } from './tagColors';

test('tagColors validates hex colors and resolves readable background/ink', () => {
  assert.equal(isHexColor('#C4512C'), true);
  assert.equal(isHexColor('#fff'), false);
  assert.equal(isHexColor('accent'), false);

  assert.equal(resolveTagBackground('accent', 0), 'var(--c-good)');
  assert.equal(resolveTagBackground('accent', 5), 'var(--accent)');
  assert.equal(resolveTagBackground('#123456', 2), '#123456');

  assert.equal(resolveTagInk('#FFFFFF', 3), '#1D1A16');
  assert.equal(resolveTagInk('#111111', 3), '#FFFDF9');
  // A clear stack (nothing due) has the green theme colour: the ink follows the theme.
  assert.equal(resolveTagInk('#FFFFFF', 0), 'var(--accent-ink)');
  assert.equal(resolveTagInk('hard', 2), 'var(--accent-ink)');
  // Fixed colours: the ink with the higher contrast.
  assert.equal(resolveTagInk('teal', 2), '#FFFDF9');
  assert.equal(resolveTagInk('#5BB285', 2), '#1D1A16');
});
