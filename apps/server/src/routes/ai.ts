import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { aiAccessModeSchema, aiProviderSchema, MAX_DRAFT_CARDS } from '@reverb/shared';
import { RateLimiter } from '../services/rateLimit.js';
import type { ReverbDb } from '../db/client.js';
import { aiKeys, aiUsageLogs, cards, stacks, users } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser, type AuthUser } from '../auth/session.js';
import { noIdleLimit } from '../services/idleLimit.js';
import { decryptSecret, encryptSecret } from '../services/crypto.js';
import {
  DEFAULT_MODELS,
  DraftGenerationError,
  DraftTimeoutError,
  filterDuplicateDrafts,
  generateFlashcards,
  getMonthlyUsage,
  normalizeCardKey,
  selectExistingCardFronts,
  type DraftGeneratorFn,
  type DraftGenerationResult,
  type DraftUsage,
} from '../services/ai.js';

const updateAiConfigSchema = z.object({
  aiAccessMode: aiAccessModeSchema.optional(),
  provider: aiProviderSchema.optional(),
  model: z.string().trim().min(1).max(120).optional(),
  apiKey: z.string().trim().min(8).max(300).optional(),
});

const draftRequestSchema = z.object({
  notes: z.string().trim().min(3).max(12000),
  style: z.enum(['mixed', 'basic', 'cloze']).default('mixed'),
  count: z.number().int().min(1).max(MAX_DRAFT_CARDS).default(5),
  stackId: z.string().trim().min(1).max(120).optional(),
  excludeFronts: z.array(z.string().trim().min(1).max(400)).max(MAX_DRAFT_CARDS).optional(),
});

function formatFriendlyAiError(err: unknown): { message: string; status: 401 | 429 | 502; retry?: false } {
  if (err instanceof DraftTimeoutError) {
    return { message: 'The AI model took too long. Ask for fewer cards, or choose a faster model.', status: 502, retry: false };
  }
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  // The model stopped before it wrote an answer (usually its output limit). A retry would stop the same way.
  if (lower.includes('no output generated')) {
    return { message: 'The AI model stopped before it wrote the cards. Ask for fewer cards or use shorter notes.', status: 502, retry: false };
  }
  if (lower.includes('401') || lower.includes('unauthorized') || lower.includes('invalid api key') || lower.includes('authentication')) {
    return { message: 'API key rejected by provider — check Settings.', status: 401 };
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('quota')) {
    return { message: 'Provider rate limit hit — wait a moment and try again.', status: 429 };
  }
  if (lower.includes('timeout') || lower.includes('abort') || lower.includes('timed out')) {
    return { message: 'AI provider timed out — please try again.', status: 502 };
  }
  if (lower.includes('json') || lower.includes('schema') || lower.includes('object')) {
    return { message: 'AI returned an unexpected format — please try again.', status: 502 };
  }
  return { message: 'AI provider failed — please try again.', status: 502 };
}

export function createAiRoutes(
  db: ReverbDb,
  config: ServerConfig,
  generator: DraftGeneratorFn = generateFlashcards,
  // Each draft calls a paid AI model. 30 an hour for each user also limits own-key use,
  // which the monthly spend limits do not cover.
  draftLimit: RateLimiter = new RateLimiter(30, 60 * 60 * 1000),
) {
  const app = new Hono();
  const inFlightSharedUsers = new Set<string>();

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

    // No new key: another model with the saved key. A key works only with its own provider.
    if (!apiKey && (provider || model)) {
      const own = and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id));
      const [saved] = await db.select().from(aiKeys).where(own).limit(1);
      if (!saved || (provider && saved.provider !== provider)) {
        return c.json({ error: 'Paste an API key for this provider.' }, 400);
      }
      await db
        .update(aiKeys)
        .set({ model: model ?? DEFAULT_MODELS[saved.provider], updatedAt: Date.now() })
        .where(eq(aiKeys.id, saved.id));
    }

    if (aiAccessMode) {
      if (aiAccessMode === 'shared' && !session.user.aiSharedAllowed) {
        return c.json({ error: 'Shared server key access must be enabled by the server admin.' }, 403);
      }
      await db.update(users).set({ aiAccessMode }).where(eq(users.id, session.user.id));
    }

    if (apiKey && provider) {
      const enc = encryptSecret(apiKey, config.keys.encryptionKey);
      const chosenModel = model || DEFAULT_MODELS[provider];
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

    return c.json({ ok: true });
  });

  app.delete('/byok', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    await db.delete(aiKeys).where(and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id)));
    return c.json({ ok: true });
  });

  app.post('/draft', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    if (session.user.aiAccessMode !== 'shared') return draft(c, session);

    // One draft at a time on the shared key. The place is taken before anything
    // else waits, so requests sent together cannot all pass the spend limit.
    if (inFlightSharedUsers.has(session.user.id)) {
      return c.json({ error: 'An AI draft is already running. Please wait for it to finish.' }, 429);
    }
    inFlightSharedUsers.add(session.user.id);
    try {
      return await draft(c, session);
    } finally {
      inFlightSharedUsers.delete(session.user.id);
    }
  });

  async function draft(c: Context, session: { user: AuthUser }) {
    if (session.user.aiAccessMode === 'off') {
      return c.json({ error: 'AI drafting is disabled in your Settings.' }, 403);
    }

    const parsed = draftRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Please enter notes or a topic to draft from.' }, 400);
    }

    // Enforce the monthly spend/token caps for shared key usage
    const isShared = session.user.aiAccessMode === 'shared';
    if (isShared && !session.user.aiSharedAllowed) {
      return c.json({ error: 'Shared server key access must be enabled by the server admin.' }, 403);
    }
    if (isShared) {
      const usage = await getMonthlyUsage(db, session.user.id, { scope: 'server' });
      const budgetMicroUsd = session.user.monthlyBudgetCents * 10_000;
      if (budgetMicroUsd > 0 && usage.usedMicroUsd >= budgetMicroUsd) {
        return c.json({ error: 'Monthly shared AI spend limit reached. Ask your admin to raise it.' }, 429);
      }
      if (session.user.monthlyTokenCap > 0 && usage.estimatedTokens >= session.user.monthlyTokenCap) {
        return c.json({ error: 'Monthly shared AI token cap reached. Ask your admin to raise it.' }, 429);
      }
    }

    const keyRows =
      session.user.aiAccessMode === 'byok'
        ? await db.select().from(aiKeys).where(and(eq(aiKeys.scope, 'user'), eq(aiKeys.userId, session.user.id))).limit(1)
        : await db.select().from(aiKeys).where(and(eq(aiKeys.scope, 'server'), isNull(aiKeys.userId))).limit(1);

    if (keyRows.length === 0) {
      return c.json(
        {
          error:
            session.user.aiAccessMode === 'byok'
              ? 'Save your own API key in Settings first.'
              : 'No server AI key is configured yet.',
        },
        400,
      );
    }

    const activeKey = keyRows[0];
    let plainKey: string;
    try {
      plainKey = decryptSecret(
        { ciphertext: activeKey.encryptedKey, iv: activeKey.iv, authTag: activeKey.authTag },
        config.keys.encryptionKey,
      );
    } catch {
      return c.json({ error: 'Stored API key could not be decrypted. Please re-save it in Settings.' }, 500);
    }

    const userStacks = await db
      .select({ id: stacks.id, name: stacks.name })
      .from(stacks)
      .where(eq(stacks.userId, session.user.id));

    const selectedStack = parsed.data.stackId
      ? userStacks.find((s) => s.id === parsed.data.stackId) ?? null
      : null;

    const selectedStackCards = selectedStack
      ? await db
          .select({ front: cards.front, back: cards.back, createdAt: cards.createdAt })
          .from(cards)
          .where(and(eq(cards.stackId, selectedStack.id), eq(cards.userId, session.user.id)))
      : [];

    const existingCardFronts = selectExistingCardFronts(selectedStackCards, parsed.data.notes);
    const maxCards = session.user.preferences.aiMaxDraftCards;

    let result: DraftGenerationResult;
    const genParams = {
      provider: activeKey.provider,
      apiKey: plainKey,
      model: activeKey.model,
      notes: parsed.data.notes,
      style: parsed.data.style,
      count: Math.min(parsed.data.count, maxCards),
      maxCards,
      existingStackNames: userStacks.map((s) => s.name),
      selectedStackName: selectedStack?.name,
      existingCardFronts,
      excludeFronts: parsed.data.excludeFronts,
    };
    // Log every attempt that used tokens, also a failed one, so that the
    // monthly limits count all of the spend.
    const logUsage = async (usage: DraftUsage) => {
      await db.insert(aiUsageLogs).values({
        id: `aiu_${crypto.randomUUID()}`,
        userId: session.user.id,
        scope: isShared ? 'server' : 'user',
        provider: activeKey.provider,
        model: activeKey.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costMicroUsd: usage.costMicroUsd,
        estimated: usage.estimated,
        createdAt: Date.now(),
      });
    };
    const logFailedAttempt = async (err: unknown) => {
      if (err instanceof DraftGenerationError && err.usage) await logUsage(err.usage);
    };

    // Count only requests that call the model: a refused request costs nothing.
    const wait = draftLimit.hit(session.user.id);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return c.json({ error: `Too many AI drafts in the last hour. Try again in ${Math.ceil(wait / 60)} min.` }, 429);
    }

    // A large batch can take minutes: the server's idle limit must not cut it off.
    const generate = () => noIdleLimit(c, () => generator(genParams));
    try {
      result = await generate();
    } catch (firstErr) {
      await logFailedAttempt(firstErr);
      const friendly = formatFriendlyAiError(firstErr);
      // Automatically retry once on transient 502/format errors
      if (friendly.status === 502 && friendly.retry !== false) {
        try {
          result = await generate();
        } catch (secondErr) {
          await logFailedAttempt(secondErr);
          const retryErr = formatFriendlyAiError(secondErr);
          return c.json({ error: retryErr.message }, retryErr.status);
        }
      } else {
        return c.json({ error: friendly.message }, friendly.status);
      }
    }

    await logUsage(result);

    // Filter slipped duplicates against the destination stack (and within the batch).
    let dedupeCards: { front: string; back: string }[] = [];
    if (result.suggestedStackName) {
      const targetKey = normalizeCardKey(result.suggestedStackName);
      const matched = userStacks.find((s) => normalizeCardKey(s.name) === targetKey) ?? null;
      if (matched) {
        if (selectedStack && matched.id === selectedStack.id) {
          dedupeCards = selectedStackCards.map((card) => ({ front: card.front, back: card.back }));
        } else {
          const matchedCards = await db
            .select({ front: cards.front, back: cards.back })
            .from(cards)
            .where(and(eq(cards.stackId, matched.id), eq(cards.userId, session.user.id)));
          dedupeCards = matchedCards.map((card) => ({ front: card.front, back: card.back }));
        }
      }
    } else if (selectedStack) {
      dedupeCards = selectedStackCards.map((card) => ({ front: card.front, back: card.back }));
    }

    const filtered = filterDuplicateDrafts(result.cards, dedupeCards);

    return c.json({
      suggestedStackName: result.suggestedStackName ?? null,
      cards: filtered.cards,
      skippedDuplicates: filtered.skippedDuplicates,
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costMicroUsd: result.costMicroUsd,
      },
    });
  }

  return app;
}
