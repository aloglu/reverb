import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveSubkeys, encryptSecret, decryptSecret, generateRandomToken, hashToken } from './crypto.js';

test('deriveSubkeys produces distinct 32-byte keys', () => {
  const keys = deriveSubkeys('0123456789abcdef0123456789abcdef');
  assert.equal(keys.sessionKey.length, 32);
  assert.equal(keys.encryptionKey.length, 32);
  assert.notDeepEqual(keys.sessionKey, keys.encryptionKey);
});

test('encryptSecret and decryptSecret round-trip cleanly and reject tampering', () => {
  const { encryptionKey } = deriveSubkeys('0123456789abcdef0123456789abcdef');
  const payload = encryptSecret('sk-or-v1-test-key-123', encryptionKey);
  assert.equal(decryptSecret(payload, encryptionKey), 'sk-or-v1-test-key-123');

  const tampered = { ...payload, ciphertext: Buffer.from('corrupted').toString('base64') };
  assert.throws(() => decryptSecret(tampered, encryptionKey));
});

test('hashToken is deterministic for the same token and key', () => {
  const { sessionKey } = deriveSubkeys('0123456789abcdef0123456789abcdef');
  const token = generateRandomToken();
  assert.equal(hashToken(token, sessionKey), hashToken(token, sessionKey));
});
