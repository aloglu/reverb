import { generateText, Output } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { and, eq, gte } from 'drizzle-orm';
import {
  createGeneratedCardsBatchSchema,
  DEFAULT_MAX_DRAFT_CARDS,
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

/** Max total characters of existing card summaries sent to the AI model. */
export const EXISTING_CARDS_CHAR_BUDGET = 10000;
/** Max characters kept per existing card front line. */
export const EXISTING_CARD_MAX_CHARS = 80;
/** Max characters kept per existing card back snippet. */
export const EXISTING_CARD_BACK_MAX_CHARS = 45;
/** Prefix length used for word matching so inflected words (e.g. Turkish suffixes) still match. */
const KEYWORD_PREFIX_LEN = 5;

export interface DraftGenerationParams {
  provider: AiProvider;
  apiKey: string;
  model: string;
  notes: string;
  style: 'mixed' | 'basic' | 'cloze';
  count: number;
  /** Maximum cards allowed for this request (user preference; defaults to 25). */
  maxCards?: number;
  existingStackNames?: string[];
  selectedStackName?: string;
  existingCardFronts?: string[];
  excludeFronts?: string[];
  /** Only for tests: another limit than DRAFT_TIMEOUT_MS. */
  timeoutMs?: number;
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
  }[];
}

/**
 * Normalize a card front for duplicate comparison.
 * Unwraps {{cloze}} blanks, handles Turkish dotted capital İ cleanly,
 * keeps Unicode letters/numbers intact, and strips punctuation/extra spaces.
 */
export function normalizeCardKey(text: string): string {
  return text
    .replace(/\{\{([^}]+)\}\}/g, '$1')
    .replace(/\u0130/g, 'i')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u0307/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Trim a front to one compact line for prompt context. */
export function compactCardFront(front: string, maxChars = EXISTING_CARD_MAX_CHARS): string {
  const clean = front.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractSearchTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const normalized = normalizeCardKey(text);
  if (!normalized) return terms;
  for (const word of normalized.split(' ')) {
    if (word.length < 3) continue;
    terms.add(word);
    if (word.length >= KEYWORD_PREFIX_LEN) {
      terms.add(word.slice(0, KEYWORD_PREFIX_LEN));
    }
  }
  return terms;
}

/**
 * Pick compact existing card summaries (`front` or `front — back`) that fit within `charBudget`.
 * Small stacks send every card; large stacks balance keyword matches,
 * oldest cards (most common concepts AI repeats first), and newest cards.
 */
export function selectExistingCardFronts(
  existingCards: { front: string; back?: string; createdAt: number }[],
  notes: string,
  charBudget = EXISTING_CARDS_CHAR_BUDGET,
): string[] {
  const unique: { line: string; key: string; createdAt: number }[] = [];
  const seenKeys = new Set<string>();
  for (const card of existingCards) {
    const frontLine = compactCardFront(card.front);
    if (!frontLine) continue;
    const key = normalizeCardKey(frontLine);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const backLine = card.back ? compactCardFront(card.back, EXISTING_CARD_BACK_MAX_CHARS) : '';
    const line = backLine ? `${frontLine} — ${backLine}` : frontLine;
    unique.push({ line, key, createdAt: card.createdAt });
  }
  if (unique.length === 0) return [];

  unique.sort((a, b) => a.createdAt - b.createdAt);
  const totalChars = unique.reduce((sum, item) => sum + item.line.length + 1, 0);
  if (totalChars <= charBudget) {
    return unique.map((item) => item.line);
  }

  const chosen: string[] = [];
  const chosenKeys = new Set<string>();
  let usedChars = 0;

  const tryAdd = (item: { line: string; key: string }, limit: number): boolean => {
    if (chosenKeys.has(item.key)) return false;
    const cost = item.line.length + 1;
    if (usedChars + cost > limit) return false;
    chosenKeys.add(item.key);
    chosen.push(item.line);
    usedChars += cost;
    return true;
  };

  // 1. Keyword matches (up to 40% of budget)
  const noteTerms = extractSearchTerms(notes);
  if (noteTerms.size > 0) {
    const scored = unique
      .map((item) => {
        let score = 0;
        for (const term of extractSearchTerms(item.line)) {
          if (noteTerms.has(term)) score += 1;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.item.createdAt - a.item.createdAt);

    const keywordLimit = Math.floor(charBudget * 0.4);
    for (const { item } of scored) {
      if (usedChars >= keywordLimit) break;
      tryAdd(item, keywordLimit);
    }
  }

  // 2. Oldest cards (up to 30% of budget on top of what keyword matches used)
  const oldestLimit = Math.min(charBudget, usedChars + Math.floor(charBudget * 0.3));
  for (const item of unique) {
    if (usedChars >= oldestLimit) break;
    tryAdd(item, oldestLimit);
  }

  // 3. Newest cards (fill remaining budget)
  for (let i = unique.length - 1; i >= 0; i--) {
    if (usedChars >= charBudget) break;
    tryAdd(unique[i], charBudget);
  }

  // 4. If any room remains, add more oldest cards
  for (const item of unique) {
    if (usedChars >= charBudget) break;
    tryAdd(item, charBudget);
  }

  return chosen;
}

/** Extract the hidden answer text(s) from a cloze front, or the normalized back for a basic card. */
function normalizedAnswerKey(card: { front: string; back?: string }): string {
  const back = card.back ? normalizeCardKey(card.back) : '';
  if (back) return back;
  const clozes: string[] = [];
  for (const match of card.front.matchAll(/\{\{([^}]+)\}\}/g)) {
    const part = normalizeCardKey(match[1]);
    if (part) clozes.push(part);
  }
  return clozes.join(' ');
}

function significantWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of normalizeCardKey(text).split(' ')) {
    if (w.length >= 3) out.add(w);
  }
  return out;
}

/** True when two word sets overlap strongly (>= 85% of the smaller set, with at least 3 shared words). */
function highWordOverlap(a: Set<string>, b: Set<string>): boolean {
  const smaller = Math.min(a.size, b.size);
  if (smaller < 3) return false;
  let shared = 0;
  for (const w of a) {
    if (b.has(w)) shared += 1;
  }
  return shared / smaller >= 0.85;
}

/**
 * Drop generated cards that match any existing card or an earlier card
 * in the same batch after normalization (exact front, exact front+back, or
 * near-identical wording with the same answer).
 */
export function filterDuplicateDrafts<T extends { front: string; back?: string }>(
  drafts: T[],
  existingCards: (string | { front: string; back?: string })[],
): { cards: T[]; skippedDuplicates: number } {
  const seenFronts = new Set<string>();
  const seenFull = new Set<string>();
  const byAnswer = new Map<string, Set<string>[]>();

  const remember = (card: { front: string; back?: string }) => {
    const frontKey = normalizeCardKey(card.front);
    if (frontKey) seenFronts.add(frontKey);
    const backKey = card.back ? normalizeCardKey(card.back) : '';
    if (frontKey && backKey) seenFull.add(`${frontKey} ${backKey}`);
    const ansKey = normalizedAnswerKey(card);
    if (ansKey) {
      const words = significantWords(`${card.front} ${card.back ?? ''}`);
      if (words.size >= 3) {
        const list = byAnswer.get(ansKey) ?? [];
        list.push(words);
        byAnswer.set(ansKey, list);
      }
    }
  };

  for (const item of existingCards) {
    remember(typeof item === 'string' ? { front: item } : item);
  }

  const kept: T[] = [];
  let skippedDuplicates = 0;
  for (const card of drafts) {
    const frontKey = normalizeCardKey(card.front);
    const backKey = card.back ? normalizeCardKey(card.back) : '';
    const fullKey = frontKey && backKey ? `${frontKey} ${backKey}` : '';
    const ansKey = normalizedAnswerKey(card);
    const words = ansKey ? significantWords(`${card.front} ${card.back ?? ''}`) : null;

    const isExactDup = (frontKey && seenFronts.has(frontKey)) || (fullKey && seenFull.has(fullKey));
    const isNearDup =
      !isExactDup &&
      ansKey &&
      words &&
      (byAnswer.get(ansKey)?.some((prev) => highWordOverlap(prev, words)) ?? false);

    if (isExactDup || isNearDup) {
      skippedDuplicates += 1;
      continue;
    }
    remember(card);
    kept.push(card);
  }
  return { cards: kept, skippedDuplicates };
}

export type DraftGeneratorFn = (params: DraftGenerationParams) => Promise<DraftGenerationResult>;

/**
 * An error from a draft attempt that still used tokens (for example, the model
 * answered in the wrong format). The route logs `usage` so that the attempt
 * counts toward the user's monthly limits.
 */
/**
 * A draft that takes longer than this is stuck. It is far above what a large
 * batch (100 cards) needs, so it never cuts one short.
 */
export const DRAFT_TIMEOUT_MS = 10 * 60 * 1000;

/** The model did not answer in time. A retry would only make the user wait as long again. */
export class DraftTimeoutError extends Error {}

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

export function buildDraftPrompts(params: DraftGenerationParams): { system: string; prompt: string } {
  const styleInstruction =
    params.style === 'cloze'
      ? 'Generate ONLY cloze cards using {{word}} double-curly-brace syntax for blanks.'
      : params.style === 'basic'
        ? 'Generate ONLY basic front/back question-and-answer cards.'
        : 'Mix basic front/back cards and cloze cards (using {{word}} double-curly-brace syntax for blanks).';

  const existingStacksLine =
    params.existingStackNames && params.existingStackNames.length > 0
      ? `Existing stacks: ${params.existingStackNames.join(', ')}.`
      : 'The user has no stacks yet.';

  const maxCards = params.maxCards ?? DEFAULT_MAX_DRAFT_CARDS;
  const system = [
    'You create concise, high-clarity spaced repetition flashcards.',
    '',
    'AUDIENCE & FOCUS:',
    '- Strictly follow the user’s stated skill level, practical or theoretical focus, and any topics to include or avoid.',
    '- Never pad larger batches with off-level academic trivia or equations unless the user asks for them.',
    '- When notes are pasted, stick to the facts in those notes. When only a topic is named, pick concrete, useful facts.',
    '- Each card must test one clear, self-contained concept. Avoid long paragraphs.',
    '',
    'LANGUAGE:',
    '- Write every card (front, back, and hint) in the same language as the user’s notes, unless they ask for another language or a translation deck.',
    '',
    'CARD STYLE & QUALITY:',
    `- ${styleInstruction}`,
    '- Basic cards: write one specific, unambiguous question or prompt on the front, and a short, direct answer on the back.',
    '- Formatting: strictly follow any layout or formatting requests in the user’s prompt. Card fronts and backs support single line breaks (\\n), blank lines (\\n\\n — use \\n\\n when the user asks for a line break or blank line between parts, such as a definition followed by an example sentence), and basic Markdown (**bold**, *italic*, ~~strikethrough~~, `code`, fenced code blocks, and bullet lists).',
    '- Cloze cards: hide ONLY the single key term, name, or number using {{word}} (1-3 words, usually 1 blank per card). Never hide vague words, generic verbs, or long phrases that have many valid answers. A knowledgeable learner must be able to deduce the exact missing word from the sentence alone; if not, rewrite the sentence or use a basic card when style allows. In agglutinative languages such as Turkish, keep suffixes outside {{...}} when natural. Leave back empty unless a brief extra note genuinely helps.',
    '- Hints: leave hint empty unless a short clue genuinely helps recall without giving away the answer.',
    `- Count: if the user specifies a card count (up to ${maxCards}), follow that count; otherwise generate around ${params.count} cards.`,
    '',
    'AVOIDING DUPLICATES:',
    '- If <existing_cards> is provided, those cards are already in the selected stack. Do not repeat, rephrase, or test the same underlying fact from a different or reversed angle (for example, if a card already asks for the year an event happened or hides that date in a cloze, do not add another card asking which event happened in that year, or vice versa).',
    '- Within the batch you generate, every card must test a distinct fact — never create two cards covering the same event, person, date, or concept from different angles.',
    '- If <previous_drafts> is provided, do not repeat or rephrase those previous drafts either.',
    '- If the user’s notes clearly ask for a different or brand-new stack, ignore <existing_cards>.',
    '',
    'STACK NAME:',
    `- ${existingStacksLine}`,
    '- If the user explicitly names a stack or deck to create or add to — in ANY language (for example "stack", "deck", "deste", "yığın", "set", "new stack called X", "X adlı deste") — even inside a long prompt, set suggestedStackName to that name (reusing the exact casing of an existing stack if it matches case-insensitively). Otherwise omit suggestedStackName.',
  ].join('\n');

  const promptParts: string[] = [];
  if (params.selectedStackName) {
    promptParts.push(`<selected_stack>${params.selectedStackName}</selected_stack>`);
  }
  if (params.existingCardFronts && params.existingCardFronts.length > 0) {
    promptParts.push(`<existing_cards>\n${params.existingCardFronts.join('\n')}\n</existing_cards>`);
  }
  if (params.excludeFronts && params.excludeFronts.length > 0) {
    const cleaned = params.excludeFronts.map((f) => compactCardFront(f)).filter(Boolean);
    if (cleaned.length > 0) {
      promptParts.push(`<previous_drafts>\n${cleaned.join('\n')}\n</previous_drafts>`);
    }
  }
  promptParts.push(`<notes>\n${params.notes}\n</notes>`);

  return { system, prompt: promptParts.join('\n\n') };
}

export async function generateFlashcards(params: DraftGenerationParams): Promise<DraftGenerationResult> {
  const model = buildLanguageModel(params.provider, params.apiKey, params.model);
  const { system, prompt } = buildDraftPrompts(params);

  const maxCards = params.maxCards ?? DEFAULT_MAX_DRAFT_CARDS;
  let result;
  const deadline = AbortSignal.timeout(params.timeoutMs ?? DRAFT_TIMEOUT_MS);
  try {
    result = await generateText({
      model,
      abortSignal: deadline,
      output: Output.object({ schema: createGeneratedCardsBatchSchema(maxCards) }),
      system,
      prompt,
    });
  } catch (err) {
    if (deadline.aborted) throw new DraftTimeoutError('The AI model did not answer in time.', { cause: err });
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
