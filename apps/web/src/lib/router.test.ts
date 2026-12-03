import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutePath, parseRoute } from './router';

test('parseRoute and buildRoutePath handle all screens and stack slugs', () => {
  assert.deepEqual(parseRoute('/', ''), { screen: 'box', stackSlug: null });
  assert.deepEqual(parseRoute('/stacks/', ''), { screen: 'box', stackSlug: null });
  assert.deepEqual(parseRoute('/stacks/phrasal-verbs/edit', ''), { screen: 'index', stackSlug: 'phrasal-verbs' });
  assert.deepEqual(parseRoute('/study', ''), { screen: 'study', stackSlug: null });
  assert.deepEqual(parseRoute('/study/networking', ''), { screen: 'study', stackSlug: 'networking' });
  assert.deepEqual(parseRoute('/create', '?stack=history'), { screen: 'create', stackSlug: 'history' });
  assert.deepEqual(parseRoute('/stats', ''), { screen: 'stats', stackSlug: null });
  assert.deepEqual(parseRoute('/settings', ''), { screen: 'settings', stackSlug: null });
  assert.deepEqual(parseRoute('/help', ''), { screen: 'help', stackSlug: null });
  assert.deepEqual(parseRoute('/unknown/path', ''), { screen: 'box', stackSlug: null });

  assert.equal(buildRoutePath('box'), '/');
  assert.equal(buildRoutePath('study', 'networking'), '/study/networking');
  assert.equal(buildRoutePath('index', 'phrasal-verbs'), '/stacks/phrasal-verbs/edit');
  assert.equal(buildRoutePath('create', 'history'), '/create?stack=history');
});
