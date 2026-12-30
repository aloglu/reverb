import { markdownToSpeechText, stripMarkdownSyntax } from './markdown.js';

export interface ClozeSegment {
  type: 'text' | 'blank';
  value: string;
  index?: number;
}

const CLOZE_REGEX = /\{\{([^{}]+)\}\}/g;

/**
 * Parses a Cloze string using `{{word}}` syntax into ordered text and blank segments.
 * Leaves single braces `{}` and square brackets `[]` untouched so code cards stay safe.
 */
export function parseCloze(input: string): ClozeSegment[] {
  const segments: ClozeSegment[] = [];
  let lastIndex = 0;
  let blankIndex = 0;

  for (const match of input.matchAll(CLOZE_REGEX)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > lastIndex) {
      segments.push({ type: 'text', value: input.slice(lastIndex, matchIndex) });
    }
    const content = match[1].trim();
    if (content.length > 0) {
      segments.push({ type: 'blank', value: content, index: blankIndex++ });
    }
    lastIndex = matchIndex + match[0].length;
  }

  if (lastIndex < input.length) {
    segments.push({ type: 'text', value: input.slice(lastIndex) });
  }

  return segments;
}

/**
 * A cloze front as Markdown, with one mark for each hidden word. So a word can
 * be hidden anywhere: in a code block, in a list or in bold text.
 * `splitClozeMarks` finds the marks again.
 */
export function clozeMarkdown(front: string) {
  const words: string[] = [];
  const marks = new Map<string, number>();
  // A front has at most 4000 characters, so the 4096 private marks always suffice.
  const used = new Set(front);
  let code = 0xe000;
  const markdown = parseCloze(front)
    .map((seg) => {
      if (seg.type === 'text') return seg.value;
      let mark = String.fromCodePoint(code++);
      while (used.has(mark)) mark = String.fromCodePoint(code++);
      marks.set(mark, words.length);
      words.push(seg.value);
      return mark;
    })
    .join('');
  return { markdown, words, marks };
}

/** The text between the marks, and for each mark the number of its hidden word. */
export function splitClozeMarks(text: string, marks: ReadonlyMap<string, number>): (string | number)[] {
  const parts: (string | number)[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const index = marks.get(text[i]);
    if (index === undefined) continue;
    if (i > start) parts.push(text.slice(start, i));
    parts.push(index);
    start = i + 1;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

/** A cloze front as plain text. `show` says what stands in the place of a hidden word. */
export function clozePlainText(front: string, show: (word: string) => string): string {
  const { markdown, words, marks } = clozeMarkdown(front);
  return splitClozeMarks(markdownToSpeechText(markdown), marks)
    .map((part) => (typeof part === 'string' ? part : show(words[part])))
    .join('');
}

export function hasClozeBlanks(input: string): boolean {
  return parseCloze(input).some((seg) => seg.type === 'blank');
}

/**
 * The type of a card, from its front: hidden words make a cloze card, no
 * hidden words a basic card. One rule for every way a card is made or changed
 * (a cloze card with no hidden word would show nothing to recall).
 */
export function cardTypeOf(front: string): 'basic' | 'cloze' {
  return hasClozeBlanks(front) ? 'cloze' : 'basic';
}

export function extractClozeAnswers(input: string): string[] {
  return parseCloze(input)
    .filter((seg) => seg.type === 'blank')
    .map((seg) => seg.value);
}

/** True for a blank that was opened but not closed, closed but not opened, or left empty. */
export function hasBrokenCloze(input: string): boolean {
  return /\{\{|\}\}/.test(input.replace(CLOZE_REGEX, (blank, word: string) => (word.trim() ? ' ' : blank)));
}

/**
 * The form of a text to compare in a search. Case does not matter, and I, İ, ı and i are
 * one letter: the case rules for them depend on the language, which a search does not know.
 */
export function searchKey(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/i\u0307|ı/g, 'i');
}

export function stripClozeSyntax(input: string): string {
  return parseCloze(input)
    .map((seg) => seg.value)
    .join('');
}

/** Fast deterministic text fingerprint so the audio URL changes whenever the card text changes. */
export function speechTextTag(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).slice(0, 12);
}

function normalizeSpeechLines(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[-*•]\s+/, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/ +,/g, ',')
        .replace(/(,\s*){2,}/g, ', ')
        .replace(/,\s*([.,!?;:])/g, '$1')
        .replace(/^,\s*/, '')
        .replace(/,\s*$/, '')
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Plain spoken text for one side of a card.
 * - Basic front/back: that side's text, with Markdown symbols removed and line breaks preserved.
 * - Cloze front: the visible sentence with each hidden word silent (never returned).
 * - Cloze back: the full sentence with hidden words filled in.
 * Returns an empty string when the visible side has no speakable text.
 */
export function spokenCardText(
  card: { cardType: 'basic' | 'cloze'; front: string; back: string },
  side: 'front' | 'back',
): string {
  const isCloze = card.cardType === 'cloze' || hasClozeBlanks(card.front);
  if (isCloze) {
    if (side === 'back') return normalizeSpeechLines(clozePlainText(card.front, (word) => word));
    if (!clozePlainText(card.front, () => '').trim()) return '';
    return normalizeSpeechLines(clozePlainText(card.front, () => ', '));
  }
  const raw = side === 'front' ? card.front : card.back;
  return markdownToSpeechText(raw)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

export interface DiffPart {
  kind: 'match' | 'extra' | 'missing';
  text: string;
}

export interface TypedRecallResult {
  normalizedInput: string;
  normalizedExpected: string;
  exactMatch: boolean;
  parts: DiffPart[];
}

/** Lower case. "İ" becomes a plain "i", not an "i" with a second dot on it. */
const plainLowerCase = (s: string) => s.replace(/İ/g, 'i').toLowerCase();
/** Lower case in Turkish and Azerbaijani, where the small form of "I" is "ı". */
const dottedLowerCase = (s: string) => plainLowerCase(s.replace(/I/g, 'ı'));

/**
 * Normalizes whitespace, case, and outer/common punctuation for forgiving typed recall.
 */
export function normalizeRecallText(text: string, lowerCase: (s: string) => string = plainLowerCase): string {
  return lowerCase(stripMarkdownSyntax(text).normalize('NFKC'))
    .replace(/[.,!?;:'"“”‘’()[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes a character-level visual diff between typed input and expected answer.
 * The user always selects the final FSRS rating.
 */
export function diffTypedRecall(input: string, expected: string): TypedRecallResult {
  let a = normalizeRecallText(input);
  let b = normalizeRecallText(expected);
  // "Işık" and "ışık" are the same word, but only by the Turkish rule for "I".
  // The small letters "ı" and "i" stay different: they make different words.
  if (a !== b && /[ıİ]/.test(input + expected)) {
    a = normalizeRecallText(input, dottedLowerCase);
    b = normalizeRecallText(expected, dottedLowerCase);
  }

  if (a === b) {
    return {
      normalizedInput: a,
      normalizedExpected: b,
      exactMatch: true,
      parts: a.length > 0 ? [{ kind: 'match', text: a }] : [],
    };
  }

  // Standard LCS dynamic programming table for clean, short answer diffs
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const raw: DiffPart[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ kind: 'match', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ kind: 'extra', text: a[i] });
      i++;
    } else {
      raw.push({ kind: 'missing', text: b[j] });
      j++;
    }
  }
  while (i < m) raw.push({ kind: 'extra', text: a[i++] });
  while (j < n) raw.push({ kind: 'missing', text: b[j++] });

  // Merge adjacent parts of the same kind
  const parts: DiffPart[] = [];
  for (const p of raw) {
    const prev = parts[parts.length - 1];
    if (prev && prev.kind === p.kind) {
      prev.text += p.text;
    } else {
      parts.push({ ...p });
    }
  }

  return {
    normalizedInput: a,
    normalizedExpected: b,
    exactMatch: false,
    parts,
  };
}
