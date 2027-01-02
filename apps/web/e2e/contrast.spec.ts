import { expect, test, type Page } from '@playwright/test';
import { THEME_IDS } from '@reverb/shared';
import { cardFront, closeOptions, makeStack, openList, openOptions } from './helpers';

/*
 * WCAG AA text contrast, measured in the browser: for every visible text, the
 * text colour against the real background under it (all see-through layers
 * mixed in). Small text needs 4.5:1, large text (24px, or 18.66px bold) 3:1.
 * Every screen below is checked in every theme, light and dark.
 */

const MODES = ['light', 'dark'] as const;

interface Failure {
  text: string;
  ratio: number;
  need: number;
  fg: string;
  bg: string;
  where: string;
}

/** Runs in the page: returns the texts that fail. */
function auditInPage(): Failure[] {
  type RGBA = [number, number, number, number];
  const parse = (c: string): RGBA => {
    // What the browser makes of color-mix().
    const mixed = c.match(/color\(srgb ([^)]+)\)/);
    if (mixed) {
      const p = mixed[1].split(/[ /]+/).map(Number);
      return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1];
    }
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return [0, 0, 0, 0];
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3] + under[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    const mix = (i: number) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / a;
    return [mix(0), mix(1), mix(2), a];
  };
  const lum = (c: RGBA) => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a: RGBA, b: RGBA) => {
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const stops = (image: string) => (image.match(/rgba?\([^)]+\)/g) ?? []).map(parse);
  // A glow theme's light is drawn by body::before. Where it has more than one layer, the see-through
  // ones lie over the last: count every colour that one of them can make with it.
  const light = (): RGBA[] => {
    const all = stops(getComputedStyle(document.body, '::before').backgroundImage);
    const solid = all.filter((c) => c[3] >= 1);
    const plain = solid.at(-1)!;
    return [...solid, ...all.filter((c) => c[3] > 0 && c[3] < 1).map((c) => over(c, plain))];
  };
  // The colours under a text: one, or several where a gradient runs between them.
  const backgrounds = (el: Element): RGBA[] => {
    const layers: RGBA[] = [];
    let base: RGBA[] = [[255, 255, 255, 1]];
    for (let e: Element | null = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (e === document.body) {
        base = document.documentElement.dataset.surface!.startsWith('glow-') ? light() : stops(cs.backgroundImage);
        if (!base.length) base = [parse(cs.backgroundColor)];
        break;
      }
      // A gradient of solid colours, such as a card in a glow theme.
      const own = stops(cs.backgroundImage);
      if (own.length && own.every((c) => c[3] >= 1) && !/url|color\(/.test(cs.backgroundImage)) {
        base = own;
        break;
      }
      // Text on a picture or a gradient: this check cannot measure it.
      if (cs.backgroundImage !== 'none' && !cs.backgroundImage.startsWith('linear-gradient(rgba(0, 0, 0, 0)')) return [];
      const c = parse(cs.backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    return base.map((under) => layers.reduceRight((bg, layer) => over(layer, bg), under));
  };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    for (let e: Element | null = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      // A card face turned away, or text behind a closed layer.
      if (cs.backfaceVisibility === 'hidden' && e.closest('.card-flipper') && (e.closest('.card-flipper')!.classList.contains('flipped') ? e.classList.contains('card-front') : e.classList.contains('card-back'))) return false;
      // Except on the Today pile: it reads its state aloud in one label, and its key is hidden only from that.
      if (e.getAttribute('aria-hidden') === 'true' && !e.closest('.pile')) return false;
    }
    return true;
  };
  // Inactive controls are not held to the contrast rule (WCAG 1.4.3).
  const inactive = (el: Element) => !!el.closest('[disabled], [aria-disabled="true"]');

  const out: Failure[] = [];
  const texts = new Map<Element, string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.textContent?.trim();
    if (text && n.parentElement && !texts.has(n.parentElement)) texts.set(n.parentElement, text);
  }
  // What is typed in a field is not a text node.
  document.querySelectorAll<HTMLInputElement>('input, textarea').forEach((field) => {
    if (field.value && !['checkbox', 'radio'].includes(field.type)) texts.set(field, field.value);
  });
  for (const [el, text] of texts) {
    if (el.closest('script, style, option, svg') || !visible(el) || inactive(el)) continue;
    const cs = getComputedStyle(el);
    const under = backgrounds(el);
    if (!under.length) continue;
    let fg = parse(cs.color);
    let opacity = 1;
    for (let e: Element | null = el; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
    fg = [fg[0], fg[1], fg[2], fg[3] * opacity];
    const on = (c: RGBA) => ratio(over(fg, c), c);
    const bg = under.reduce((a, b) => (on(b) < on(a) ? b : a));
    const size = parseFloat(cs.fontSize);
    const bold = Number(cs.fontWeight) >= 700;
    const need = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
    const r = on(bg);
    if (r < need - 0.01) {
      out.push({
        text: text.slice(0, 40),
        ratio: Math.round(r * 100) / 100,
        need,
        fg: cs.color,
        bg: `rgb(${bg.slice(0, 3).map(Math.round).join(', ')})`,
        where: `${el.tagName.toLowerCase()}.${String(el.className).split(' ').slice(0, 3).join('.')}`,
      });
    }
  }
  return out;
}

async function typeRecall(page: Page) {
  await expect(cardFront(page)).toBeVisible();
  await openOptions(page);
  await page.getByRole('button', { name: 'Typed Recall' }).click();
  await closeOptions(page);
  await page.getByPlaceholder('Type your recall & press Enter…').fill('Back sidf ex');
}

async function auditAllThemes(page: Page, screen: string) {
  const failures: string[] = [];
  for (const theme of THEME_IDS) {
    for (const mode of MODES) {
      // The app applies the saved theme again when its data loads: if that happened
      // during a measurement, measure again.
      let measured = false;
      for (let attempt = 0; attempt < 3 && !measured; attempt++) {
        await page.evaluate(
          ([t, m]) => {
            const root = document.documentElement;
            root.dataset.surface = t;
            root.dataset.theme = m;
            // No colour transitions: measure the final colours.
            root.dataset.motion = 'reduced';
          },
          [theme, mode],
        );
        await page.waitForTimeout(30);
        // Colour transitions from the theme change can still run (a headless browser draws
        // few frames): end them, so the check reads the final colours, as a user sees them.
        await page.evaluate(() => {
          for (const anim of document.getAnimations()) {
            try {
              anim.finish();
            } catch {
              // An endless animation cannot finish; it does not change colours here.
            }
          }
        });
        const found = await page.evaluate(auditInPage);
        const still = await page.evaluate(
          ([t, m]) => document.documentElement.dataset.surface === t && document.documentElement.dataset.theme === m && document.documentElement.dataset.motion === 'reduced',
          [theme, mode],
        );
        if (!still) continue;
        measured = true;
        for (const f of found) {
          failures.push(`${screen} ${theme}/${mode}: "${f.text}" ${f.ratio} < ${f.need} (${f.fg} on ${f.bg}, ${f.where})`);
        }
      }
      if (!measured) failures.push(`${screen} ${theme}/${mode}: not measured, the app kept changing the theme`);
    }
  }
  return failures;
}

test('text contrast meets WCAG AA on every screen, in every theme', async ({ page }) => {
  test.setTimeout(420_000);
  const stack = await makeStack(page, [
    { front: 'Contrast {{check}} card', back: 'Back side', hint: 'A hint' },
    { front: 'Second card', back: 'Answer' },
  ]);
  // Tags in every colour a user can choose, and a stack with nothing due (green "done" tag).
  for (const tabColor of ['easy', 'good', 'hard', 'plum', 'teal', 'rose', 'slate']) {
    const tagged = await makeStack(page, [{ front: `Tag ${tabColor}`, back: 'x' }]);
    expect((await page.request.patch(`/api/stacks/${tagged.id}`, { data: { tabColor } })).ok()).toBe(true);
  }
  const clear = await makeStack(page, [{ front: 'Clear card', back: 'x' }]);
  const cards = (await (await page.request.get(`/api/cards?stackId=${clear.id}`)).json()) as { cards: { id: string }[] };
  expect((await page.request.post('/api/study/review', { data: { cardId: cards.cards[0].id, rating: 4 } })).ok()).toBe(true);

  const code = await makeStack(page, [{ front: 'Run `npm test` now', back: '```js\nconst a = 1; // note\nlet s = "text"; new Map();\n```' }]);

  const failures: string[] = [];
  const screens: [string, string, ((p: Page) => Promise<void>)?][] = [
    ['home', '/'],
    ['all done', '/', async (p) => {
      // Other tests have cards due, so only this page is told that there are none.
      await p.route('**/api/stacks', async (route) => {
        const res = await route.fetch();
        const data = await res.json();
        for (const st of data.stacks) st.dueCount = 0;
        await route.fulfill({ response: res, json: { ...data, totalDue: 0 } });
      });
      await p.reload();
      await expect(p.locator('.pile[data-state="clear"]')).toBeVisible();
      await p.unroute('**/api/stacks');
    }],
    ['drafts', '/drafts'],
    ['trash', '/settings', async () => {
      await page.locator('button[aria-haspopup="dialog"]').filter({hasText:'Trash'}).click();
      await expect(page.getByRole('dialog', { name: 'Trash' })).toBeVisible();
    }],
    ['history', '/settings', async () => {
      await page.getByRole('button', { name: 'Open History' }).click();
      const dialog = page.getByRole('dialog', { name: 'History' });
      await dialog.locator('button.history-main').first().click();
      await expect(dialog.locator('.history-parts').first()).toBeVisible();
    }],
    ['stack page', `/stacks/${stack.slug}/edit`, async (p) => {
      await p.getByText('Second card').click();
    }],
    ['stats', '/stats'],
    ['settings', '/settings'],
    ['themes', '/settings', async (p) => {
      await p.locator('#settings-preferences').getByRole('button', { name: 'Open', exact: true }).click();
      await expect(p.getByRole('dialog', { name: 'Theme' })).toBeVisible();
    }],
    ['passkeys', '/settings', async (p) => void (await openList(p, 'Passkeys'))],
    ['members', '/settings', async (p) => void (await openList(p, 'Members'))],
    ['permissions', '/settings', async () => {
      const server = page.getByRole('switch', { name: 'MCP Server' });
      if (!(await server.isChecked())) await server.click();
      await page.locator('#settings-connections').getByRole('button', { name: 'Edit', exact: true }).click();
    }],
    ['help', '/help'],
    ['create', '/create'],
    ['study front', `/study/${stack.slug}`, async (p) => {
      await expect(cardFront(p)).toBeVisible();
    }],
    ['study back', `/study/${stack.slug}`, async (p) => {
      await expect(cardFront(p)).toBeVisible();
      await p.keyboard.press('Space');
      await expect(p.locator('.card-flipper.flipped')).toBeVisible();
    }],
    ['code front', `/study/${code.slug}`, async (p) => {
      await expect(cardFront(p)).toBeVisible();
    }],
    ['code back', `/study/${code.slug}`, async (p) => {
      await expect(cardFront(p)).toBeVisible();
      await p.keyboard.press('Space');
      await expect(p.locator('.card-flipper.flipped')).toBeVisible();
    }],
    ['typed front', `/study/${stack.slug}`, async (p) => {
      await typeRecall(p);
    }],
    ['typed back', `/study/${stack.slug}`, async (p) => {
      await typeRecall(p);
      await p.keyboard.press('Enter');
      await expect(p.locator('.card-flipper.flipped')).toBeVisible();
    }],
  ];
  const { enabled } = await (await page.request.get('/api/connections')).json();
  for (const [name, path, prepare] of screens) {
    await page.goto(path);
    await page.locator('main').waitFor();
    await page.waitForLoadState('networkidle');
    if (prepare) await prepare(page);
    await page.waitForTimeout(700); // entrance animations end
    failures.push(...(await auditAllThemes(page, name)));
    if (name === 'permissions' && !enabled) {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('switch', { name: 'MCP Server' }).click();
      await page.getByRole('dialog', { name: 'Turn Off MCP Server' }).getByRole('button', { name: 'Turn Off' }).click();
      await expect(page.getByRole('switch', { name: 'MCP Server' })).not.toBeChecked();
    }
  }
  expect(failures).toEqual([]);
});
