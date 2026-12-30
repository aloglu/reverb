import crypto from 'node:crypto';
import { eq, and, gt, isNull } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { revoke } from '../mcp/store.js';
import { authTokens, readOnlyLinks, sessions, users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { generateRandomToken, hashToken } from '../services/crypto.js';

const DEFAULT_INVITE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_RECOVERY_TTL_MS = 60 * 60 * 1000; // 1 hour

export interface MintedToken {
  id: string;
  rawToken: string;
  url: string;
  expiresAt: number;
}

export async function mintAuthToken(
  db: ReverbDb,
  config: ServerConfig,
  params: {
    type: 'invite' | 'recovery';
    targetUserId?: string | null;
    createdByUserId?: string | null;
    ttlMs?: number;
  },
): Promise<MintedToken> {
  const now = Date.now();
  const ttl = params.ttlMs ?? (params.type === 'invite' ? DEFAULT_INVITE_TTL_MS : DEFAULT_RECOVERY_TTL_MS);
  const expiresAt = now + ttl;
  const id = `tok_${crypto.randomUUID()}`;
  const rawToken = generateRandomToken(32);
  const tokenHash = hashToken(rawToken, config.keys.sessionKey);

  await db.insert(authTokens).values({
    id,
    tokenHash,
    type: params.type,
    targetUserId: params.targetUserId ?? null,
    createdByUserId: params.createdByUserId ?? null,
    expiresAt,
    usedAt: null,
    createdAt: now,
  });

  const pathPrefix = params.type === 'invite' ? 'invite' : 'recover';
  return {
    id,
    rawToken,
    url: `${config.origin}/${pathPrefix}/${rawToken}`,
    expiresAt,
  };
}

export interface ValidatedToken {
  id: string;
  tokenHash: string;
  type: 'invite' | 'recovery';
  targetUserId: string | null;
  targetDisplayName: string | null;
  expiresAt: number;
}

export async function validateAuthToken(
  db: ReverbDb,
  config: ServerConfig,
  rawToken: string,
): Promise<ValidatedToken | null> {
  if (!rawToken || rawToken.length < 16) return null;
  const tokenHash = hashToken(rawToken, config.keys.sessionKey);
  const now = Date.now();

  const rows = await db
    .select()
    .from(authTokens)
    .where(and(eq(authTokens.tokenHash, tokenHash), isNull(authTokens.usedAt), gt(authTokens.expiresAt, now)))
    .limit(1);

  if (rows.length === 0) return null;
  const row = rows[0];

  let targetDisplayName: string | null = null;
  if (row.targetUserId) {
    const userRows = await db
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, row.targetUserId))
      .limit(1);
    targetDisplayName = userRows[0]?.displayName ?? null;
  }

  return {
    id: row.id,
    tokenHash,
    type: row.type,
    targetUserId: row.targetUserId,
    targetDisplayName,
    expiresAt: row.expiresAt,
  };
}

export async function markAuthTokenUsed(db: ReverbDb, tokenId: string): Promise<void> {
  await db
    .update(authTokens)
    .set({ usedAt: Date.now() })
    .where(and(eq(authTokens.id, tokenId), isNull(authTokens.usedAt)));
}

/** Called inside the transaction that claims a recovery link and installs the new passkey. */
export async function endRecoveredAccess(db: ReverbDb, userId: string, now: number) {
  await db.delete(sessions).where(eq(sessions.userId, userId));
  await db.update(authTokens).set({ usedAt: now }).where(and(
    eq(authTokens.type, 'recovery'), eq(authTokens.targetUserId, userId), isNull(authTokens.usedAt),
  ));
  // Whoever was in the account can have copied the address of a link.
  await db.delete(readOnlyLinks).where(eq(readOnlyLinks.userId, userId));
  await revoke(db, { userId });
}
