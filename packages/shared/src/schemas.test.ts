import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPEARANCES,
  DEFAULT_USER_PREFERENCES,
  REDUCED_MOTIONS,
  THEME_IDS,
  defaultPolicy,
  isOneOf,
} from './index.js';
import { policySchema, userPreferencesSchema } from './schemas.js';

test('shared constants and schemas stay in sync', () => {
  assert.deepEqual(userPreferencesSchema.parse({}), DEFAULT_USER_PREFERENCES);
  assert.deepEqual(policySchema.parse(defaultPolicy), defaultPolicy);
  assert.equal(isOneOf(THEME_IDS, 'prism'), true);
  assert.equal(isOneOf(THEME_IDS, 'unknown'), false);
  assert.equal(isOneOf(APPEARANCES, 'dark'), true);
  assert.equal(isOneOf(REDUCED_MOTIONS, 'system'), true);
});
