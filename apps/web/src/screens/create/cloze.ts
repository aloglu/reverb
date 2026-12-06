/**
 * Hidden words on a card face. The stored text marks a hidden word as
 * {{word}}. In the editor a hidden word is a pill (a span with class "blank")
 * that the user cannot type into; the text around it stays plain.
 */

export interface Segment {
  text: string;
  blank: boolean;
}

/** Splits stored text into plain parts and hidden words. */
export function clozeSegments(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /\{\{(.+?)\}\}/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), blank: false });
    out.push({ text: m[1], blank: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at), blank: false });
  return out;
}

/** The stored text for a list of parts. */
export function segmentsToText(segments: Segment[]): string {
  return segments.map((s) => (s.blank ? `{{${s.text}}}` : s.text)).join('');
}

/** Writes stored text into an editable field: hidden words become pills when `pills` is true. */
export function fillField(el: HTMLElement, text: string, pills: boolean) {
  el.replaceChildren();
  if (!pills) {
    el.textContent = text;
    return;
  }
  for (const seg of clozeSegments(text)) {
    if (!seg.blank) {
      el.append(document.createTextNode(seg.text));
      continue;
    }
    el.append(makePill(seg.text));
  }
}

export function makePill(word: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'blank';
  span.contentEditable = 'false';
  span.textContent = word;
  return span;
}

/** Reads an editable field back to stored text. A new line from Enter (a div or a br) becomes "\n". */
export function readField(el: HTMLElement): string {
  let out = '';
  const walk = (node: Node) => {
    for (const n of Array.from(node.childNodes)) {
      if (n.nodeType === Node.TEXT_NODE) {
        out += n.textContent ?? '';
      } else if (n instanceof HTMLElement) {
        if (n.classList.contains('blank')) out += `{{${n.textContent ?? ''}}}`;
        else if (n.tagName === 'BR') out += '\n';
        else if (n.tagName === 'DIV' || n.tagName === 'P') {
          if (out && !out.endsWith('\n')) out += '\n';
          walk(n);
        } else walk(n);
      }
    }
  };
  walk(el);
  return out.replace(/ /g, ' ').replace(/\n+$/, '').trim();
}
