import crypto from 'node:crypto';

const HKDF_SALT = Buffer.from('reverb-v1-hkdf-salt', 'utf8');
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;

export interface DerivedKeys {
  sessionKey: Buffer;
  mcpKey: Buffer;
  pushKey: Buffer;
  encryptionKey: Buffer;
  linkKey: Buffer;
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

  const mcpKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(masterSecret, 'utf8'), HKDF_SALT, Buffer.from('reverb:mcp:v1'), 32));
  const pushKey = Buffer.from(crypto.hkdfSync('sha256', ikm, HKDF_SALT, 'reverb:web-push:v1', 32));
  const linkKey = Buffer.from(crypto.hkdfSync('sha256', ikm, HKDF_SALT, 'reverb:read-only-links:v1', 32));
  return { sessionKey, encryptionKey, mcpKey, pushKey, linkKey };
}

/** Letters and digits that nobody mixes up when copying them: no I, L, O or U. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The first-run setup code, such as "7K2M-Q9TX". Only a person who can read the
 * server log (or run the command) knows it, so a stranger who finds a new
 * instance first cannot become its admin. It comes from REVERB_SECRET, so it
 * stays the same after a restart and the command can print it too.
 */
export function deriveSetupCode(masterSecret: string): string {
  const bytes = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(masterSecret, 'utf8'), HKDF_SALT, Buffer.from('reverb:setup-code:v1', 'utf8'), 8),
  );
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % 32]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Compare a typed setup code. Case, spaces and dashes do not matter, and O, I and L count as 0 and 1. */
export function setupCodeMatches(typed: string, expected: string): boolean {
  const plain = (v: string) => v.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
  const a = Buffer.from(plain(typed), 'utf8');
  const b = Buffer.from(plain(expected), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** A code of `length` letters and digits that a person can type from one screen into another. */
export function randomCode(length: number): string {
  return [...crypto.randomBytes(length)].map((b) => CODE_ALPHABET[b % 32]).join('').toLowerCase();
}

/** A typed code as `randomCode` makes it. Case does not matter, and O, I and L count as 0 and 1. */
export function plainCode(typed: string): string {
  return typed.toLowerCase().replace(/o/g, '0').replace(/[il]/g, '1');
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
