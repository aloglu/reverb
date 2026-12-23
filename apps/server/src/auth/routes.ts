import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { eq, count, and, isNull, gt, gte, ne, sql } from 'drizzle-orm';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
} from '@simplewebauthn/server';
import { aiProviderSchema, DEFAULT_USER_PREFERENCES, deviceName } from '@reverb/shared';
import type { ReverbDb, TransactionRunner } from '../db/client.js';
import { aiKeys, aiUsageLogs, authTokens, cards, media, passkeys, reviewLogs, sessions, stacks, users } from '../db/schema.js';
import { mediaFileName } from '../routes/media.js';
import type { ServerConfig } from '../env.js';
import { encryptSecret, setupCodeMatches } from '../services/crypto.js';
import { DEFAULT_MODELS, testAiKey, type KeyTestFn } from '../services/ai.js';
import { testSavedKey } from '../routes/ai.js';
import {
  createSession,
  deleteSessionByCookie,
  getSessionUser,
  setSessionCookie,
} from './session.js';
import { consumeChallenge, issueChallenge } from './challenges.js';
import { mintAuthToken, validateAuthToken } from './tokens.js';

const displayNameSchema = z.object({
  displayName: z.string().trim().min(1).max(60),
});

const setupSchema = displayNameSchema.extend({ setupCode: z.string().max(40).default('') });

const renamePasskeySchema = z.object({
  deviceLabel: z.string().trim().min(1).max(60),
});

const verifyRegisterSchema = z.object({
  displayName: z.string().trim().min(1).max(60).optional(),
  /** Optional: without it, the passkey is named by the browser and system (see deviceName). */
  deviceLabel: z.string().trim().min(1).max(60).optional(),
  /** Recovery links only: remove the account's other passkeys (for a lost or stolen device). */
  removeOtherPasskeys: z.boolean().optional().default(false),
  response: z.custom<RegistrationResponseJSON>((v) => typeof v === 'object' && v !== null),
});

const verifyAuthSchema = z.object({
  response: z.custom<AuthenticationResponseJSON>((v) => typeof v === 'object' && v !== null),
});

function parseTransports(json: string): AuthenticatorTransportFuture[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as AuthenticatorTransportFuture[]) : [];
  } catch {
    return [];
  }
}

export function createAuthRoutes(db: ReverbDb, config: ServerConfig, transaction: TransactionRunner) {
  const auth = new Hono();

  // 1. Auth & instance initialization status
  auth.get('/status', async (c) => {
    const [{ total }] = await db.select({ total: count() }).from(users);
    const session = await getSessionUser(c, db, config);
    return c.json({
      initialized: total > 0,
      user: session?.user ?? null,
    });
  });

  // 2. First-run Admin Passkey setup (only when no users exist)
  auth.post('/setup/options', async (c) => {
    const [{ total }] = await db.select({ total: count() }).from(users);
    if (total > 0) {
      return c.json({ error: 'Instance is already initialized.' }, 403);
    }

    const body = setupSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: 'Please provide a display name.' }, 400);
    }
    // Setup goes on only with a challenge from here, so /setup/verify needs no second check.
    if (!setupCodeMatches(body.data.setupCode, config.setupCode)) {
      return c.json({ error: 'That setup code is not right. Find it in the server log.' }, 403);
    }

    const userId = `usr_${crypto.randomUUID()}`;
    const options = await generateRegistrationOptions({
      rpName: 'reverb',
      rpID: config.rpId,
      userName: body.data.displayName,
      userDisplayName: body.data.displayName,
      userID: new TextEncoder().encode(userId),
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'preferred',
      },
    });

    const issued = issueChallenge(c, config, {
      challenge: options.challenge,
      purpose: 'setup',
      userId,
      displayName: body.data.displayName,
    });
    if (!issued) {
      return c.json({ error: 'Too many sign-in attempts right now. Try again in a few minutes.' }, 503);
    }

    return c.json(options);
  });

  auth.post('/setup/verify', async (c) => {
    const [{ total }] = await db.select({ total: count() }).from(users);
    if (total > 0) {
      return c.json({ error: 'Instance is already initialized.' }, 403);
    }

    const challengeRec = consumeChallenge(c, config, 'setup');
    if (!challengeRec || !challengeRec.userId || !challengeRec.displayName) {
      return c.json({ error: 'Registration challenge expired. Please try again.' }, 400);
    }
    const { userId: newUserId, displayName: newDisplayName } = challengeRec;

    const parsed = verifyRegisterSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid registration payload.' }, 400);
    }

    const verification = await verifyRegistrationResponse({
      response: parsed.data.response,
      expectedChallenge: challengeRec.challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: false,
    }).catch(() => null);

    if (!verification?.verified || !verification.registrationInfo) {
      return c.json({ error: 'Passkey verification failed.' }, 400);
    }

    const { credential } = verification.registrationInfo;
    const now = Date.now();
    const result = await transaction(async () => {
      const [{ total: currentTotal }] = await db.select({ total: count() }).from(users);
      if (currentTotal > 0) {
        return c.json({ error: 'Instance is already initialized.' }, 403);
      }

      await db.insert(users).values({
        id: newUserId,
        displayName: newDisplayName,
        role: 'admin',
        preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
        aiAccessMode: 'off',
        createdAt: now,
      });

      await db.insert(passkeys).values({
        id: credential.id,
        userId: newUserId,
        publicKey: Buffer.from(credential.publicKey).toString('base64'),
        counter: credential.counter,
        transports: JSON.stringify(credential.transports ?? []),
        deviceLabel: parsed.data.deviceLabel ?? deviceName(c.req.header('user-agent')),
        createdAt: now,
        lastUsedAt: now,
      });

    });
    if (result) return result;

    const session = await createSession(db, config, challengeRec.userId);
    setSessionCookie(c, config, session.rawToken, session.expiresAt);
    return c.json({ ok: true });
  });

  // 3. Discoverable Passkey Sign-In (no username needed)
  auth.post('/login/options', async (c) => {
    const options = await generateAuthenticationOptions({
      rpID: config.rpId,
      userVerification: 'preferred',
    });

    const issued = issueChallenge(c, config, {
      challenge: options.challenge,
      purpose: 'login',
    });
    if (!issued) {
      return c.json({ error: 'Too many sign-in attempts right now. Try again in a few minutes.' }, 503);
    }

    return c.json(options);
  });

  auth.post('/login/verify', async (c) => {
    const challengeRec = consumeChallenge(c, config, 'login');
    if (!challengeRec) {
      return c.json({ error: 'Sign-in challenge expired. Please try again.' }, 400);
    }

    const parsed = verifyAuthSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid authentication payload.' }, 400);
    }

    const credId = parsed.data.response.id;
    const found = await db.select().from(passkeys).where(eq(passkeys.id, credId)).limit(1);
    if (found.length === 0) {
      return c.json({ error: 'Passkey not recognized on this server.' }, 401);
    }

    const stored = found[0];
    const verification = await verifyAuthenticationResponse({
      response: parsed.data.response,
      expectedChallenge: challengeRec.challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: false,
      credential: {
        id: stored.id,
        publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64')),
        counter: stored.counter,
        transports: parseTransports(stored.transports),
      },
    }).catch(() => null);

    if (!verification?.verified) {
      return c.json({ error: 'Passkey verification failed.' }, 401);
    }

    await db
      .update(passkeys)
      .set({
        counter: verification.authenticationInfo.newCounter,
        lastUsedAt: Date.now(),
      })
      .where(eq(passkeys.id, stored.id));

    const session = await createSession(db, config, stored.userId);
    setSessionCookie(c, config, session.rawToken, session.expiresAt);
    return c.json({ ok: true });
  });

  // 4. One-Time Invite & Recovery Token Flows
  auth.get('/token/:token', async (c) => {
    const validated = await validateAuthToken(db, config, c.req.param('token'));
    if (!validated) {
      return c.json({ error: 'This link is invalid or has expired.' }, 404);
    }
    return c.json({
      type: validated.type,
      displayName: validated.targetDisplayName,
      expiresAt: validated.expiresAt,
    });
  });

  auth.post('/token/:token/options', async (c) => {
    const validated = await validateAuthToken(db, config, c.req.param('token'));
    if (!validated) {
      return c.json({ error: 'This link is invalid or has expired.' }, 404);
    }

    let userId: string;
    let displayName: string;
    let excludeCredentials: { id: string; transports?: AuthenticatorTransportFuture[] }[] = [];

    if (validated.type === 'invite') {
      const body = displayNameSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json({ error: 'Please enter a display name.' }, 400);
      }
      userId = `usr_${crypto.randomUUID()}`;
      displayName = body.data.displayName;
    } else {
      if (!validated.targetUserId || !validated.targetDisplayName) {
        return c.json({ error: 'Recovery target account not found.' }, 404);
      }
      userId = validated.targetUserId;
      displayName = validated.targetDisplayName;
      const existing = await db.select().from(passkeys).where(eq(passkeys.userId, userId));
      excludeCredentials = existing.map((p) => ({
        id: p.id,
        transports: parseTransports(p.transports),
      }));
    }

    const options = await generateRegistrationOptions({
      rpName: 'reverb',
      rpID: config.rpId,
      userName: displayName,
      userDisplayName: displayName,
      userID: new TextEncoder().encode(userId),
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'preferred',
      },
    });

    const issued = issueChallenge(c, config, {
      challenge: options.challenge,
      purpose: validated.type,
      userId,
      displayName,
      tokenHash: validated.tokenHash,
    });
    if (!issued) {
      return c.json({ error: 'Too many sign-in attempts right now. Try again in a few minutes.' }, 503);
    }

    return c.json(options);
  });

  auth.post('/token/:token/verify', async (c) => {
    const validated = await validateAuthToken(db, config, c.req.param('token'));
    if (!validated) {
      return c.json({ error: 'This link is invalid or has expired.' }, 404);
    }

    const challengeRec = consumeChallenge(c, config, validated.type);
    if (!challengeRec || challengeRec.tokenHash !== validated.tokenHash || !challengeRec.userId || !challengeRec.displayName) {
      return c.json({ error: 'Registration challenge expired. Please try again.' }, 400);
    }
    const { userId: linkUserId, displayName: linkDisplayName } = challengeRec;

    const parsed = verifyRegisterSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid registration payload.' }, 400);
    }

    const verification = await verifyRegistrationResponse({
      response: parsed.data.response,
      expectedChallenge: challengeRec.challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: false,
    }).catch(() => null);

    if (!verification?.verified || !verification.registrationInfo) {
      return c.json({ error: 'Passkey verification failed.' }, 400);
    }

    const { credential } = verification.registrationInfo;
    const now = Date.now();

    const claimed = await transaction(async () => {
      // Claim the link first. If another request used it a moment ago, nothing is written.
      const used = await db
        .update(authTokens)
        .set({ usedAt: now })
        .where(and(eq(authTokens.id, validated.id), isNull(authTokens.usedAt), gt(authTokens.expiresAt, now)))
        .returning({ id: authTokens.id });
      if (used.length !== 1) return false;

      if (validated.type === 'invite') {
        await db.insert(users).values({
          id: linkUserId,
          displayName: linkDisplayName,
          role: 'member',
          preferencesJson: JSON.stringify(DEFAULT_USER_PREFERENCES),
          aiAccessMode: 'off',
          createdAt: now,
        });
      } else if (validated.type === 'recovery') {
        // Recovery always signs out every device.
        await db.delete(sessions).where(eq(sessions.userId, linkUserId));
        if (parsed.data.removeOtherPasskeys) {
          await db.delete(passkeys).where(eq(passkeys.userId, linkUserId));
        }
      }

      await db.insert(passkeys).values({
        id: credential.id,
        userId: linkUserId,
        publicKey: Buffer.from(credential.publicKey).toString('base64'),
        counter: credential.counter,
        transports: JSON.stringify(credential.transports ?? []),
        deviceLabel: parsed.data.deviceLabel ?? deviceName(c.req.header('user-agent')),
        createdAt: now,
        lastUsedAt: now,
      });
      return true;
    });
    if (!claimed) {
      return c.json({ error: 'This link has already been used or expired.' }, 409);
    }

    const session = await createSession(db, config, challengeRec.userId);
    setSessionCookie(c, config, session.rawToken, session.expiresAt);
    return c.json({ ok: true });
  });

  // 5. Sign Out
  auth.post('/logout', async (c) => {
    await deleteSessionByCookie(c, db, config);
    return c.json({ ok: true });
  });

  // 6. Authenticated Passkey Device Management
  // Sign out every other device. This device stays signed in.
  auth.post('/sessions/sign-out-others', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const removed = await db
      .delete(sessions)
      .where(and(eq(sessions.userId, session.user.id), ne(sessions.id, session.sessionId)))
      .returning({ id: sessions.id });
    return c.json({ ok: true, signedOut: removed.length });
  });

  auth.get('/passkeys', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const rows = await db
      .select({
        id: passkeys.id,
        deviceLabel: passkeys.deviceLabel,
        createdAt: passkeys.createdAt,
        lastUsedAt: passkeys.lastUsedAt,
      })
      .from(passkeys)
      .where(eq(passkeys.userId, session.user.id));

    return c.json({ passkeys: rows });
  });

  auth.post('/passkeys/options', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const existing = await db.select().from(passkeys).where(eq(passkeys.userId, session.user.id));
    const options = await generateRegistrationOptions({
      rpName: 'reverb',
      rpID: config.rpId,
      userName: session.user.displayName,
      userDisplayName: session.user.displayName,
      userID: new TextEncoder().encode(session.user.id),
      attestationType: 'none',
      excludeCredentials: existing.map((p) => ({
        id: p.id,
        transports: parseTransports(p.transports),
      })),
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'preferred',
      },
    });

    const issued = issueChallenge(c, config, {
      challenge: options.challenge,
      purpose: 'add-device',
      userId: session.user.id,
      displayName: session.user.displayName,
    });
    if (!issued) {
      return c.json({ error: 'Too many sign-in attempts right now. Try again in a few minutes.' }, 503);
    }

    return c.json(options);
  });

  auth.post('/passkeys/verify', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const challengeRec = consumeChallenge(c, config, 'add-device');
    if (!challengeRec || challengeRec.userId !== session.user.id) {
      return c.json({ error: 'Registration challenge expired. Please try again.' }, 400);
    }

    const parsed = verifyRegisterSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid registration payload.' }, 400);
    }

    const verification = await verifyRegistrationResponse({
      response: parsed.data.response,
      expectedChallenge: challengeRec.challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: false,
    }).catch(() => null);

    if (!verification?.verified || !verification.registrationInfo) {
      return c.json({ error: 'Passkey verification failed.' }, 400);
    }

    const { credential } = verification.registrationInfo;
    const now = Date.now();
    await db.insert(passkeys).values({
      id: credential.id,
      userId: session.user.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64'),
      counter: credential.counter,
      transports: JSON.stringify(credential.transports ?? []),
      deviceLabel: parsed.data.deviceLabel ?? deviceName(c.req.header('user-agent')),
      createdAt: now,
      lastUsedAt: now,
    });

    return c.json({ ok: true });
  });

  /** Rename one of your passkeys. */
  auth.patch('/passkeys/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const parsed = renamePasskeySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Give the passkey a name of 1 to 60 characters.' }, 400);
    const updated = await db
      .update(passkeys)
      .set({ deviceLabel: parsed.data.deviceLabel })
      .where(and(eq(passkeys.id, c.req.param('id')), eq(passkeys.userId, session.user.id)))
      .returning({ id: passkeys.id });
    if (updated.length === 0) return c.json({ error: 'Passkey not found.' }, 404);
    return c.json({ ok: true, deviceLabel: parsed.data.deviceLabel });
  });

  auth.delete('/passkeys/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const targetId = c.req.param('id');
    const result = await transaction(async () => {
      const userKeys = await db.select().from(passkeys).where(eq(passkeys.userId, session.user.id));
      if (userKeys.length <= 1) {
        return c.json({ error: 'You cannot remove your last remaining passkey.' }, 400);
      }
      if (!userKeys.some((k) => k.id === targetId)) {
        return c.json({ error: 'Passkey not found.' }, 404);
      }

      await db.delete(passkeys).where(eq(passkeys.id, targetId));
    });
    if (result) return result;
    return c.json({ ok: true });
  });

  return auth;
}

export function createAdminRoutes(db: ReverbDb, config: ServerConfig, keyTest: KeyTestFn = testAiKey) {
  const admin = new Hono();

  admin.use('*', async (c, next) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    if (session.user.role !== 'admin') return c.json({ error: 'Admin access required.' }, 403);
    c.set('adminUserId' as never, session.user.id as never);
    await next();
  });

  admin.get('/users', async (c) => {
    const now = Date.now();
    const d = new Date(now);
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);

    const [rows, cardRows, usageRows, stackRows, lastRows] = await Promise.all([
      db
        .select({
          id: users.id,
          displayName: users.displayName,
          role: users.role,
          aiAccessMode: users.aiAccessMode,
          aiSharedAllowed: users.aiSharedAllowed,
          monthlyBudgetCents: users.monthlyBudgetCents,
          monthlyTokenCap: users.monthlyTokenCap,
          createdAt: users.createdAt,
        })
        .from(users),
      // Counted in SQL: one row for each user, not one for each card.
      db.select({ userId: cards.userId, n: sql<number>`count(*)` }).from(cards).groupBy(cards.userId),
      db
        .select({ userId: aiUsageLogs.userId, costMicroUsd: aiUsageLogs.costMicroUsd })
        .from(aiUsageLogs)
        .where(and(eq(aiUsageLogs.scope, 'server'), gte(aiUsageLogs.createdAt, monthStart))),
      db.select({ userId: stacks.userId, n: sql<number>`count(*)` }).from(stacks).groupBy(stacks.userId),
      db
        .select({ userId: reviewLogs.userId, last: sql<number>`max(${reviewLogs.reviewedAt})` })
        .from(reviewLogs)
        .groupBy(reviewLogs.userId),
    ]);

    const cardCountByUser = new Map(cardRows.map((r) => [r.userId, Number(r.n)]));
    const stackCountByUser = new Map(stackRows.map((r) => [r.userId, Number(r.n)]));
    const lastReviewByUser = new Map(lastRows.map((r) => [r.userId, Number(r.last)]));

    const usedMicroByUser = new Map<string, number>();
    for (const u of usageRows) {
      usedMicroByUser.set(u.userId, (usedMicroByUser.get(u.userId) ?? 0) + u.costMicroUsd);
    }

    return c.json({
      users: rows.map((u) => ({
        ...u,
        aiSharedAllowed: u.role === 'admin' || u.aiSharedAllowed,
        cardCount: cardCountByUser.get(u.id) ?? 0,
        stackCount: stackCountByUser.get(u.id) ?? 0,
        /** The time of the last review answer, or null. */
        lastReviewAt: lastReviewByUser.get(u.id) ?? null,
        monthlyUsedCents: (usedMicroByUser.get(u.id) ?? 0) / 10_000,
      })),
    });
  });

  admin.post('/invites', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const minted = await mintAuthToken(db, config, {
      type: 'invite',
      createdByUserId: session.user.id,
    });
    return c.json({ url: minted.url, expiresAt: minted.expiresAt });
  });

  const adminRenameUserSchema = z.object({
    displayName: z.string().trim().min(1).max(60),
  });

  admin.patch('/users/:userId', async (c) => {
    const parsed = adminRenameUserSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Enter a valid name (1–60 characters).' }, 400);

    const targetUserId = c.req.param('userId');
    const target = await db.select({ id: users.id }).from(users).where(eq(users.id, targetUserId)).limit(1);
    if (target.length === 0) return c.json({ error: 'User not found.' }, 404);

    await db
      .update(users)
      .set({ displayName: parsed.data.displayName })
      .where(eq(users.id, targetUserId));

    return c.json({ ok: true, displayName: parsed.data.displayName });
  });

  admin.delete('/users/:userId', async (c) => {
    const adminUserId = c.get('adminUserId' as never) as unknown as string;
    const targetUserId = c.req.param('userId');
    if (targetUserId === adminUserId) {
      return c.json({ error: 'You cannot delete your own admin account.' }, 400);
    }

    const target = await db.select({ id: users.id }).from(users).where(eq(users.id, targetUserId)).limit(1);
    if (target.length === 0) return c.json({ error: 'User not found.' }, 404);

    // Clean up member's uploaded media files on disk before cascading DB deletion
    const userMedia = await db
      .select({ id: media.id, ext: media.ext })
      .from(media)
      .where(eq(media.userId, targetUserId));
    const mediaDir = path.join(config.dataDir, 'media');
    for (const m of userMedia) {
      try {
        const name = mediaFileName(m);
        if (name) fs.unlinkSync(path.join(mediaDir, name));
      } catch {
        // Ignore already-deleted file
      }
    }

    await db.delete(users).where(eq(users.id, targetUserId));
    return c.json({ ok: true });
  });

  admin.post('/users/:userId/recovery', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const targetUserId = c.req.param('userId');
    const target = await db.select().from(users).where(eq(users.id, targetUserId)).limit(1);
    if (target.length === 0) {
      return c.json({ error: 'User not found.' }, 404);
    }

    const minted = await mintAuthToken(db, config, {
      type: 'recovery',
      targetUserId,
      createdByUserId: session.user.id,
    });
    return c.json({ url: minted.url, expiresAt: minted.expiresAt });
  });

  const adminAiKeySchema = z.object({
    provider: aiProviderSchema,
    model: z.string().trim().min(1).max(120).optional(),
    /** Left out: keep the saved key and change only the model. */
    apiKey: z.string().trim().min(8).max(300).optional(),
  });

  admin.put('/ai-key', async (c) => {
    const parsed = adminAiKeySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid server AI key payload.' }, 400);

    const chosenModel = parsed.data.model || DEFAULT_MODELS[parsed.data.provider];
    const existing = await db
      .select()
      .from(aiKeys)
      .where(and(eq(aiKeys.scope, 'server'), isNull(aiKeys.userId)))
      .limit(1);

    if (!parsed.data.apiKey) {
      // A key works only with its own provider.
      if (existing[0]?.provider !== parsed.data.provider) return c.json({ error: 'Paste an API key for this provider.' }, 400);
      const tested = await testSavedKey(existing[0], chosenModel, config, keyTest);
      if (tested.refused) return c.json({ error: tested.refused }, 400);
      await db.update(aiKeys).set({ model: chosenModel, updatedAt: Date.now() }).where(eq(aiKeys.id, existing[0].id));
      return c.json({ ok: true, warning: tested.warning });
    }
    const tested = await keyTest(parsed.data.provider, parsed.data.apiKey, chosenModel);
    if (tested.refused) return c.json({ error: tested.refused }, 400);
    const enc = encryptSecret(parsed.data.apiKey, config.keys.encryptionKey);

    if (existing.length > 0) {
      await db
        .update(aiKeys)
        .set({
          provider: parsed.data.provider,
          model: chosenModel,
          encryptedKey: enc.ciphertext,
          iv: enc.iv,
          authTag: enc.authTag,
          updatedAt: Date.now(),
        })
        .where(eq(aiKeys.id, existing[0].id));
    } else {
      await db.insert(aiKeys).values({
        id: `aik_${crypto.randomUUID()}`,
        scope: 'server',
        userId: null,
        provider: parsed.data.provider,
        model: chosenModel,
        encryptedKey: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        updatedAt: Date.now(),
      });
    }

    return c.json({ ok: true, warning: tested.warning });
  });

  admin.delete('/ai-key', async (c) => {
    await db.delete(aiKeys).where(and(eq(aiKeys.scope, 'server'), isNull(aiKeys.userId)));
    return c.json({ ok: true });
  });

  const memberAiSchema = z.object({
    sharedAllowed: z.boolean().optional(),
    monthlyBudgetCents: z.number().int().min(0).max(100000).optional(),
    monthlyTokenCap: z.number().int().min(0).max(100_000_000).optional(),
  });

  admin.patch('/users/:userId/ai', async (c) => {
    const parsed = memberAiSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid member AI update.' }, 400);

    const targetId = c.req.param('userId');
    const found = await db.select().from(users).where(eq(users.id, targetId)).limit(1);
    if (found.length === 0) return c.json({ error: 'User not found.' }, 404);
    const target = found[0];

    // The grant and the member's own source choice are separate fields.
    // Granting turns AI on for a member who has it off; revoking turns the
    // shared source off. A member who uses their own key keeps it either way.
    const nextAllowed = parsed.data.sharedAllowed ?? target.aiSharedAllowed;
    let nextMode = target.aiAccessMode;
    if (parsed.data.sharedAllowed === true && !target.aiSharedAllowed && target.aiAccessMode === 'off') {
      nextMode = 'shared';
    }
    if (parsed.data.sharedAllowed === false && target.role !== 'admin' && target.aiAccessMode === 'shared') {
      nextMode = 'off';
    }

    await db
      .update(users)
      .set({
        aiSharedAllowed: nextAllowed,
        aiAccessMode: nextMode,
        monthlyBudgetCents: parsed.data.monthlyBudgetCents ?? target.monthlyBudgetCents,
        monthlyTokenCap: parsed.data.monthlyTokenCap ?? target.monthlyTokenCap,
      })
      .where(eq(users.id, targetId));

    return c.json({ ok: true, aiAccessMode: nextMode, sharedAllowed: target.role === 'admin' || nextAllowed });
  });

  return admin;
}
