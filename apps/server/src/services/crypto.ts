import crypto from 'node:crypto';

const HKDF_SALT = Buffer.from('reverb-v1-hkdf-salt', 'utf8');
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;

export interface DerivedKeys {
  sessionKey: Buffer;
  encryptionKey: Buffer;
}

/**
 * Derives separate 256-bit subkeys from the master REVERB_SECRET using HKDF-SHA256.
 */
export function deriveSubkeys(masterSecret: string): DerivedKeys {
  if (!masterSecret || masterSecret.length < 32) {
    throw new Error('REVERB_SECRET must be at least 32 characters long.');
  }

  const ikm = Buffer.from(masterSecret, 'utf8');
  const sessionKey = Buffer.from(
    crypto.hkdfSync('sha256', ikm, HKDF_SALT, Buffer.from('reverb:session-signing:v1', 'utf8'), KEY_LENGTH_BYTES),
  );
  const encryptionKey = Buffer.from(
    crypto.hkdfSync('sha256', ikm, HKDF_SALT, Buffer.from('reverb:api-key-encryption:v1', 'utf8'), KEY_LENGTH_BYTES),
  );

  return { sessionKey, encryptionKey };
}

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
}

export function encryptSecret(plaintext: string, key: Buffer): EncryptedPayload {
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

export function decryptSecret(payload: EncryptedPayload, key: Buffer): string {
  const iv = Buffer.from(payload.iv, 'base64');
  const authTag = Buffer.from(payload.authTag, 'base64');
  const ciphertext = Buffer.from(payload.ciphertext, 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function generateRandomToken(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function hashToken(token: string, key: Buffer): string {
  return crypto.createHmac('sha256', key).update(token).digest('hex');
}
