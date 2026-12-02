import crypto from 'node:crypto';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { ServerConfig } from '../env.js';
import { isSecureRequest } from './session.js';

const CHALLENGE_COOKIE_NAME = 'reverb_webauthn_ch';
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CHALLENGES = 10_000;

export interface ChallengeRecord {
  challenge: string;
  purpose: 'setup' | 'login' | 'invite' | 'recovery' | 'add-device';
  userId?: string;
  displayName?: string;
  tokenHash?: string;
  expiresAt: number;
}

const store = new Map<string, ChallengeRecord>();

function pruneExpired(): void {
  const now = Date.now();
  for (const [key, val] of store.entries()) {
    if (val.expiresAt <= now) {
      store.delete(key);
    }
  }
}

export function issueChallenge(
  c: Context,
  config: ServerConfig,
  record: Omit<ChallengeRecord, 'expiresAt'>,
): void {
  pruneExpired();
  while (store.size >= MAX_CHALLENGES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  const id = crypto.randomBytes(24).toString('base64url');
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  store.set(id, { ...record, expiresAt });

  setCookie(c, CHALLENGE_COOKIE_NAME, id, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecureRequest(c, config),
    path: '/',
    expires: new Date(expiresAt),
  });
}

export function consumeChallenge(
  c: Context,
  config: ServerConfig,
  expectedPurpose: ChallengeRecord['purpose'],
): ChallengeRecord | null {
  pruneExpired();
  const id = getCookie(c, CHALLENGE_COOKIE_NAME);
  deleteCookie(c, CHALLENGE_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecureRequest(c, config),
    path: '/',
  });

  if (!id) return null;
  const record = store.get(id);
  store.delete(id);

  if (!record || record.expiresAt <= Date.now()) return null;
  if (record.purpose !== expectedPurpose) return null;
  return record;
}
