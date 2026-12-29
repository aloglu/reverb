/** Lower case for searches. Capitals with accents match too, and so does the Turkish İ. */
export function foldCase(text: string): string {
  return text.normalize('NFC').replace(/\u0130/g, 'i').toLowerCase();
}

export function normalizeCardKey(text: string): string {
  return text
    .replace(/\{\{([^}]+)\}\}/g, '$1')
    .replace(/\u0130/g, 'i')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u0307/g, '')
    // Signs that change the meaning stay: 2 + 3 is not 2 × 3, −5 is not 5, and C++ is not C#.
    // A hyphen after a word is only a hyphen: COVID-19.
    .replace(/(?<!\p{L}\s*)-(?=\s*\d)/gu, '−')
    .replace(/(?<=\d\s*)\*(?=\s*\d)/g, '×')
    .replace(/(?<=\d\s*)\/(?=\s*\d)/g, '÷')
    .replace(/(?<=\p{L})#/gu, '♯')
    .replace(/[+−×÷=<>±√♯]/g, ' $& ')
    .replace(/[^\p{L}\p{N}+−×÷=<>±√♯]+/gu, ' ')
    .trim();
}

/** The hidden words of a cloze front. */
function hiddenWords(front: string): string {
  const clozes: string[] = [];
  for (const match of front.matchAll(/\{\{([^}]+)\}\}/g)) {
    const part = normalizeCardKey(match[1]);
    if (part) clozes.push(part);
  }
  return clozes.join(' ');
}

/** The answer of a card: its back, or the hidden words of a cloze front. */
function normalizedAnswerKey(card: { front: string; back?: string }): string {
  return (card.back && normalizeCardKey(card.back)) || hiddenWords(card.front);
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
 * True for a card that is not in `existing` or earlier in the same file, with the same front
 * and the same back. A file is the user's own data, so cards that only look alike stay.
 */
export function createExactFilter(existing: CardWords[]) {
  // Keep the blanks and signs, including a leading minus. Only ignore line endings, spacing and
  // ordinary end punctuation.
  const part = (s: string) => foldCase(s.trim()).replace(/\s+/g, ' ').replace(/([\p{L}\p{N}])[.!?]+$/u, '$1');
  const key = (c: CardWords) => JSON.stringify([part(c.front), part(c.back ?? '')]);
  const seen = new Set(existing.map(key));
  return (card: CardWords): boolean => {
    const k = key(card);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
}

type CardWords = { front: string; back?: string };

/**
 * Finds cards that repeat an existing card or an earlier card of the same run, after
 * normalization: the same front, or nearly the same words with the
 * same answer. Takes one card at a time, because drafts come in one after the other.
 */
export function createDuplicateFilter(existingCards: (string | CardWords)[], { remembers = true } = {}) {
  // Each front with the words hidden in it. One sentence that hides another word is another card.
  const seenFronts = new Map<string, Set<string>>();
  // The overlap check ignores short words, including the signs that distinguish two questions.
  const group = (card: CardWords) => {
    const answer = normalizedAnswerKey(card);
    const signs = normalizeCardKey(card.front).match(/[+−×÷=<>±√♯]/g);
    return answer && JSON.stringify([answer, signs]);
  };
  const byAnswer = new Map<string, Set<string>[]>();

  const remember = (card: CardWords) => {
    const frontKey = normalizeCardKey(card.front);
    if (frontKey) seenFronts.set(frontKey, (seenFronts.get(frontKey) ?? new Set()).add(hiddenWords(card.front)));
    const ansKey = group(card);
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
    const hidden = hiddenWords(card.front);
    const known = seenFronts.get(frontKey);
    if (known && (!hidden || known.has('') || known.has(hidden))) return false;
    const ansKey = group(card);
    if (ansKey) {
      const words = significantWords(`${card.front} ${card.back ?? ''}`);
      if (byAnswer.get(ansKey)?.some((prev) => highWordOverlap(prev, words))) return false;
    }
    if (remembers) remember(card);
    return true;
  };
}
