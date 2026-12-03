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
  assert.equal(resolveTagInk('#FFFFFF', 0), '#FFFDF9');
});
