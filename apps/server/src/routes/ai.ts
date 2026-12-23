import crypto from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { aiAccessModeSchema, aiProviderSchema, draftStyleSchema, MAX_AI_INSTRUCTIONS, MAX_DRAFT_NOTES } from '@reverb/shared';
import { RateLimiter } from '../services/rateLimit.js';
import type { ReverbDb } from '../db/client.js';
import { aiKeys, media, users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser, type AuthUser } from '../auth/session.js';
import { decryptSecret, encryptSecret } from '../services/crypto.js';
import { DEFAULT_MODELS, getMonthlyUsage, testAiKey, type KeyTest, type KeyTestFn } from '../services/ai.js';
import { DraftRefused, type ActiveKey, type DraftBoards } from '../services/draftBoard.js';

const updateAiConfigSchema = z.object({
  aiAccessMode: aiAccessModeSchema.optional(),
  provider: aiProviderSchema.optional(),
  model: z.string().trim().min(1).max(120).optional(),
  apiKey: z.string().trim().min(8).max(300).optional(),
});

const image = z.string().min(1).max(120).nullable();
const boardSchema = z.object({
  notes: z.string().max(MAX_DRAFT_NOTES),
  style: draftStyleSchema,
  stackId: z.string().trim().min(1).max(120).nullable(),
  newStackName: z.string().trim().max(80).nullable(),
});
const startSchema = z.object({
  kind: z.enum(['draft', 'change', 'redo']).default('draft'),
  notes: z.string().trim().max(MAX_DRAFT_NOTES).default(''),
  style: draftStyleSchema.default('mixed'),
  stackId: z.string().trim().min(1).max(120).nullable().default(null),
  newStackName: z.string().trim().max(80).nullable().default(null),
  request: z.string().trim().max(MAX_AI_INSTRUCTIONS).default(''),
  draftId: z.string().max(120).optional(),
});
const draftPatchSchema = z
  .object({ front: z.string().max(4000), back: z.string().max(4000), hint: z.string().max(500), hintOn: z.boolean(), frontImageId: image, backImageId: image, off: z.boolean() })
  .partial();

const rewriteSchema = z.object({
  cardId: z.string().min(1).max(120),
  /** Suggestions that the user did not want. */
  refused: z.array(z.object({ front: z.string().max(4000), back: z.string().max(4000) })).max(20).default([]),
});

/** Test another model with a saved key. */
export async function testSavedKey(saved: typeof aiKeys.$inferSelect, model: string, config: ServerConfig, keyTest: KeyTestFn): Promise<KeyTest> {
  let apiKey: string;
  try {
    apiKey = decryptSecret({ ciphertext: saved.encryptedKey, iv: saved.iv, authTag: saved.authTag }, config.keys.encryptionKey);
  } catch {
    return { refused: 'The saved API key cannot be read any more. Paste it again.' };
  }
  return keyTest(saved.provider, apiKey, model);
}

/** Say which limit a request is over: "Enter some notes" is a strange answer to notes that are too long. */
function whatIsWrong(error: z.ZodError): string {
  const long = error.issues.find((i) => i.code === 'too_big');
  if (long?.path[0] === 'notes') return `These notes are too long. Up to ${MAX_DRAFT_NOTES.toLocaleString('en-US')} characters fit: draft from one part at a time.`;
  if (long?.path[0] === 'request') return `This request is too long. Up to ${MAX_AI_INSTRUCTIONS.toLocaleString('en-US')} characters fit.`;
  return 'Invalid request.';
}

export function createAiRoutes(
  db: ReverbDb,
  config: ServerConfig,
  boards: DraftBoards,
  // Each request calls a paid AI model. 60 an hour for each user also limits own-key use,
  // which the monthly spend limits do not cover. (A redo of one card is a request too.)
  draftLimit: RateLimiter = new RateLimiter(60, 60 * 60 * 1000),
  keyTest: KeyTestFn = testAiKey,
) {
  const app = new Hono();
  // reverb must not be a tool to try out many keys.
  const testLimit = new RateLimiter(120, 60 * 60 * 1000);

  app.get('/config', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const usageScope = session.user.aiAccessMode === 'shared' ? 'server' : undefined;
    const [serverKeys, userKeys, usage] = await Promise.all([
      db.select().from(aiKeys).where(and(eq(aiKeys.scope, 'server'), isNull(aiKeys.userId))).limit(1),
      db.select().from(aiKeys).where(and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id))).limit(1),
      getMonthlyUsage(db, session.user.id, { scope: usageScope }),
    ]);

    return c.json({
      aiAccessMode: session.user.aiAccessMode,
      sharedAllowed: session.user.aiSharedAllowed,
      serverKeyConfigured: serverKeys.length > 0,
      serverProvider: serverKeys[0]?.provider ?? null,
      serverModel: serverKeys[0]?.model ?? null,
      byokConfigured: userKeys.length > 0,
      byokProvider: userKeys[0]?.provider ?? 'openrouter',
      byokModel: userKeys[0]?.model ?? DEFAULT_MODELS.openrouter,
      budgetCents: session.user.monthlyBudgetCents,
      tokenCap: session.user.monthlyTokenCap,
      usage,
    });
  });

  app.put('/config', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const parsed = updateAiConfigSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid AI settings.' }, 400);

    const { aiAccessMode, provider, model, apiKey } = parsed.data;
    if (aiAccessMode === 'shared' && !session.user.aiSharedAllowed) {
      return c.json({ error: 'Shared server key access must be enabled by the server admin.' }, 403);
    }
    let tested: KeyTest = {};
    const wait = provider || model ? testLimit.hit(session.user.id) : 0;
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return c.json({ error: `Too many tries. Try again in ${Math.ceil(wait / 60)} min.` }, 429);
    }

    // No new key: another model with the saved key. A key works only with its own provider.
    if (!apiKey && (provider || model)) {
      const own = and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id));
      const [saved] = await db.select().from(aiKeys).where(own).limit(1);
      if (!saved || (provider && saved.provider !== provider)) {
        return c.json({ error: 'Paste an API key for this provider.' }, 400);
      }
      tested = await testSavedKey(saved, model ?? DEFAULT_MODELS[saved.provider], config, keyTest);
      if (tested.refused) return c.json({ error: tested.refused }, 400);
      await db
        .update(aiKeys)
        .set({ model: model ?? DEFAULT_MODELS[saved.provider], updatedAt: Date.now() })
        .where(eq(aiKeys.id, saved.id));
    }

    const chosenModel = model || (provider ? DEFAULT_MODELS[provider] : '');
    if (apiKey && provider) {
      tested = await keyTest(provider, apiKey, chosenModel);
      if (tested.refused) return c.json({ error: tested.refused }, 400);
    }
    if (aiAccessMode) await db.update(users).set({ aiAccessMode }).where(eq(users.id, session.user.id));

    if (apiKey && provider) {
      const enc = encryptSecret(apiKey, config.keys.encryptionKey);
      const existing = await db
        .select()
        .from(aiKeys)
        .where(and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id)))
        .limit(1);

      if (existing.length > 0) {
        await db
          .update(aiKeys)
          .set({
            provider,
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
          scope: 'user',
          userId: session.user.id,
          provider,
          model: chosenModel,
          encryptedKey: enc.ciphertext,
          iv: enc.iv,
          authTag: enc.authTag,
          updatedAt: Date.now(),
        });
      }
    }

    return c.json({ ok: true, warning: tested.warning });
  });

  app.delete('/byok', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    await db.delete(aiKeys).where(and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id)));
    return c.json({ ok: true });
  });

  app.get('/drafts', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    return c.json(await boards.read(session.user.id));
  });

  /** Start a run: draft from the notes, change the drafts, or redo one. It goes on without this request. */
  app.post('/drafts', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const { user } = session;

    const run = boards.reserve(user.id);
    if (!run) return c.json({ error: 'An AI draft is already running. Wait for it to finish, or stop it.' }, 409);
    let started = false;
    try {
      const parsed = startSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: whatIsWrong(parsed.error) }, 400);
      if (parsed.data.kind === 'draft' && parsed.data.notes.length < 3) return c.json({ error: 'Paste some notes or name a topic first.' }, 400);
      if (parsed.data.kind === 'change' && !parsed.data.request) return c.json({ error: 'Say what to change.' }, 400);

      const key = await activeKey(user);
      if ('error' in key) return c.json({ error: key.error }, key.status);

      // Count only requests that call the model: a refused request costs nothing.
      const wait = draftLimit.hit(user.id);
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return c.json({ error: `Too many AI requests in the last hour. Try again in ${Math.ceil(wait / 60)} min.` }, 429);
      }
      await boards.start(user, key, parsed.data, run);
      started = true;
      return c.json(await boards.read(user.id), 202);
    } catch (err) {
      if (err instanceof DraftRefused) return c.json({ error: err.message }, 400);
      throw err;
    } finally {
      if (!started) boards.release(user.id, run);
    }
  });

  /** Keep what the user types and chooses, so it is there when they come back. */
  app.patch('/drafts', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const parsed = boardSchema.partial().safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: whatIsWrong(parsed.error) }, 400);
    await boards.choose(session.user.id, parsed.data);
    // Another stack can leave drafts out, or take them back in: the page shows it.
    const newStack = parsed.data.stackId !== undefined || parsed.data.newStackName !== undefined;
    return c.json({ ok: true, board: newStack ? await boards.read(session.user.id) : undefined });
  });

  /** Suggest what to put in the place of a card that the user keeps forgetting. Nothing is saved. */
  app.post('/rewrite', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const { user } = session;
    const run = boards.reserve(user.id);
    if (!run) return c.json({ error: 'The AI model is still busy with your drafts. Try again when it is done.' }, 409);
    try {
      const parsed = rewriteSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: 'Invalid request.' }, 400);
      const key = await activeKey(user);
      if ('error' in key) return c.json({ error: key.error }, key.status);
      const wait = draftLimit.hit(user.id);
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return c.json({ error: `Too many AI requests in the last hour. Try again in ${Math.ceil(wait / 60)} min.` }, 429);
      }
      return c.json({ cards: await boards.rewrite(user, key, parsed.data.cardId, parsed.data.refused, run, c.req.raw.signal) });
    } catch (err) {
      if (err instanceof DraftRefused) return c.json({ error: err.message }, 400);
      throw err;
    } finally {
      boards.release(user.id, run);
    }
  });

  app.delete('/drafts', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    await boards.clear(session.user.id);
    return c.json({ ok: true });
  });

  app.post('/drafts/stop', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    boards.stop(session.user.id);
    return c.json({ ok: true });
  });

  app.post('/drafts/undo', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    if (boards.isRunning(session.user.id)) return c.json({ error: 'Wait until the AI model is done.' }, 409);
    await boards.undo(session.user.id);
    return c.json(await boards.read(session.user.id));
  });

  app.patch('/drafts/:id', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const parsed = draftPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'This draft is too long to save.' }, 400);
    const images = [parsed.data.frontImageId, parsed.data.backImageId].filter((id): id is string => Boolean(id));
    if (images.length > 0) {
      const owned = await db.select({ id: media.id }).from(media).where(and(eq(media.userId, session.user.id), inArray(media.id, images)));
      if (owned.length !== new Set(images).size) return c.json({ error: 'Attached image not found.' }, 400);
    }
    if (!(await boards.updateDraft(session.user.id, c.req.param('id'), parsed.data))) return c.json({ error: 'This draft is not there any more.' }, 404);
    return c.json({ ok: true });
  });

  /** The key that this user drafts with, or why there is none (no key, or a monthly limit). */
  async function activeKey(user: AuthUser): Promise<ActiveKey | { error: string; status: 400 | 403 | 429 | 500 }> {
    if (user.aiAccessMode === 'off') return { error: 'AI drafting is disabled in your Settings.', status: 403 };

    const shared = user.aiAccessMode === 'shared';
    if (shared && !user.aiSharedAllowed) {
      return { error: 'Shared server key access must be enabled by the server admin.', status: 403 };
    }
    if (shared) {
      const usage = await getMonthlyUsage(db, user.id, { scope: 'server' });
      const budgetMicroUsd = user.monthlyBudgetCents * 10_000;
      if (budgetMicroUsd > 0 && usage.usedMicroUsd >= budgetMicroUsd) {
        return { error: 'Monthly shared AI spend limit reached. Ask your admin to raise it.', status: 429 };
      }
      if (user.monthlyTokenCap > 0 && usage.estimatedTokens >= user.monthlyTokenCap) {
        return { error: 'Monthly shared AI token cap reached. Ask your admin to raise it.', status: 429 };
      }
    }

    const mine = shared ? and(eq(aiKeys.scope, 'server'), isNull(aiKeys.userId)) : and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, user.id));
    const [saved] = await db.select().from(aiKeys).where(mine).limit(1);
    if (!saved) {
      return { error: shared ? 'No server AI key is configured yet.' : 'Save your own API key in Settings first.', status: 400 };
    }
    try {
      const apiKey = decryptSecret({ ciphertext: saved.encryptedKey, iv: saved.iv, authTag: saved.authTag }, config.keys.encryptionKey);
      return { provider: saved.provider, model: saved.model, apiKey, shared };
    } catch {
      return { error: 'Stored API key could not be decrypted. Please re-save it in Settings.', status: 500 };
    }
  }

  return app;
}
