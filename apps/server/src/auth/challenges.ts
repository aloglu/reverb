import crypto from 'node:crypto';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { ServerConfig } from '../env.js';
import { isSecureRequest } from './session.js';
import { clientIp } from './clientIp.js';

const CHALLENGE_COOKIE_NAME = 'reverb_webauthn_ch';
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CHALLENGES = 10_000;
/** Open sign-in attempts for one client address. More than this drops that address's oldest attempt. */
const MAX_PER_CLIENT = 20;

export interface ChallengeRecord {
  challenge: string;
  purpose: 'setup' | 'login' | 'invite' | 'recovery' | 'add-device';
  userId?: string;
  displayName?: string;
  tokenHash?: string;
  expiresAt: number;
  /** The client address that asked for this challenge. */
  client: string;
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

/**
 * Store a new WebAuthn challenge and set its cookie. Returns false when the
 * store is full: then nobody's open sign-in is dropped, and the caller asks
 * the user to try again.
 */
export function issueChallenge(
  c: Context,
  config: ServerConfig,
  record: Omit<ChallengeRecord, 'expiresAt' | 'client'>,
): boolean {
  pruneExpired();
  const client = clientIp(c, config.trustProxyHops);
  const own = [...store.entries()].filter(([, v]) => v.client === client);
  for (let i = 0; i <= own.length - MAX_PER_CLIENT; i++) store.delete(own[i][0]);
  if (store.size >= MAX_CHALLENGES) return false;

  const id = crypto.randomBytes(24).toString('base64url');
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  store.set(id, { ...record, expiresAt, client });

  setCookie(c, CHALLENGE_COOKIE_NAME, id, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecureRequest(c, config),
    path: '/',
    expires: new Date(expiresAt),
  });
  return true;
}

/** Only for tests. */
export function clearChallenges(): void {
  store.clear();
}

export const CHALLENGE_LIMITS = { MAX_CHALLENGES, MAX_PER_CLIENT };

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
