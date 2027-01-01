import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clozeMarkdown,
  clozePlainText,
  parseCloze,
  splitClozeMarks,
  hasClozeBlanks,
  extractClozeAnswers,
  stripClozeSyntax,
  spokenCardText,
  diffTypedRecall,
  hasBrokenCloze,
  searchKey,
} from './text.js';

import { parseMarkdownBlocks } from './markdown.js';
test('parseCloze handles multiple {{word}} blanks and preserves brackets', () => {
  const input = 'Use arr[0] to {{access}} the {{first}} element.';
  const segments = parseCloze(input);

  assert.equal(hasClozeBlanks(input), true);
  assert.deepEqual(extractClozeAnswers(input), ['access', 'first']);
  assert.equal(stripClozeSyntax(input), 'Use arr[0] to access the first element.');
  assert.deepEqual(segments, [
    { type: 'text', value: 'Use arr[0] to ' },
    { type: 'blank', value: 'access', index: 0 },
    { type: 'text', value: ' the ' },
    { type: 'blank', value: 'first', index: 1 },
    { type: 'text', value: ' element.' },
  ]);
});

test('diffTypedRecall normalizes case and punctuation', () => {
  const res = diffTypedRecall('  Gloss over! ', 'gloss over');
  assert.equal(res.exactMatch, true);
  assert.deepEqual(res.parts, [{ kind: 'match', text: 'gloss over' }]);
});

test('diffTypedRecall produces character diff for typos', () => {
  const res = diffTypedRecall('recieve', 'receive');
  assert.equal(res.exactMatch, false);
  assert.ok(res.parts.some((p) => p.kind === 'extra'));
  assert.ok(res.parts.some((p) => p.kind === 'missing'));
});

test('leech warning shows at 8 lapses and again every 4 lapses after', async () => {
  const { isLeechWarning } = await import('./constants.js');
  const warned = Array.from({ length: 21 }, (_, n) => n).filter((n) => isLeechWarning(n));
  assert.deepEqual(warned, [8, 12, 16, 20]);
});

test('Markdown parses inline styles, safe links, lists, and fenced code blocks', async () => {
  const { parseMarkdownBlocks, highlightCode } = await import('./markdown.js');
  const md = [
    '**Bold** and *italic* and ~~old~~ with `code` and [docs](https://example.com) and [bad](javascript:alert(1)).',
    '',
    '- First item',
    '- Second item',
    '',
    '```ts',
    'const x = 42; // answer',
    '```',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].type, 'paragraph');
  if (blocks[0].type === 'paragraph') {
    assert.ok(blocks[0].children.some((n) => n.type === 'bold'));
    assert.ok(blocks[0].children.some((n) => n.type === 'italic'));
    assert.ok(blocks[0].children.some((n) => n.type === 'strike'));
    assert.ok(blocks[0].children.some((n) => n.type === 'code' && n.value === 'code'));
    assert.ok(blocks[0].children.some((n) => n.type === 'link' && n.href === 'https://example.com'));
    assert.ok(!blocks[0].children.some((n) => n.type === 'link' && n.href.startsWith('javascript:')));
  }
  assert.equal(blocks[1].type, 'list');
  if (blocks[1].type === 'list') assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[2].type, 'code');
  if (blocks[2].type === 'code') {
    const tokens = highlightCode(blocks[2].value);
    assert.ok(tokens.some((t) => t.kind === 'keyword' && t.text === 'const'));
    assert.ok(tokens.some((t) => t.kind === 'number' && t.text === '42'));
    assert.ok(tokens.some((t) => t.kind === 'comment'));
  }
});

test('diffTypedRecall ignores Markdown formatting symbols', () => {
  const res = diffTypedRecall('angry and bitter', '**Angry** and *bitter*');
  assert.equal(res.exactMatch, true);
});

test('hasMarkdownFormatting detects formatting and ignores plain text', async () => {
  const { hasMarkdownFormatting } = await import('./markdown.js');
  assert.equal(hasMarkdownFormatting('Plain text\nwith a line break'), false);
  assert.equal(hasMarkdownFormatting('Cloze {{word}} only'), false);
  assert.equal(hasMarkdownFormatting('With **bold** text'), true);
  assert.equal(hasMarkdownFormatting('With *italic* text'), true);
  assert.equal(hasMarkdownFormatting('With `code`'), true);
  assert.equal(hasMarkdownFormatting('- Bullet item'), true);

  const { parseMarkdownInline } = await import('./markdown.js');
  const bi = parseMarkdownInline('***both***');
  assert.equal(bi.length, 1);
  assert.equal(bi[0].type, 'bold');
  if (bi[0].type === 'bold') {
    assert.equal(bi[0].children[0]?.type, 'italic');
  }
});

test('arithmetic is not italic or bold, and a marked part of a word still is', async () => {
  const { hasMarkdownFormatting, stripMarkdownSyntax } = await import('./markdown.js');
  for (const plain of [
    '2*3*4',
    'a*b*c',
    'a*b + c*d',
    '2*x + 3*y',
    'x*2 and y*3',
    '(a+b)*c*d',
    'x**2 + y**2',
    '2**3**2',
    'some__thing__else',
  ]) {
    assert.equal(hasMarkdownFormatting(plain), false, plain);
    assert.equal(stripMarkdownSyntax(plain), plain);
  }
  for (const marked of ['per*ché*', 'caf*é*', '*un*happy', '*x*', '(*note*)', 'H**2**O', '**2** apples', '*one* and *two*', '_x_']) {
    assert.equal(hasMarkdownFormatting(marked), true, marked);
  }
});

test('typed recall accepts Turkish capitals, and keeps ı and i apart', () => {
  assert.equal(diffTypedRecall('istanbul', 'İstanbul').exactMatch, true);
  assert.equal(diffTypedRecall('İSTANBUL', 'istanbul').exactMatch, true);
  assert.equal(diffTypedRecall('ışık', 'IŞIK').exactMatch, true);
  assert.equal(diffTypedRecall('Dış işleri', 'DIŞ İŞLERİ').exactMatch, true);
  assert.equal(diffTypedRecall('IRON', 'iron').exactMatch, true);
  assert.equal(diffTypedRecall('kir', 'kır').exactMatch, false);
  assert.deepEqual(diffTypedRecall('izmit', 'İzmir').parts[0], { kind: 'match', text: 'izmi' });
});

test('spokenCardText reads visible side, strips Markdown, and hides cloze blanks on front', () => {
  assert.equal(
    spokenCardText({ cardType: 'basic', front: '**Hello** *world*', back: 'See [docs](https://example.com)' }, 'front'),
    'Hello world',
  );
  assert.equal(
    spokenCardText({ cardType: 'basic', front: 'Front only', back: 'See [docs](https://example.com)' }, 'back'),
    'See docs',
  );
  assert.equal(
    spokenCardText({ cardType: 'basic', front: '', back: '' }, 'front'),
    '',
  );
  assert.equal(
    spokenCardText({ cardType: 'cloze', front: "I've been {{looking forward to}} this all week.", back: 'note' }, 'front'),
    "I've been, this all week.",
  );
  assert.equal(
    spokenCardText({ cardType: 'cloze', front: "I've been {{looking forward to}} this all week.", back: 'note' }, 'back'),
    "I've been looking forward to this all week.",
  );
  assert.equal(
    spokenCardText({ cardType: 'cloze', front: '{{secret}}', back: '' }, 'front'),
    '',
  );
  assert.equal(
    spokenCardText({ cardType: 'cloze', front: '{{secret}}', back: '' }, 'back'),
    'secret',
  );
  // Preserves one line break between lines, list items, and paragraphs without altering typed recall.
  assert.equal(
    spokenCardText({ cardType: 'basic', front: 'hello\nhow are you', back: '' }, 'front'),
    'hello\nhow are you',
  );
  assert.equal(
    spokenCardText({ cardType: 'basic', front: 'First paragraph\n\nSecond paragraph', back: '' }, 'front'),
    'First paragraph\nSecond paragraph',
  );
  assert.equal(
    spokenCardText({ cardType: 'basic', front: '- Apples\n- Bananas\n- Pears', back: '' }, 'front'),
    'Apples\nBananas\nPears',
  );
  assert.equal(
    spokenCardText({ cardType: 'cloze', front: 'Line one\nI love {{tea}} daily.', back: '' }, 'front'),
    'Line one\nI love, daily.',
  );
  // Words beside a hidden word keep their spaces and line breaks.
  const clozeBack = (front: string) => spokenCardText({ cardType: 'cloze', front, back: '' }, 'back');
  assert.equal(clozeBack('I live in {{New}} {{York}}'), 'I live in New York');
  assert.equal(clozeBack('Line one\n{{tea}} is good'), 'Line one\ntea is good');
  assert.equal(clozeBack('**{{Bold}}** and `{{code}}`'), 'Bold and code');
  assert.equal(clozeBack('- a {{b}}\n- c {{d}}'), 'a b\nc d');
  assert.equal(
    spokenCardText({ cardType: 'cloze', front: 'He {{is}}\nhappy', back: '' }, 'front'),
    'He\nhappy',
  );
  assert.equal(diffTypedRecall('apples bananas', '- Apples\n- Bananas').exactMatch, true);
});

test('a search takes I, İ, ı and i as one letter and keeps other letters apart', () => {
  for (const [text, query] of [['Gezeravcı', 'GEZERAVCI'], ['Işık', 'ışık'], ['IŞIK', 'işik'], ['İLK', 'ilk'], ['I\u0307zmir', 'izmir'], ['ÇAY', 'çay']])
    assert.ok(searchKey(text).includes(searchKey(query)), text + ' and ' + query);
  assert.notEqual(searchKey('ol'), searchKey('öl'));
});

test('a blank that is empty or not closed is broken', () => {
  for (const front of ['{{oops', 'oops}}', '{{ }}', '{{}}', '{{one}} and {{two']) assert.equal(hasBrokenCloze(front), true, front);
  for (const front of ['Plain', '{{one}} and {{two}}', 'f() { return {}; }', '', '{{{a}}{', '}{{a}}}'])
    assert.equal(hasBrokenCloze(front), false, front);
});

test('a word can be hidden in a code block, a list, bold text or a link label, and never shows in an address', () => {
  const front = '**{{one}}**\n\n- a {{two}}\n\n```js\nconst {{three}} = 1;\n```';
  const { markdown, words, marks } = clozeMarkdown(front);
  assert.deepEqual(words, ['one', 'two', 'three']);
  const blocks = parseMarkdownBlocks(markdown);
  assert.deepEqual(blocks.map((b) => b.type), ['paragraph', 'list', 'code']);
  assert.deepEqual(blocks[0], { type: 'paragraph', children: [{ type: 'bold', children: [{ type: 'text', value: '\uE000' }] }] });
  const code = blocks[2];
  assert.ok(code.type === 'code');
  assert.deepEqual(splitClozeMarks(code.value, marks), ['const ', 2, ' = 1;']);
  assert.equal(clozePlainText(front, () => '____'), '____\na ____\nconst ____ = 1;');
  assert.equal(clozePlainText(front, (w) => w), 'one\na two\nconst three = 1;');

  // Not a link: its address would give the answer away.
  assert.deepEqual(parseMarkdownBlocks(clozeMarkdown('[x](https://a.example/{{secret}})').markdown).map((b) => b.type === 'paragraph' && b.children.map((c) => c.type)), [['text']]);
});

test('cloze marks preserve private characters', () => {
  const front = 'a\uE000b\uEFFF {{c\uE001}} {{d}}';
  const { markdown, marks } = clozeMarkdown(front);
  assert.deepEqual(splitClozeMarks(markdown, marks), ['a\uE000b\uEFFF ', 0, ' ', 1]);
  assert.equal(clozePlainText(front, () => '_'), 'a\uE000b\uEFFF _ _');
  const card = { front, cardType: 'cloze' as const, back: '' };
  assert.equal(spokenCardText(card, 'front'), 'a\uE000b\uEFFF');
  assert.equal(spokenCardText(card, 'back'), 'a\uE000b\uEFFF c\uE001 d');
});
