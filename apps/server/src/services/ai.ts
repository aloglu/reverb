import { generateText, Output } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { and, eq, gte } from 'drizzle-orm';
import {
  generatedCardsBatchSchema,
  MAX_DRAFT_CARDS,
  type AiProvider,
} from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { aiUsageLogs } from '../db/schema.js';

// The low-cost, current model of each provider. Checked on 2026-12-04 against
// the model lists in the provider SDKs and the OpenRouter model list.
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  openrouter: 'anthropic/claude-haiku-5.5',
  openai: 'gpt-6-luna',
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-3.5-flash-lite',
};

interface TokenRates {
  /** USD for 1 million input tokens. */
  input: number;
  /** USD for 1 million output tokens. */
  output: number;
}

// List prices for the default models (OpenRouter model list, 2026-12-04).
// OpenRouter reports the real cost of each request, so these rates are only
// used for direct provider keys.
const KNOWN_MODEL_RATES: Record<string, TokenRates> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'gpt-6-luna': { input: 0.1, output: 0.5 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
};

// Rate for a model that is not in the table above. It is high on purpose, so
// that an unknown, expensive model does not spend past a budget unnoticed.
const UNKNOWN_MODEL_RATES: TokenRates = { input: 3, output: 15 };

export interface DraftGenerationParams {
  provider: AiProvider;
  apiKey: string;
  model: string;
  notes: string;
  style: 'mixed' | 'basic' | 'cloze';
  count: number;
  existingStackNames?: string[];
}

export interface DraftUsage {
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  /** False when the provider reported the real cost (OpenRouter). */
  estimated: boolean;
}

export interface DraftGenerationResult extends DraftUsage {
  suggestedStackName?: string;
  cards: {
    cardType: 'basic' | 'cloze';
    front: string;
    back: string;
    hint: string;
    imageQuery?: string;
  }[];
}

export type DraftGeneratorFn = (params: DraftGenerationParams) => Promise<DraftGenerationResult>;

/**
 * An error from a draft attempt that still used tokens (for example, the model
 * answered in the wrong format). The route logs `usage` so that the attempt
 * counts toward the user's monthly limits.
 */
export class DraftGenerationError extends Error {
  readonly usage: DraftUsage | null;
  constructor(cause: unknown, usage: DraftUsage | null) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'DraftGenerationError';
    this.usage = usage;
  }
}

/**
 * The list price of a model. OpenRouter names include the vendor and can use
 * dots ("anthropic/claude-haiku-5.5"); the table uses the vendor's own id.
 */
function ratesFor(model: string): TokenRates {
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  return KNOWN_MODEL_RATES[model] ?? KNOWN_MODEL_RATES[bare] ?? KNOWN_MODEL_RATES[bare.replace(/\./g, '-')] ?? UNKNOWN_MODEL_RATES;
}

export function estimateCostMicroUsd(model: string, inputTokens: number, outputTokens: number): number {
  const rate = ratesFor(model);
  const usd = (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
  return Math.max(1, Math.round(usd * 1_000_000));
}

interface RawUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

/** Read the real request cost (USD) that OpenRouter puts in the provider metadata. */
export function readOpenRouterCostUsd(providerMetadata: unknown): number | null {
  const meta = providerMetadata as { openrouter?: { usage?: { cost?: unknown } } } | undefined;
  const cost = meta?.openrouter?.usage?.cost;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

export function toDraftUsage(
  model: string,
  usage: RawUsage | undefined,
  providerMetadata: unknown,
): DraftUsage {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const exactUsd = readOpenRouterCostUsd(providerMetadata);
  if (exactUsd !== null) {
    return { inputTokens, outputTokens, costMicroUsd: Math.round(exactUsd * 1_000_000), estimated: false };
  }
  return {
    inputTokens,
    outputTokens,
    costMicroUsd: estimateCostMicroUsd(model, inputTokens, outputTokens),
    estimated: true,
  };
}

function buildLanguageModel(provider: AiProvider, apiKey: string, model: string) {
  switch (provider) {
    case 'openai': {
      const openai = createOpenAI({ apiKey });
      return openai(model);
    }
    case 'openrouter': {
      const openrouter = createOpenRouter({
        apiKey,
        headers: {
          'HTTP-Referer': 'https://github.com/aloglu/reverb',
          'X-Title': 'reverb',
        },
      });
      // usage.include makes OpenRouter return the real cost of the request.
      return openrouter(model, { usage: { include: true } });
    }
    case 'anthropic': {
      const anthropic = createAnthropic({ apiKey });
      return anthropic(model);
    }
    case 'google': {
      const google = createGoogleGenerativeAI({ apiKey });
      return google(model);
    }
  }
}

export async function generateFlashcards(params: DraftGenerationParams): Promise<DraftGenerationResult> {
  const model = buildLanguageModel(params.provider, params.apiKey, params.model);
  const styleInstruction =
    params.style === 'cloze'
      ? 'Generate ONLY cloze cards using {{word}} double-curly-brace syntax for blanks.'
      : params.style === 'basic'
        ? 'Generate ONLY basic front/back question-and-answer cards.'
        : 'Mix basic front/back cards and cloze cards (using {{word}} double-curly-brace syntax for blanks).';

  const existingHint =
    params.existingStackNames && params.existingStackNames.length > 0
      ? `The user currently has these stacks: ${params.existingStackNames.join(', ')}.`
      : 'The user has no stacks yet.';

  let result;
  try {
    result = await generateText({
      model,
      output: Output.object({ schema: generatedCardsBatchSchema }),
      system: [
        'You create concise, high-clarity spaced repetition flashcards.',
        'Each card should test one clear concept. Avoid long paragraphs.',
        styleInstruction,
        `If the user specifies a card count in their prompt (up to ${MAX_DRAFT_CARDS}), follow that count; otherwise generate around ${params.count} cards.`,
        existingHint,
        'If the user asks to place the cards in a specific deck or stack (or mentions a clear stack name), set suggestedStackName to that name (reusing the exact casing of an existing stack if it matches case-insensitively). Otherwise omit suggestedStackName.',
        'Only set imageQuery (a short 2-5 word search phrase) when the concept is genuinely visual and clearly benefits from a picture (such as anatomy, geography, flags, architecture, art, plants, or animals). For vocabulary, grammar, code, math, or abstract concepts, ALWAYS omit imageQuery.',
      ].join(' '),
      prompt: params.notes,
    });
  } catch (err) {
    // A wrong-format answer still used tokens: the error carries the usage.
    const failedUsage = (err as { usage?: RawUsage } | null)?.usage;
    throw new DraftGenerationError(
      err,
      failedUsage ? toDraftUsage(params.model, failedUsage, undefined) : null,
    );
  }

  const usage = toDraftUsage(params.model, result.usage, result.providerMetadata);
  let output;
  try {
    // Throws when the model gave no answer (for example, it stopped for length): the tokens were still used.
    output = result.output;
  } catch (err) {
    throw new DraftGenerationError(err, usage);
  }

  return {
    suggestedStackName: output.suggestedStackName?.trim() || undefined,
    cards: output.cards.map((c) => ({
      cardType: c.cardType,
      front: c.front.trim(),
      back: c.back.trim(),
      hint: (c.hint ?? '').trim(),
      imageQuery: c.imageQuery?.trim() || undefined,
    })),
    ...usage,
  };
}

export async function getMonthlyUsage(
  db: ReverbDb,
  userId: string,
  opts?: { scope?: 'server' | 'user'; now?: number },
) {
  const now = opts?.now ?? Date.now();
  const d = new Date(now);
  const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const conditions = [eq(aiUsageLogs.userId, userId), gte(aiUsageLogs.createdAt, monthStart)];
  if (opts?.scope) {
    conditions.push(eq(aiUsageLogs.scope, opts.scope));
  }
  const logs = await db
    .select()
    .from(aiUsageLogs)
    .where(and(...conditions));

  const usedMicroUsd = logs.reduce((sum, l) => sum + l.costMicroUsd, 0);
  const usedTokens = logs.reduce((sum, l) => sum + l.inputTokens + l.outputTokens, 0);
  // The token cap is a fallback for spend that is only estimated. Tokens with a
  // cost that the provider reported (OpenRouter) do not count toward it.
  const estimatedTokens = logs
    .filter((l) => l.estimated)
    .reduce((sum, l) => sum + l.inputTokens + l.outputTokens, 0);
  return {
    usedMicroUsd,
    usedCents: usedMicroUsd / 10_000,
    usedTokens,
    estimatedTokens,
    requestCount: logs.length,
    estimated: logs.some((l) => l.estimated),
  };
}
