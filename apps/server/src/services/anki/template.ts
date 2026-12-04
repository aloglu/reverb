import { htmlToText } from './html.js';

/**
 * Render Anki card templates ({{Field}}, {{#Field}}…{{/Field}}, filters) the
 * way Anki does, for the parts that plain-text cards can use.
 */

/** Marks around an active cloze deletion; they become {{…}} after HTML → text. */
export const CLOZE_OPEN = '';
export const CLOZE_CLOSE = '';

export interface RenderContext {
  fields: Record<string, string>;
  side: 'question' | 'answer';
  /** 1-based cloze number of this card (cloze note types only). */
  clozeOrd?: number;
  frontSide?: string;
  tags?: string[];
  notetypeName?: string;
  deckName?: string;
  cardName?: string;
  /** How a cloze field shows: marked deletions on the question, nothing on the answer. */
  clozeMode?: 'mark' | 'drop';
  /** Filled while rendering: hints from {{hint:…}} and cloze hints. */
  hints?: string[];
  /** Filled while rendering: {{tts …}} tags dropped. */
  tts?: { count: number };
}

type Node = { type: 'text'; value: string } | { type: 'tag'; value: string } | { type: 'section'; name: string; inverted: boolean; children: Node[] };

function parse(template: string): Node[] {
  const root: Node[] = [];
  const stack: { name: string; children: Node[] }[] = [{ name: '', children: root }];
  const re = /\{\{([\s\S]*?)\}\}/g;
  let last = 0;
  for (let m = re.exec(template); m; m = re.exec(template)) {
    if (m.index > last) stack[stack.length - 1].children.push({ type: 'text', value: template.slice(last, m.index) });
    last = m.index + m[0].length;
    const inner = m[1].trim();
    if (inner.startsWith('#') || inner.startsWith('^')) {
      const node: Node = { type: 'section', name: inner.slice(1).trim(), inverted: inner[0] === '^', children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push({ name: node.name, children: node.children });
    } else if (inner.startsWith('/')) {
      // Close the matching section; Anki reports a mismatch as an error, we close what is open.
      if (stack.length > 1) stack.pop();
    } else if (inner.startsWith('!')) {
      // comment
    } else {
      stack[stack.length - 1].children.push({ type: 'tag', value: inner });
    }
  }
  if (last < template.length) stack[stack.length - 1].children.push({ type: 'text', value: template.slice(last) });
  return root;
}

/** Anki treats a field as empty when only whitespace and empty tags are left. */
export function fieldIsEmpty(html: string): boolean {
  return html.replace(/<\/?(br|div|p|span)\b[^>]*>|&nbsp;|\s/gi, '') === '';
}

function special(name: string, ctx: RenderContext): string | undefined {
  switch (name) {
    case 'FrontSide':
      return ctx.frontSide ?? '';
    case 'Tags':
      return (ctx.tags ?? []).join(' ');
    case 'Type':
      return ctx.notetypeName ?? '';
    case 'Deck':
      return ctx.deckName ?? '';
    case 'Subdeck':
      return (ctx.deckName ?? '').split('::').pop() ?? '';
    case 'Card':
      return ctx.cardName ?? '';
    case 'CardFlag':
    case 'CardID':
      return '';
    default:
      return undefined;
  }
}

function fieldValue(name: string, ctx: RenderContext): string | undefined {
  if (Object.prototype.hasOwnProperty.call(ctx.fields, name)) return ctx.fields[name];
  return special(name, ctx);
}

/** Furigana "漢字[かんじ]": kanji: keeps the base, kana: the reading, furigana: both. */
function furigana(text: string, mode: 'kanji' | 'kana' | 'furigana'): string {
  return text.replace(/ ?([^ >[]+?)\[(.+?)\]/g, (_m, base: string, reading: string) =>
    mode === 'kanji' ? base : mode === 'kana' ? reading : `${base}(${reading})`,
  );
}

/**
 * The cloze deletions of one card: {{c1::text::hint}}, also nested. The active
 * number shows as a marked blank (or its text on the answer side); others as text.
 */
export function renderCloze(html: string, ord: number, mode: 'mark' | 'reveal', hints?: string[]): string {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const open = /\{\{c(\d+)::/y;
    open.lastIndex = i;
    const m = open.exec(html);
    if (!m) {
      out += html[i++];
      continue;
    }
    // Find the matching "}}", counting nested deletions.
    let depth = 1;
    let j = open.lastIndex;
    while (j < html.length && depth > 0) {
      if (html.startsWith('{{c', j) && /^\{\{c\d+::/.test(html.slice(j, j + 12))) {
        depth++;
        j = html.indexOf('::', j) + 2;
      } else if (html.startsWith('}}', j)) {
        depth--;
        if (depth > 0) j += 2;
      } else j++;
    }
    if (depth > 0) {
      out += html.slice(i);
      break;
    }
    const body = html.slice(open.lastIndex, j);
    i = j + 2;
    // Split "text::hint" at the last top-level "::".
    let content = body;
    let hint = '';
    let level = 0;
    for (let k = 0; k < body.length - 1; k++) {
      if (body.startsWith('{{', k)) level++;
      else if (body.startsWith('}}', k)) level--;
      else if (level === 0 && body.startsWith('::', k)) {
        content = body.slice(0, k);
        hint = body.slice(k + 2);
      }
    }
    const inner = renderCloze(content, ord, mode, hints);
    if (Number(m[1]) === ord) {
      if (hint && hints) hints.push(htmlToText(hint).text);
      out += mode === 'mark' ? `${CLOZE_OPEN}${inner}${CLOZE_CLOSE}` : inner;
    } else {
      out += inner;
    }
  }
  return out;
}

/** The cloze numbers used in a field, for example [1, 2]. */
export function clozeNumbers(html: string): number[] {
  return [...new Set([...html.matchAll(/\{\{c(\d+)::/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

function applyFilters(filters: string[], fieldName: string, value: string, ctx: RenderContext): string {
  let text = value;
  // Anki applies filters from the right (nearest the field) to the left.
  for (const raw of [...filters].reverse()) {
    const filter = raw.trim();
    if (filter === 'text') text = htmlToText(text).text;
    else if (filter === 'hint') {
      if (ctx.hints && !fieldIsEmpty(text)) ctx.hints.push(htmlToText(text).text);
      text = '';
    } else if (filter === 'type' || filter.startsWith('type')) {
      // The type-in box: nothing on the question; the right answer on the answer side.
      text = ctx.side === 'answer' ? text : '';
    } else if (filter === 'cloze' || filter === 'cloze-only') {
      if (ctx.clozeMode === 'drop' || (filter === 'cloze-only' && ctx.side === 'answer')) text = '';
      else text = renderCloze(text, ctx.clozeOrd ?? 1, ctx.side === 'question' ? 'mark' : 'reveal', ctx.side === 'question' ? ctx.hints : undefined);
    } else if (filter.startsWith('tts')) {
      if (ctx.tts) ctx.tts.count++;
      text = '';
    } else if (filter === 'kanji' || filter === 'kana' || filter === 'furigana') text = furigana(text, filter);
    // Unknown filters (add-ons) leave the text as it is.
  }
  void fieldName;
  return text;
}

function renderNodes(nodes: Node[], ctx: RenderContext): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') out += node.value;
    else if (node.type === 'tag') {
      const parts = node.value.split(':');
      const name = parts.pop()!.trim();
      const value = fieldValue(name, ctx);
      if (value === undefined) continue; // Anki shows an error for an unknown field.
      out += parts.length ? applyFilters(parts, name, value, ctx) : value;
    } else {
      let nonEmpty: boolean;
      const cloze = /^c(\d+)$/.exec(node.name);
      if (cloze && !(node.name in ctx.fields)) nonEmpty = Number(cloze[1]) === ctx.clozeOrd;
      else nonEmpty = !fieldIsEmpty(fieldValue(node.name, ctx) ?? '');
      if (nonEmpty !== node.inverted) out += renderNodes(node.children, ctx);
    }
  }
  return out;
}

export function renderTemplate(template: string, ctx: RenderContext): string {
  return renderNodes(parse(template), ctx);
}
