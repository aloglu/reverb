import { generateObject } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { and, eq, gte } from 'drizzle-orm';
import {
  generatedCardsBatchSchema,
  type AiProvider,
} from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { aiUsageLogs } from '../db/schema.js';

export const DEFAULT_MODELS: Record<AiProvider, string> = {
  openrouter: 'anthropic/claude-3.5-haiku',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  google: 'gemini-2.5-flash',
};

// Conservative default per-1M-token USD estimates for fallback budget tracking
const DEFAULT_RATES_PER_MILLION: Record<AiProvider, { input: number; output: number }> = {
  openrouter: { input: 1.0, output: 4.0 },
  openai: { input: 0.5, output: 1.5 },
  anthropic: { input: 1.0, output: 5.0 },
  google: { input: 0.3, output: 1.2 },
};

export interface DraftGenerationParams {
  provider: AiProvider;
  apiKey: string;
  model: string;
  notes: string;
  style: 'mixed' | 'basic' | 'cloze';
  count: number;
  existingStackNames?: string[];
}

export interface DraftGenerationResult {
  suggestedStackName?: string;
  cards: {
    cardType: 'basic' | 'cloze';
    front: string;
    back: string;
    hint: string;
    tags: string[];
    imageQuery?: string;
  }[];
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  estimated: boolean;
}

export type DraftGeneratorFn = (params: DraftGenerationParams) => Promise<DraftGenerationResult>;

export function estimateCostMicroUsd(
  provider: AiProvider,
  inputTokens: number,
  outputTokens: number,
): number {
  const rate = DEFAULT_RATES_PER_MILLION[provider];
  const usd = (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
  return Math.max(1, Math.round(usd * 1_000_000));
}

function buildLanguageModel(provider: AiProvider, apiKey: string, model: string) {
  switch (provider) {
    case 'openai': {
      const openai = createOpenAI({ apiKey });
      return openai(model);
    }
    case 'openrouter': {
      const openrouter = createOpenAI({
        apiKey,
        baseURL: 'https://openrouter.ai/api/v1',
        headers: {
          'HTTP-Referer': 'https://github.com/reverb',
          'X-Title': 'reverb',
        },
      });
      return openrouter(model);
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

  const result = await generateObject({
    model,
    schema: generatedCardsBatchSchema,
    system: [
      'You create concise, high-clarity spaced repetition flashcards.',
      'Each card should test one clear concept. Avoid long paragraphs.',
      styleInstruction,
      `If the user specifies a card count in their prompt (up to 25), follow that count; otherwise generate around ${params.count} cards.`,
      existingHint,
      'If the user asks to place the cards in a specific deck or stack (or mentions a clear stack name), set suggestedStackName to that name (reusing the exact casing of an existing stack if it matches case-insensitively). Otherwise omit suggestedStackName.',
      'Only set imageQuery (a short 2-5 word search phrase) when the concept is genuinely visual and clearly benefits from a picture (such as anatomy, geography, flags, architecture, art, plants, or animals). For vocabulary, grammar, code, math, or abstract concepts, ALWAYS omit imageQuery.',
    ].join(' '),
    prompt: params.notes,
  });

  const inputTokens = result.usage?.promptTokens ?? 0;
  const outputTokens = result.usage?.completionTokens ?? 0;
  const costMicroUsd = estimateCostMicroUsd(params.provider, inputTokens, outputTokens);

  return {
    suggestedStackName: result.object.suggestedStackName?.trim() || undefined,
    cards: result.object.cards.map((c) => ({
      cardType: c.cardType,
      front: c.front.trim(),
      back: c.back.trim(),
      hint: (c.hint ?? '').trim(),
      tags: (c.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
      imageQuery: c.imageQuery?.trim() || undefined,
    })),
    inputTokens,
    outputTokens,
    costMicroUsd,
    estimated: true,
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
  return {
    usedMicroUsd,
    usedCents: usedMicroUsd / 10_000,
    usedTokens,
    requestCount: logs.length,
  };
}
