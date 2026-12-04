import { DEFAULT_PRESET_OPTIONS } from '@reverb/shared';
import { createInitialFsrsFields, type CardFsrsFields } from '../fsrs.js';
import { htmlToText } from './html.js';
import { memoryFromHistory, memoryFromSm2 } from './memory.js';
import type { AnkiCard, AnkiCollection, AnkiNote, AnkiNotetype, AnkiRevlog } from './reader.js';
import { CLOZE_CLOSE, CLOZE_OPEN, renderTemplate, type RenderContext } from './template.js';

/** One reverb card, ready to save. Images are Anki media names. */
export interface PlannedCard {
  sourceKey: string;
  deckId: number;
  cardType: 'basic' | 'cloze';
  front: string;
  back: string;
  hint: string;
  tags: string;
  frontImage: string | null;
  backImage: string | null;
  suspended: boolean;
  fsrs: CardFsrsFields;
  createdAt: number;
  reviews: PlannedReview[];
}
export interface PlannedReview {
  rating: number;
  reviewedAt: number;
  elapsedMs: number;
  stateBefore: number;
  stateAfter: number;
}
export interface PlannedStack {
  deckId: number;
  name: string;
  configId: number | null;
  newLimit: number | null;
  reviewLimit: number | null;
}
export interface PlannedPreset {
  configId: number;
  name: string;
  newPerDay: number;
  reviewsPerDay: number;
  desiredRetention: number;
  maximumIntervalDays: number;
  fsrsWeights: number[] | null;
}

/** What the import could not keep. Each count is a number of cards unless named otherwise. */
export interface ImportNotes {
  imageOcclusion: number;
  noFront: number;
  unknownNoteType: number;
  sounds: number;
  extraImages: number;
  formatting: number;
  buried: number;
  flagged: number;
  shortened: number;
  typeInAnswer: number;
  invalidFsrsParams: number;
}

export interface ImportPlan {
  stacks: PlannedStack[];
  presets: PlannedPreset[];
  cards: PlannedCard[];
  notes: ImportNotes;
}

const DAY_MS = 86_400_000;
const STACK_NAME_MAX = 80;
const PRESET_NAME_MAX = 40;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const HR_ANSWER = /<hr[^>]*\bid\s*=\s*["']?answer\b["']?[^>]*>/i;

export function stackNameFor(path: string[]): string {
  const name = path.map((p) => p.trim()).filter(Boolean).join(' › ') || 'Anki';
  return name.length > STACK_NAME_MAX ? `${name.slice(0, STACK_NAME_MAX - 1)}…` : name;
}

function limitText(text: string, max: number, notes: ImportNotes, counted: { done: boolean }) {
  if (text.length <= max) return text;
  if (!counted.done) {
    notes.shortened++;
    counted.done = true;
  }
  return `${text.slice(0, max - 1)}…`;
}

function validParams(p: number[] | null): number[] | null {
  if (!p) return null;
  return [17, 19, 21].includes(p.length) && p.every(Number.isFinite) ? p : null;
}

interface Rendered {
  cardType: 'basic' | 'cloze';
  front: string;
  back: string;
  hint: string;
  frontImages: string[];
  backImages: string[];
  sounds: number;
  formatted: boolean;
  typeInAnswer: boolean;
}

/** Turn an Anki card into plain-text front, back and hint, as Anki would show them. */
export function renderAnkiCard(nt: AnkiNotetype, note: AnkiNote, ord: number, deckName: string): Rendered | null {
  const fields: Record<string, string> = {};
  nt.fields.forEach((name, i) => (fields[name] = note.fields[i] ?? ''));
  const tmpl = nt.cloze ? nt.templates[0] : nt.templates[ord];
  if (!tmpl) return null;
  const hints: string[] = [];
  const tts = { count: 0 };
  const base: Omit<RenderContext, 'side'> = {
    fields,
    tags: note.tags,
    notetypeName: nt.name,
    deckName,
    cardName: tmpl.name,
    clozeOrd: nt.cloze ? ord + 1 : undefined,
    hints,
    tts,
  };
  const qHtml = renderTemplate(tmpl.qfmt, { ...base, side: 'question', clozeMode: 'mark' });
  const answerCtx: RenderContext = { ...base, side: 'answer', hints: undefined, frontSide: '', clozeMode: nt.cloze ? 'drop' : undefined };
  let aHtml = renderTemplate(tmpl.afmt, answerCtx);
  const parts = aHtml.split(HR_ANSWER);
  if (parts.length > 1) aHtml = parts[parts.length - 1];

  const q = htmlToText(qHtml);
  const a = htmlToText(aHtml);
  let front = q.text;
  let cardType: 'basic' | 'cloze' = 'basic';
  if (nt.cloze && front.includes(CLOZE_OPEN)) {
    cardType = 'cloze';
    front = front.replace(new RegExp(`${CLOZE_OPEN}([\\s\\S]*?)${CLOZE_CLOSE}`, 'g'), (_m, inner: string) => {
      const word = inner.replace(/[{}]/g, '').trim();
      return word ? `{{${word}}}` : '';
    });
  }
  front = front.replace(new RegExp(`[${CLOZE_OPEN}${CLOZE_CLOSE}]`, 'g'), '');
  return {
    cardType,
    front,
    back: a.text,
    hint: hints.filter(Boolean).join('; '),
    frontImages: q.images,
    backImages: a.images,
    sounds: q.sounds + a.sounds + tts.count,
    formatted: q.formatted || a.formatted,
    typeInAnswer: /\{\{[^}]*type:/.test(tmpl.qfmt),
  };
}

/** reverb FSRS fields for an Anki card, and its review history. */
export function scheduleFor(
  col: AnkiCollection,
  card: AnkiCard,
  params: number[] | null,
  now: number,
): { fsrs: CardFsrsFields; reviews: PlannedReview[] } {
  const crtMs = col.crt * 1000;
  const nowS = Math.floor(now / 1000);
  const today = Math.floor((nowS - col.crt) / 86_400);
  const nextDayAt = col.crt + (today + 1) * 86_400;
  // Cards in a filtered deck keep their real due date in odue.
  const due = card.odid && card.odue ? card.odue : card.due;
  const history = (col.revlog.get(card.id) ?? []).filter((e) => e.ease >= 1 && e.ease <= 4 && e.type <= 3 && !(e.type === 3 && e.factor === 0));
  const reviews = toReviews(history);

  const fields = createInitialFsrsFields(now);
  if (card.type === 0) return { fsrs: { ...fields, due: now }, reviews };

  const dueMs = due > 1_000_000_000 ? due * 1000 : crtMs + due * DAY_MS;
  let memory: { stability: number; difficulty: number } | null =
    typeof card.data.s === 'number' && typeof card.data.d === 'number' && card.data.s > 0
      ? { stability: card.data.s, difficulty: card.data.d }
      : memoryFromHistory(params, col.revlog.get(card.id) ?? [], nextDayAt);
  if (!memory && card.ivl > 0) memory = memoryFromSm2(params, (card.factor || 2500) / 1000, card.ivl);
  if (!memory) {
    // A learning card with no history: start it again as new, as there is nothing to go on.
    return { fsrs: { ...fields, due: now }, reviews };
  }

  // As Anki: the stored last review time, else the last review in the history,
  // else none (Anki then counts 0 days since the last review).
  const lastRated = history.length ? history[history.length - 1].id : null;
  const lastReview = typeof card.data.lrt === 'number' && card.data.lrt > 0 ? card.data.lrt * 1000 : lastRated;
  const remaining = card.left % 1000;
  const learningSteps = card.type === 1 ? clamp(2 - remaining, 0, 1) : card.type === 3 ? clamp(1 - remaining, 0, 0) : 0;

  return {
    fsrs: {
      due: dueMs,
      stability: memory.stability,
      difficulty: memory.difficulty,
      elapsedDays: lastReview ? Math.max(0, Math.floor((now - lastReview) / DAY_MS)) : 0,
      scheduledDays: card.type === 2 ? card.ivl : 0,
      learningSteps,
      reps: card.reps,
      lapses: card.lapses,
      state: card.type,
      lastReview,
    },
    reviews,
  };
}

function toReviews(history: AnkiRevlog[]): PlannedReview[] {
  let seenLearning = false;
  return history.map((e) => {
    let before: number;
    if (e.type === 0) {
      before = seenLearning ? 1 : 0;
      seenLearning = true;
    } else before = e.type === 2 ? 3 : 2;
    const after = e.ivl > 0 ? 2 : e.type === 0 ? 1 : 3;
    return { rating: e.ease, reviewedAt: e.id, elapsedMs: clamp(e.time, 0, 3_600_000), stateBefore: before, stateAfter: after };
  });
}

/** Build the whole import from a collection. `existingKeys`: cards already imported before. */
export function planImport(col: AnkiCollection, opts: { now: number; existingKeys: Set<string> }): ImportPlan & { duplicates: number } {
  const notes: ImportNotes = {
    imageOcclusion: 0, noFront: 0, unknownNoteType: 0, sounds: 0, extraImages: 0, formatting: 0, buried: 0,
    flagged: 0, shortened: 0, typeInAnswer: 0, invalidFsrsParams: 0,
  };
  let duplicates = 0;
  const cards: PlannedCard[] = [];
  const usedDecks = new Map<number, PlannedStack>();
  const usedConfigs = new Set<number>();

  // New cards keep Anki's order: by position (due), then card id.
  const newOrder = col.cards
    .filter((c) => c.type === 0)
    .sort((a, b) => (a.odid ? a.odue : a.due) - (b.odid ? b.odue : b.due) || a.id - b.id);
  const newRank = new Map(newOrder.map((c, i) => [c.id, i]));

  for (const card of col.cards) {
    const note = col.notes.get(card.nid);
    const nt = note ? col.notetypes.get(note.mid) : undefined;
    if (!note || !nt) {
      notes.unknownNoteType++;
      continue;
    }
    const sourceKey = `anki:${note.guid}:${card.ord}`;
    if (opts.existingKeys.has(sourceKey)) {
      duplicates++;
      continue;
    }
    if (nt.imageOcclusion || note.fields.some((f) => f.includes('image-occlusion:'))) {
      notes.imageOcclusion++;
      continue;
    }
    const deckId = card.odid || card.did;
    const deck = col.decks.get(deckId);
    const deckPath = deck?.path ?? ['Anki'];
    const r = renderAnkiCard(nt, note, card.ord, deckPath.join('::'));
    if (!r) {
      notes.unknownNoteType++;
      continue;
    }
    if (!r.front && r.frontImages.length === 0) {
      notes.noFront++;
      continue;
    }
    if (r.sounds > 0) notes.sounds++;
    if (r.frontImages.length > 1 || r.backImages.length > 1) notes.extraImages++;
    if (r.formatted) notes.formatting++;
    if (r.typeInAnswer) notes.typeInAnswer++;
    if (card.queue === -2 || card.queue === -3) notes.buried++;
    if (card.flags) notes.flagged++;

    if (!usedDecks.has(deckId)) {
      usedDecks.set(deckId, {
        deckId,
        name: stackNameFor(deckPath),
        configId: deck?.configId ?? null,
        newLimit: deck?.newLimit != null ? clamp(deck.newLimit, 0, 9999) : null,
        reviewLimit: deck?.reviewLimit != null ? clamp(deck.reviewLimit, 0, 9999) : null,
      });
    }
    const configId = deck?.configId ?? null;
    if (configId != null && col.configs.has(configId)) usedConfigs.add(configId);
    const params = configId != null ? validParams(col.configs.get(configId)?.params ?? null) : null;
    const { fsrs, reviews } = scheduleFor(col, card, params, opts.now);

    const counted = { done: false };
    cards.push({
      sourceKey,
      deckId,
      cardType: r.cardType,
      front: limitText(r.front, 4000, notes, counted),
      back: limitText(r.back, 4000, notes, counted),
      hint: limitText(r.hint, 500, notes, counted),
      tags: note.tags.join(' ').slice(0, 2000),
      frontImage: r.frontImages[0] ?? null,
      backImage: r.backImages[0] ?? null,
      suspended: card.queue === -1,
      fsrs,
      createdAt: card.type === 0 ? opts.now - newOrder.length + (newRank.get(card.id) ?? 0) : Math.min(note.id, opts.now),
      reviews,
    });
  }

  const presets: PlannedPreset[] = [];
  for (const id of usedConfigs) {
    const c = col.configs.get(id)!;
    const weights = validParams(c.params);
    if (c.params && !weights) notes.invalidFsrsParams++;
    presets.push({
      configId: id,
      name: c.name.trim().slice(0, PRESET_NAME_MAX) || 'Anki',
      newPerDay: clamp(Math.round(c.newPerDay), 0, 9999),
      reviewsPerDay: clamp(Math.round(c.reviewsPerDay), 0, 9999),
      desiredRetention: clamp(Math.round(c.desiredRetention * 100) / 100, 0.7, 0.99),
      maximumIntervalDays: clamp(Math.round(c.maximumInterval), 1, DEFAULT_PRESET_OPTIONS.maximumIntervalDays),
      fsrsWeights: weights,
    });
  }

  return { stacks: [...usedDecks.values()], presets, cards, notes, duplicates };
}
