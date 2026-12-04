/**
 * Anki fields are HTML. reverb cards are plain text, so convert: keep the
 * words and line breaks, list the images, count what cannot be kept.
 */
export interface TextResult {
  text: string;
  /** Image file names, in order. */
  images: string[];
  /** Sound and text-to-speech tags removed. */
  sounds: number;
  /** True if the HTML had formatting that plain text cannot show. */
  formatted: boolean;
}

const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tr', 'ul',
]);
const DROP_CONTENT = new Set(['script', 'style', 'head', 'title', 'template', 'noscript']);
const FORMATTING = new Set([
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'mark', 'font', 'code', 'pre', 'table', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'ruby', 'sup', 'sub', 'small', 'big',
]);

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  middot: '·', bull: '•', deg: '°', times: '×', divide: '÷', plusmn: '±', copy: '©', reg: '®', trade: '™',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', micro: 'µ', larr: '←', rarr: '→',
  uarr: '↑', darr: '↓', harr: '↔', rArr: '⇒', lArr: '⇐', hArr: '⇔', le: '≤', ge: '≥', ne: '≠', asymp: '≈',
  infin: '∞', minus: '−', frac12: '½', frac14: '¼', frac34: '¾', sup2: '²', sup3: '³', shy: '',
  zwj: '', zwnj: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? m;
  });
}

const SOUND = /\[sound:[^\]]*\]|\[anki:play:[^\]]*\]|\[anki:tts[^\]]*\][\s\S]*?\[\/anki:tts\]/g;

export function htmlToText(html: string): TextResult {
  const images: string[] = [];
  let sounds = 0;
  let formatted = false;
  const source = html.replace(SOUND, () => {
    sounds++;
    return '';
  });

  let out = '';
  let dropUntil: string | null = null;
  let listDepth = 0;
  const re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)|</g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const [whole, rawTag, attrs, textPart] = m;
    if (whole.startsWith('<!--')) continue;
    if (textPart !== undefined || whole === '<') {
      if (!dropUntil) out += decodeEntities(textPart ?? '<').replace(/\s+/g, ' ');
      continue;
    }
    const tag = rawTag.toLowerCase();
    const closing = whole[1] === '/';
    if (dropUntil) {
      if (closing && tag === dropUntil) dropUntil = null;
      continue;
    }
    if (!closing && DROP_CONTENT.has(tag)) {
      if (!/\/\s*$/.test(attrs)) dropUntil = tag;
      continue;
    }
    if (FORMATTING.has(tag)) formatted = true;
    if (!closing && (tag === 'span' || tag === 'div' || tag === 'p') && /style\s*=/.test(attrs)) formatted = true;
    if (!closing && tag === 'img') {
      const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const name = src ? decodeEntities(src[1] ?? src[2] ?? src[3] ?? '') : '';
      if (name) images.push(name);
      continue;
    }
    if (tag === 'ul' || tag === 'ol') listDepth = Math.max(0, listDepth + (closing ? -1 : 1));
    if (tag === 'br') {
      out += '\n';
    } else if (BLOCK.has(tag)) {
      if (!out.endsWith('\n')) out += '\n';
      if (!closing && tag === 'li' && listDepth > 0) out += '• ';
    } else if (tag === 'td' || tag === 'th') {
      if (closing) out += ' ';
    }
  }

  const text = out
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, images, sounds, formatted };
}
