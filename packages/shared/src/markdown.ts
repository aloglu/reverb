/**
 * Lightweight, safe Markdown parser and basic syntax highlighter for reverb cards.
 * Supports bold, italic, strikethrough, inline code, fenced code blocks,
 * safe http(s) links, bullet lists, single line breaks, and blank-line paragraphs.
 */

export type MarkdownInline =
  | { type: 'text'; value: string }
  | { type: 'bold'; children: MarkdownInline[] }
  | { type: 'italic'; children: MarkdownInline[] }
  | { type: 'strike'; children: MarkdownInline[] }
  | { type: 'code'; value: string }
  | { type: 'link'; label: string; href: string };

export type MarkdownBlock =
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'list'; items: MarkdownInline[][] }
  | { type: 'code'; lang: string; value: string };

export type CodeTokenKind = 'plain' | 'keyword' | 'string' | 'number' | 'comment' | 'type';

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const SAFE_URL_RE = /^https?:\/\/[^\s<>()]+$/i;

export function isSafeLinkUrl(url: string): boolean {
  return SAFE_URL_RE.test(url.trim());
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const DIGIT = /\p{N}/u;

/**
 * True when a `*` pair in the middle of a word is really arithmetic, as in
 * `2*3*4`, `a*b + c*d` or `x**2 + y**2`. Marking a part of a word still works:
 * `per*ché*`, `H**2**O`.
 */
function isArithmetic(before: string, inner: string, after: string, marker: string): boolean {
  const prev = before.slice(-1);
  const next = after.slice(0, 1);
  if (marker === '*') {
    if (prev === ')' || prev === ']') return true;
    if (!WORD_CHAR.test(prev)) return DIGIT.test(next) && DIGIT.test(inner.slice(-1));
    // Inside a word only letters can be marked, and "a*b*c" is a product of single letters.
    if (!/^\p{L}+$/u.test(inner) || DIGIT.test(prev) || DIGIT.test(next)) return true;
    return inner.length === 1 && !/\p{L}{2}$/u.test(before) && !/^\p{L}{2}/u.test(after);
  }
  if (!WORD_CHAR.test(prev) || !WORD_CHAR.test(next)) return false;
  return /\s/.test(inner) || (DIGIT.test(prev) && DIGIT.test(inner[0])) || (DIGIT.test(inner.slice(-1)) && DIGIT.test(next));
}

/**
 * Parses inline Markdown: `code`, [label](url), **bold**, ~~strike~~, *italic*, _italic_.
 * Never parses HTML; all output is structured AST nodes for safe React rendering.
 */
export function parseMarkdownInline(input: string, depth = 0): MarkdownInline[] {
  if (!input) return [];
  if (depth > 4) return [{ type: 'text', value: input }];

  const nodes: MarkdownInline[] = [];
  let i = 0;

  const pushText = (s: string) => {
    if (!s) return;
    const prev = nodes[nodes.length - 1];
    if (prev && prev.type === 'text') prev.value += s;
    else nodes.push({ type: 'text', value: s });
  };

  while (i < input.length) {
    const ch = input[i];

    // 1. Inline code: `...`
    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end > i + 1 && !input.slice(i + 1, end).includes('\n')) {
        nodes.push({ type: 'code', value: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // 2. Link: [label](https://...)
    if (ch === '[') {
      const closeBracket = input.indexOf(']', i + 1);
      if (closeBracket > i + 1 && input[closeBracket + 1] === '(') {
        const closeParen = input.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = input.slice(i + 1, closeBracket);
          const href = input.slice(closeBracket + 2, closeParen).trim();
          if (!label.includes('\n') && isSafeLinkUrl(href)) {
            nodes.push({ type: 'link', label, href });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 2.5. Bold + Italic: ***...***
    if (ch === '*' && input[i + 1] === '*' && input[i + 2] === '*') {
      const end = input.indexOf('***', i + 3);
      if (end > i + 3) {
        const inner = input.slice(i + 3, end);
        if (inner.trim().length > 0 && !inner.startsWith(' ') && !inner.endsWith(' ')) {
          nodes.push({
            type: 'bold',
            children: [{ type: 'italic', children: parseMarkdownInline(inner, depth + 1) }],
          });
          i = end + 3;
          continue;
        }
      }
    }

    // 3. Bold: **...** or __...__
    if ((ch === '*' && input[i + 1] === '*') || (ch === '_' && input[i + 1] === '_')) {
      const marker = ch + ch;
      const end = input.indexOf(marker, i + 2);
      if (end > i + 2) {
        const inner = input.slice(i + 2, end);
        // As for `_`, a name such as some__thing__else is not bold.
        const plain =
          ch === '_'
            ? WORD_CHAR.test(input[i - 1] ?? '') || WORD_CHAR.test(input[end + 2] ?? '')
            : isArithmetic(input.slice(0, i), inner, input.slice(end + 2), marker);
        if (plain) {
          // Both signs are text: the second one must not open an italic.
          pushText(marker);
          i += 2;
          continue;
        }
        if (inner.trim().length > 0 && !inner.startsWith(' ') && !inner.endsWith(' ')) {
          nodes.push({ type: 'bold', children: parseMarkdownInline(inner, depth + 1) });
          i = end + 2;
          continue;
        }
      }
    }

    // 4. Strikethrough: ~~...~~
    if (ch === '~' && input[i + 1] === '~') {
      const end = input.indexOf('~~', i + 2);
      if (end > i + 2) {
        const inner = input.slice(i + 2, end);
        if (inner.trim().length > 0 && !inner.startsWith(' ') && !inner.endsWith(' ')) {
          nodes.push({ type: 'strike', children: parseMarkdownInline(inner, depth + 1) });
          i = end + 2;
          continue;
        }
      }
    }

    // 5. Italic: *...* or _..._ (avoid snake_case_words for underscore)
    if (ch === '*' || ch === '_') {
      const prevChar = i > 0 ? input[i - 1] : '';
      const validStart = ch === '*' || !/[a-zA-Z0-9]/.test(prevChar);
      if (validStart && input[i + 1] !== ch && input[i + 1] !== ' ' && input[i + 1] !== '\n') {
        let end = input.indexOf(ch, i + 1);
        while (end !== -1 && (input[end - 1] === ' ' || input[end - 1] === '\n' || (ch === '_' && /[a-zA-Z0-9]/.test(input[end + 1] ?? '')))) {
          end = input.indexOf(ch, end + 1);
        }
        if (end > i + 1) {
          const inner = input.slice(i + 1, end);
          const plain = ch === '*' && isArithmetic(input.slice(0, i), inner, input.slice(end + 1), '*');
          if (!plain && !inner.includes('\n\n') && inner.trim().length > 0) {
            nodes.push({ type: 'italic', children: parseMarkdownInline(inner, depth + 1) });
            i = end + 1;
            continue;
          }
        }
      }
    }

    pushText(ch);
    i += 1;
  }

  return nodes;
}

const LIST_ITEM_RE = /^\s*[-*•]\s+(.+)$/;
const FENCE_OPEN_RE = /^```([a-zA-Z0-9_+#-]*)\s*$/;
const FENCE_CLOSE_RE = /^```\s*$/;

/**
 * Parses block-level Markdown into paragraphs, bullet lists, and fenced code blocks.
 * Single line breaks stay inside a paragraph; blank lines split paragraphs.
 */
export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const normalized = input.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let paraLines: string[] = [];
  let listItems: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    blocks.push({ type: 'paragraph', children: parseMarkdownInline(paraLines.join('\n')) });
    paraLines = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push({ type: 'list', items: listItems.map((item) => parseMarkdownInline(item)) });
    listItems = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceOpen = line.trim().match(FENCE_OPEN_RE);
    if (fenceOpen) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (FENCE_CLOSE_RE.test(lines[j].trim())) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        flushPara();
        flushList();
        blocks.push({
          type: 'code',
          lang: fenceOpen[1].toLowerCase(),
          value: lines.slice(i + 1, closeIdx).join('\n'),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    // Blank line splits paragraphs / lists
    if (line.trim() === '') {
      flushPara();
      flushList();
      i += 1;
      continue;
    }

    // Bullet list item
    const listMatch = line.match(LIST_ITEM_RE);
    if (listMatch) {
      flushPara();
      listItems.push(listMatch[1]);
      i += 1;
      continue;
    }

    flushList();
    paraLines.push(line);
    i += 1;
  }

  flushPara();
  flushList();
  return blocks;
}

/** True when parsed blocks contain structured layout elements (lists or code blocks) that should left-align. */
export function hasStructuredBlocks(blocks: MarkdownBlock[]): boolean {
  return blocks.some((b) => b.type === 'list' || b.type === 'code');
}

/** True when text contains any Markdown formatting (bold, italic, strike, code, link, list, or code block). */
export function hasMarkdownFormatting(input: string): boolean {
  if (!input) return false;
  const blocks = parseMarkdownBlocks(input);
  return blocks.some((b) => {
    if (b.type === 'list' || b.type === 'code') return true;
    return b.children.some((n) => n.type !== 'text');
  });
}

/** Strips Markdown syntax into plain text for forgiving Typed Recall comparison. */
export function stripMarkdownSyntax(input: string): string {
  const blocks = parseMarkdownBlocks(input);
  const inlineToText = (nodes: MarkdownInline[]): string =>
    nodes
      .map((n) => {
        if (n.type === 'text' || n.type === 'code') return n.value;
        if (n.type === 'link') return n.label;
        return inlineToText(n.children);
      })
      .join('');

  return blocks
    .map((b) => {
      if (b.type === 'paragraph') return inlineToText(b.children);
      if (b.type === 'list') return b.items.map(inlineToText).join(' ');
      return b.value;
    })
    .join(' ');
}

function inlineToSpeech(nodes: MarkdownInline[]): string {
  return nodes
    .map((n) => {
      if (n.type === 'text' || n.type === 'code') return n.value;
      if (n.type === 'link') return n.label;
      return inlineToSpeech(n.children);
    })
    .join('');
}

/** Converts Markdown to plain text while keeping one line break between lines, items and paragraphs. */
export function markdownToSpeechText(input: string): string {
  return parseMarkdownBlocks(input)
    .map((b) => {
      if (b.type === 'paragraph') return inlineToSpeech(b.children);
      if (b.type === 'list') return b.items.map(inlineToSpeech).join('\n');
      return b.value;
    })
    .join('\n');
}

/** Converts a part of a line to plain text. The spaces and line breaks at its ends stay, because a hidden word comes next. */
export function inlineToSpeechText(input: string): string {
  return inlineToSpeech(parseMarkdownInline(input));
}

const CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'defer', 'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'fn', 'for', 'from', 'func', 'function', 'go', 'if', 'impl', 'import', 'in', 'interface',
  'let', 'loop', 'match', 'mut', 'new', 'nil', 'none', 'not', 'null', 'or', 'package', 'pass',
  'private', 'protected', 'pub', 'public', 'raise', 'return', 'select', 'self', 'static',
  'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'try', 'type', 'typeof',
  'undefined', 'use', 'var', 'void', 'where', 'while', 'with', 'yield',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'UPDATE', 'DELETE', 'JOIN', 'LEFT', 'RIGHT',
  'INNER', 'GROUP', 'ORDER', 'BY', 'LIMIT', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'CREATE', 'TABLE',
]);

const CODE_TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][a-zA-Z0-9_]*\b|\b[a-zA-Z_][a-zA-Z0-9_]*\b)/g;

/**
 * Lightweight tokenizer for basic syntax highlighting inside fenced code blocks.
 * Works across common languages (JS/TS, Python, Go, Rust, C/C++, Java, SQL, Bash, JSON).
 */
export function highlightCode(code: string): CodeToken[] {
  if (!code) return [];
  const tokens: CodeToken[] = [];
  let last = 0;

  const push = (kind: CodeTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else tokens.push({ kind, text });
  };

  for (const match of code.matchAll(CODE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) push('plain', code.slice(last, idx));
    const val = match[0];

    if (val.startsWith('//') || val.startsWith('/*') || val.startsWith('#') || val.startsWith('--')) {
      push('comment', val);
    } else if (val.startsWith('"') || val.startsWith("'") || val.startsWith('`')) {
      push('string', val);
    } else if (/^\d/.test(val)) {
      push('number', val);
    } else if (CODE_KEYWORDS.has(val) || CODE_KEYWORDS.has(val.toUpperCase())) {
      push('keyword', val);
    } else if (/^[A-Z]/.test(val)) {
      push('type', val);
    } else {
      push('plain', val);
    }
    last = idx + val.length;
  }

  if (last < code.length) push('plain', code.slice(last));
  return tokens;
}
