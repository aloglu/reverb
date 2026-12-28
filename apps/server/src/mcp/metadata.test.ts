import test from 'node:test';
import assert from 'node:assert/strict';
import { clientResolver, IdentityMismatch, Unavailable } from './metadata.js';

const id = 'https://assistant.example/client.json';
const doc = { client_id: id, client_name: 'Assistant', redirect_uris: ['https://assistant.example/return'] };

test('a client ID must be an exact HTTPS document URL before any network request', async () => {
  let calls = 0;
  const resolve = clientResolver(async () => {
    calls++;
    return { body: doc, maxAge: 0 };
  });
  for (const candidate of [
    'https://assistant.example/',
    'http://assistant.example/client.json',
    id + '#',
    id + '?x=1',
    'https://a@assistant.example/client.json',
    'https://127.0.0.1/client.json',
    'https://[::1]/client.json',
    'https://assistant.example/a/%2E./client.json',
    'https://assistant.example/./client.json',
    'https://assistant.example:443/client.json',
  ])
    await assert.rejects(resolve(candidate));
  assert.equal(calls, 0);
  await assert.rejects(resolve(id + '2'), IdentityMismatch);
  assert.equal(calls, 1);
});

test('reject unsupported grants, authentication methods and secret material without caching errors', async () => {
  let data: object = {};
  const resolve = clientResolver(async () => ({ body: data, maxAge: 300 }));
  for (const fields of [
    { client_name: '' },
    { client_id: undefined },
    { redirect_uris: ['http://example.org/cb'] },
    { grant_types: ['refresh_token'] },
    { response_types: ['token'] },
    { client_secret: '' },
    { client_secret_expires_at: 0 },
    { token_endpoint_auth_methods_supported: [] },
    { token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'] },
    { token_endpoint_auth_method: 'private_key_jwt' },
    { jwks: { keys: [{ d: 'private' }] } },
    { jwks_uri: 'https://assistant.example/keys', jwks: { keys: [] } },
  ]) {
    data = { ...doc, ...fields };
    await assert.rejects(resolve(id));
  }
  data = doc;
  assert.equal((await resolve(id)).client_id, id);
});

test('metadata cache respects no-store and caps freshness at five minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let age = 0;
  let calls = 0;
  const resolve = clientResolver(async () => {
    calls++;
    if (calls === 1) throw new Unavailable();
    return { body: doc, maxAge: age };
  });
  await assert.rejects(resolve(id), Unavailable);
  await resolve(id);
  age = 3600;
  await resolve(id);
  await resolve(id);
  assert.equal(calls, 3);
  t.mock.timers.tick(300001);
  await resolve(id);
  assert.equal(calls, 4);
});
