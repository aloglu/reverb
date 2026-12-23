import { APICallError, generateText, Output, RetryError, streamText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { and, eq, gte } from 'drizzle-orm';
import { changedCardsSchema, generatedCardsSchema, type AiProvider, type DraftStyle } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { aiUsageLogs } from '../db/schema.js';
import { buildDraftPrompts, type PromptCard, type PromptInput } from './aiPrompt.js';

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

export interface DraftGenerationParams extends PromptInput {
  provider: AiProvider;
  apiKey: string;
  model: string;
  /** Called with each card as soon as the model has written it, and the stack that the notes name. */
  onCard?: (card: GeneratedCard, stackName?: string) => void;
  /** The user stops the draft. The cards that are written by then stay. */
  signal?: AbortSignal;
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

export interface GeneratedCard {
  cardType: 'basic' | 'cloze';
  front: string;
  back: string;
  hint: string;
  /** For a change: the number of the draft that this card replaces (from 1). */
  replaces?: number | null;
}

export interface DraftGenerationResult extends DraftUsage {
  suggestedStackName?: string;
  cards: GeneratedCard[];
  /** For a change: the numbers of the drafts (from 1) that the user does not want any more. */
  remove?: number[];
  /** Cards that could not be used (no answer, no blank) and were left out. */
  unusable?: number;
  /** The answer ended before the model was done: the user stopped it, or it hit a limit or an error. */
  cutShort?: 'stopped' | 'length' | 'error';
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

type CardWords = { front: string; back?: string };

/**
 * Finds cards that repeat an existing card or an earlier card of the same run, after
 * normalization: the same front, the same front and back, or nearly the same words with the
 * same answer. Takes one card at a time, because drafts come in one after the other.
 */
export function createDuplicateFilter(existingCards: (string | CardWords)[], { remembers = true } = {}) {
  const seenFronts = new Set<string>();
  const seenFull = new Set<string>();
  const byAnswer = new Map<string, Set<string>[]>();

  const remember = (card: CardWords) => {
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
  for (const item of existingCards) remember(typeof item === 'string' ? { front: item } : item);

  /** True if the card is new. It is then remembered, unless `remembers` is false: cards are compared with `existingCards` only. */
  return (card: CardWords): boolean => {
    const frontKey = normalizeCardKey(card.front);
    const backKey = card.back ? normalizeCardKey(card.back) : '';
    if ((frontKey && seenFronts.has(frontKey)) || (frontKey && backKey && seenFull.has(`${frontKey} ${backKey}`))) return false;
    const ansKey = normalizedAnswerKey(card);
    if (ansKey) {
      const words = significantWords(`${card.front} ${card.back ?? ''}`);
      if (byAnswer.get(ansKey)?.some((prev) => highWordOverlap(prev, words))) return false;
    }
    if (remembers) remember(card);
    return true;
  };
}

export type DraftGeneratorFn = (params: DraftGenerationParams) => Promise<DraftGenerationResult>;

/**
 * A draft that takes longer than this is stuck. It is far above what a large
 * batch (100 cards) needs, so it never cuts one short.
 */
export const DRAFT_TIMEOUT_MS = 10 * 60 * 1000;

/** The model did not answer in time. A retry would only make the user wait as long again. */
export class DraftTimeoutError extends Error {}

/**
 * An error from a draft attempt that still used tokens (for example, the model
 * answered in the wrong format). `usage` is logged, so that the attempt counts
 * toward the user's monthly limits.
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

/**
 * One card from the model, cleaned, or null if it cannot be studied. Each card is checked on
 * its own, so one bad card never costs the others.
 */
export function cleanCard(raw: unknown, style: DraftStyle = 'mixed'): GeneratedCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const front = text(r.front, 4000)
    // The blank syntax of other apps: {{c1::word}} or {{c1::word::hint}}.
    .replace(/\{\{c\d+::([^{}]*?)(?:::[^{}]*)?\}\}/g, '{{$1}}')
    // An empty blank hides nothing.
    .replace(/\{\{\s*\}\}/g, '')
    .trim();
  const back = text(r.back, 4000);
  const hint = text(r.hint, 500);
  if (!front) return null;
  const cloze = /\{\{[^}]+\}\}/.test(front);
  // No blank and no answer: there is nothing to recall.
  if (!cloze && !back) return null;
  // The user asked for the other type only.
  if (style === (cloze ? 'basic' : 'cloze') && !(cloze && back)) return null;
  // Everything is hidden: there is nothing to go by.
  if (cloze && !back && !hint && !/[\p{L}\p{N}]/u.test(front.replace(/\{\{[^}]+\}\}/g, ''))) return null;
  const replaces = typeof r.replaces === 'number' ? r.replaces : null;
  return { cardType: cloze ? 'cloze' : 'basic', front, back, hint, replaces };
}

/** Some models write text around the JSON, or a code block: take the JSON out of it. */
function findJson(text: string): { cards?: unknown; suggestedStackName?: unknown; remove?: unknown } | null {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from < 0 || to <= from) return null;
  try {
    return JSON.parse(text.slice(from, to + 1)) as { cards?: unknown };
  } catch {
    return null;
  }
}

/** About how many tokens a text is. Used only when the provider could not report it. */
const roughTokens = (text: string) => Math.ceil(text.length / 3);

/**
 * Ask the model, and take each card as it comes. If the answer breaks off (Stop, a limit, a
 * lost connection), the cards that were complete by then are the result.
 */
export async function generateFlashcards(params: DraftGenerationParams): Promise<DraftGenerationResult> {
  const { system, prompt } = buildDraftPrompts(params);
  const deadline = AbortSignal.timeout(params.timeoutMs ?? DRAFT_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([deadline, params.signal]) : deadline;
  const change = params.task?.kind === 'change';

  let failure: unknown;
  const stream = streamText({
    model: buildLanguageModel(params.provider, params.apiKey, params.model),
    abortSignal: signal,
    output: Output.object({ schema: change ? changedCardsSchema : generatedCardsSchema }),
    system,
    prompt,
    onError: ({ error }) => {
      failure = error;
    },
  });

  const cards: GeneratedCard[] = [];
  let read = 0;
  let unusable = 0;
  let written = '';
  let stackName: unknown;
  let last: unknown[] = [];
  let remove: unknown;
  const notesKey = normalizeCardKey(params.notes);
  /** The model sometimes picks a stack that only fits the topic: the name must be in the notes. */
  const namedStack = (): string | undefined => {
    const name = typeof stackName === 'string' ? stackName.trim().slice(0, 80) : '';
    const key = normalizeCardKey(name);
    return key && notesKey.includes(key) ? name : undefined;
  };
  /** Take the cards up to `count`. The model may write more than it was asked for: those are left out. */
  const take = (list: unknown[], count: number) => {
    for (; read < count; read++) {
      // A change can ask for the other card type.
      const card = cleanCard(list[read], change ? 'mixed' : params.style);
      if (!card) unusable += 1;
      else if (cards.length < params.maxCards) {
        cards.push(card);
        params.onCard?.(card, namedStack());
      }
    }
  };

  try {
    for await (const partial of stream.partialOutputStream) {
      const now = partial as { cards?: unknown[]; suggestedStackName?: unknown; remove?: unknown };
      remove = now.remove;
      stackName = now.suggestedStackName ?? stackName;
      last = Array.isArray(now.cards) ? now.cards : last;
      // The last card in the list is still being written.
      take(last, last.length - 1);
    }
  } catch (err) {
    failure ??= err;
  }

  // Each of these fails on its own when the answer broke off.
  const settle = <T>(p: PromiseLike<T>) => Promise.resolve(p).then((v) => v, () => undefined);
  const [rawUsage, meta, finish, text] = await Promise.all([
    settle(stream.usage),
    settle(stream.providerMetadata),
    settle(stream.finishReason),
    settle(stream.text),
  ]);
  written = text ?? JSON.stringify(last);
  const stopped = signal.aborted;
  const complete = !failure && !stopped && finish !== 'length' && finish !== 'error';
  if (complete) take(last, last.length);
  if (complete && read === 0) {
    const found = findJson(written);
    if (Array.isArray(found?.cards)) {
      take(found.cards, found.cards.length);
      stackName = found.suggestedStackName;
      last = found.cards;
      remove = found.remove;
    }
  }

  const reported = rawUsage && (rawUsage.inputTokens || rawUsage.outputTokens);
  // A stopped answer has no token count, but the provider charges for it: count it roughly.
  const reachedModel = written.length > 2 || stopped;
  const usage = reported
    ? toDraftUsage(params.model, rawUsage, meta)
    : reachedModel
      ? toDraftUsage(params.model, { inputTokens: roughTokens(system + prompt), outputTokens: roughTokens(written) }, undefined)
      : null;

  if (cards.length === 0) {
    if (deadline.aborted) throw new DraftTimeoutError('The AI model did not answer in time.', { cause: failure });
    if (failure) throw new DraftGenerationError(failure, usage);
    if (finish === 'length') throw new DraftGenerationError(new Error('No output generated.'), usage);
    // An empty list is an answer ("nothing new to add"). No list at all is not.
    if (!stopped && !/"cards"\s*:/.test(written)) throw new DraftGenerationError(new Error('The answer had no cards in it (wrong format).'), usage);
  }

  return {
    suggestedStackName: namedStack(),
    cards,
    // A list that broke off can miss the card that takes the place of a removed one.
    remove: change && complete && Array.isArray(remove) ? remove.filter((n): n is number => typeof n === 'number') : undefined,
    unusable,
    cutShort: params.signal?.aborted ? 'stopped' : finish === 'length' ? 'length' : failure || stopped ? 'error' : undefined,
    ...(usage ?? { inputTokens: 0, outputTokens: 0, costMicroUsd: 0, estimated: true }),
  };
}

export interface AiFailure {
  message: string;
  /** Another try can work: a wrong format, or a provider that was busy for a moment. */
  retry: boolean;
  /** It cannot work with this key or this model. */
  wrong?: 'key' | 'model';
}

/** Say what went wrong in words that tell the user what to do. */
export function explainAiError(err: unknown, model: string): AiFailure {
  if (err instanceof DraftTimeoutError) {
    return { message: 'The AI model took too long. Ask for fewer cards, or choose a faster model.', retry: false };
  }
  let cause: unknown = err;
  if (cause instanceof DraftGenerationError) cause = cause.cause;
  if (RetryError.isInstance(cause)) cause = cause.lastError;
  const raw = cause instanceof Error ? cause.message : String(cause);
  const lower = raw.toLowerCase();
  const status = APICallError.isInstance(cause) ? cause.statusCode : undefined;

  // The model stopped before it wrote an answer (usually its output limit). A retry would stop the same way.
  if (lower.includes('no output generated')) {
    return { message: 'The AI model stopped before it wrote the cards. Ask for fewer cards or use shorter notes.', retry: false };
  }
  if (status === 401 || status === 403 || /invalid api key|api key not valid|unauthorized/.test(lower)) {
    return { message: 'The provider refused the API key. Check it in Settings, under AI.', retry: false, wrong: 'key' };
  }
  if (lower.includes('in-flight')) {
    return { message: 'The credit at the AI provider is too low for this request while others run. Wait a moment, or add credit there.', retry: false };
  }
  if (status === 402 || /insufficient (credits|balance|quota)|exceeded your current quota|credit balance is too low/.test(lower)) {
    return { message: 'The account at the AI provider has no credit left. Add credit there, then try again.', retry: false };
  }
  if (status === 404 || /model.{0,60}(not found|does not exist)|not a valid model|no endpoints found/.test(lower)) {
    return { message: `The provider does not know the model "${model}". Check the Model ID in Settings, under AI.`, retry: false, wrong: 'model' };
  }
  if (status === 429 || lower.includes('rate limit')) {
    return { message: 'The provider is limiting requests right now. Wait a moment and try again.', retry: false };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return { message: `The provider refused the request: ${raw.replace(/\s+/g, ' ').slice(0, 160)}`, retry: false };
  }
  if (lower.includes('wrong format')) {
    return { message: 'The AI model answered in a wrong format. Try again, or choose another model.', retry: true };
  }
  if (status === undefined && /fetch failed|cannot connect|network|econn|enotfound|socket/.test(lower)) {
    return { message: 'The server could not reach the AI provider. Check its internet connection.', retry: true };
  }
  return { message: 'The AI provider had a problem. Try again in a moment.', retry: true };
}

/** A test of a key that takes longer than this says nothing about the key. */
const KEY_TEST_TIMEOUT_MS = 20_000;

export interface KeyTest {
  /** The key or the model is wrong: do not save it. */
  refused?: string;
  /** The key could not be tested, or cannot be used right now. It can still be right. */
  warning?: string;
}
export type KeyTestFn = (provider: AiProvider, apiKey: string, model: string) => Promise<KeyTest>;

/** Send the shortest request there is, so a wrong key or model shows in Settings and not at the first draft. */
export const testAiKey: KeyTestFn = async (provider, apiKey, model) => {
  const signal = AbortSignal.timeout(KEY_TEST_TIMEOUT_MS);
  try {
    // An answer that is cut off is fine too: the provider took the key and the model.
    await generateText({ model: buildLanguageModel(provider, apiKey, model), prompt: 'Reply with OK.', maxOutputTokens: 64, maxRetries: 0, abortSignal: signal });
    return {};
  } catch (err) {
    if (signal.aborted) return { warning: 'Saved, but the AI provider did not answer the test in time.' };
    const why = explainAiError(err, model);
    if (why.wrong === 'key') return { refused: 'The provider refused this API key, so it was not saved.' };
    if (why.wrong === 'model') return { refused: `The provider does not know the model "${model}", so it was not saved.` };
    return { warning: `Saved, but the test failed. ${why.message}` };
  }
};

/** Whole cards of a stack that show the model its layout and tone: the newest ones that are not very long. */
export function pickExampleCards(stackCards: { front: string; back: string; hint?: string; createdAt: number }[], count = 3): PromptCard[] {
  return [...stackCards]
    .filter((c) => c.front.trim() && c.front.length + c.back.length <= 600)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, count)
    .map((c) => ({ front: c.front, back: c.back, hint: c.hint }));
}

export { buildDraftPrompts } from './aiPrompt.js';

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
