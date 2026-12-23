import crypto from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { eq, and, gt } from 'drizzle-orm';
import { DEFAULT_USER_PREFERENCES, userPreferencesSchema, type UserPreferences } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { sessions, users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { generateRandomToken, hashToken } from '../services/crypto.js';

export const SESSION_COOKIE_NAME = 'reverb_session';
const DAY_MS = 24 * 60 * 60 * 1000;
/** A session ends after 30 days without use: each day of use starts the 30 days again. */
const SESSION_TTL_MS = 30 * DAY_MS;
/** Renew at most once a day, so that most requests write nothing. */
const RENEW_AFTER_MS = DAY_MS;
const RENEW_KEY = 'renewSession';

export interface AuthUser {
  id: string;
  displayName: string;
  role: 'admin' | 'member';
  preferences: UserPreferences;
  aiAccessMode: 'shared' | 'byok' | 'off';
  /** True when the admin lets this user draft with the shared server key. Always true for admins. */
  aiSharedAllowed: boolean;
  monthlyBudgetCents: number;
  monthlyTokenCap: number;
  createdAt: number;
}

export function isSecureRequest(c: Context, config: ServerConfig): boolean {
  if (config.isHttps) return true;
  const proto = c.req.header('x-forwarded-proto');
  return proto?.split(',')[0]?.trim().toLowerCase() === 'https';
}

export function parseUserPreferences(json: string): UserPreferences {
  try {
    return userPreferencesSchema.parse(JSON.parse(json));
  } catch {
    return { ...DEFAULT_USER_PREFERENCES };
  }
}

export async function createSession(
  db: ReverbDb,
  config: ServerConfig,
  userId: string,
): Promise<{ rawToken: string; expiresAt: number }> {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const rawToken = generateRandomToken(32);
  const tokenHash = hashToken(rawToken, config.keys.sessionKey);

  await db.insert(sessions).values({
    id: `ses_${crypto.randomUUID()}`,
    userId,
    tokenHash,
    expiresAt,
    createdAt: now,
  });

  return { rawToken, expiresAt };
}

export function setSessionCookie(c: Context, config: ServerConfig, rawToken: string, expiresAt: number): void {
  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecureRequest(c, config),
    path: '/',
    expires: new Date(expiresAt),
  });
}

export function clearSessionCookie(c: Context, config: ServerConfig): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecureRequest(c, config),
    path: '/',
  });
}

export async function getSessionUser(
  c: Context,
  db: ReverbDb,
  config: ServerConfig,
): Promise<{ user: AuthUser; sessionId: string } | null> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) return null;

  const tokenHash = hashToken(rawToken, config.keys.sessionKey);
  const now = Date.now();

  const found = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      user: users,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
    .limit(1);

  if (found.length === 0) return null;

  const row = found[0];
  if (row.expiresAt < now + SESSION_TTL_MS - RENEW_AFTER_MS) c.set(RENEW_KEY, { sessionId: row.sessionId, rawToken });
  return {
    sessionId: row.sessionId,
    user: {
      id: row.user.id,
      displayName: row.user.displayName,
      role: row.user.role,
      preferences: parseUserPreferences(row.user.preferencesJson),
      aiAccessMode: row.user.aiAccessMode,
      aiSharedAllowed: row.user.role === 'admin' || row.user.aiSharedAllowed,
      monthlyBudgetCents: row.user.monthlyBudgetCents,
      monthlyTokenCap: row.user.monthlyTokenCap,
      createdAt: row.user.createdAt,
    },
  };
}

/**
 * Renew a session that getSessionUser found, after the request. A response that
 * sets its own cookie (sign-in, sign-out) or that the browser keeps (images) is left alone.
 */
export function renewSessions(db: ReverbDb, config: ServerConfig): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const renew = c.get(RENEW_KEY) as { sessionId: string; rawToken: string } | undefined;
    if (!renew || !c.res.ok || c.res.headers.has('set-cookie') || c.res.headers.get('cache-control')?.includes('immutable')) return;
    const expiresAt = Date.now() + SESSION_TTL_MS;
    const updated = await db
      .update(sessions)
      .set({ expiresAt })
      .where(eq(sessions.id, renew.sessionId))
      .returning({ id: sessions.id });
    // No row: the session ended during the request (signed out on another device).
    if (updated.length > 0) setSessionCookie(c, config, renew.rawToken, expiresAt);
  };
}

export async function deleteSessionByCookie(
  c: Context,
  db: ReverbDb,
  config: ServerConfig,
): Promise<void> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (rawToken) {
    const tokenHash = hashToken(rawToken, config.keys.sessionKey);
    await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
  }
  clearSessionCookie(c, config);
}
