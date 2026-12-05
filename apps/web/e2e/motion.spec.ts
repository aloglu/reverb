import { expect, test, type Page } from '@playwright/test';
import { makeStack } from './helpers';
import { instantEntries, instantExits, jumps, startRecording, stopRecording, type Frame } from './motion';

// Motion rules, checked frame by frame (e2e/motion.ts records each animation frame):
// everything that comes in animates; everything that goes animates out;
// swaps overlap (no blank moment); nothing appears late; nothing jumps.

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' }).filter({ visible: true });
async function record(page: Page, selectors: string[], act: () => Promise<unknown>, ms = 900): Promise<Frame[]> {
  await startRecording(page, selectors);
  await act();
  await page.waitForTimeout(ms);
  return stopRecording(page);
}
/** Frames in which the element moved or faded: an animation, not a cut. */
function movingFrames(f: Frame[], sel: string) {
  let n = 0;
  for (let i = 1; i < f.length; i++) {
    const a = f[i - 1].s[sel];
    const b = f[i].s[sel];
    if (a && b && (Math.abs(a.x - b.x) > 0.3 || Math.abs(a.y - b.y) > 0.3 || Math.abs(a.op - b.op) > 0.01 || Math.abs(a.h - b.h) > 0.3)) n++;
  }
  return n;
}
/**
 * How long the element takes from its first frame to its final state. An
 * animation lasts 100ms or more; a cut takes one frame. Unlike a frame count,
 * this holds when a slow browser drops frames.
 */
function settleTime(f: Frame[], sel: string) {
  const s = f.filter((x) => x.s[sel]);
  if (s.length === 0) return 0;
  const end = s[s.length - 1].s[sel]!;
  const same = (a: NonNullable<Frame['s'][string]>) =>
    Math.abs(a.x - end.x) < 0.5 && Math.abs(a.y - end.y) < 0.5 && Math.abs(a.w - end.w) < 0.5 && Math.abs(a.h - end.h) < 0.5 && Math.abs(a.op - end.op) < 0.02;
  const settled = s.find((x) => same(x.s[sel]!))!;
  return settled.t - s[0].t;
}
/** Frames in which neither the old nor the new content shows well. */
const blank = (f: Frame[], sel: string) => f.filter((x) => (x.s[sel]?.op ?? 0) < 0.5).map((x) => `${x.t}ms`);
const wideScreen = async (page: Page, info: { project: { name: string } }) => {
  if (info.project.name === 'desktop') await page.setViewportSize({ width: 1280, height: 900 });
};

test('motion: opening a stack never shows the session-end panel', async ({ page }, info) => {
  await wideScreen(page, info);
  const name = `Motion entry ${info.project.name} ${Date.now() % 1e6}`;
  await makeStack(page, [{ front: 'Entry one', back: '1' }], name);
  await page.goto('/');
  await page.waitForTimeout(900);
  const f = await record(page, ['[data-study-end]', '.card-front'], () => page.getByRole('button', { name: `Study ${name}, 1 due` }).click(), 1400);
  expect(f.filter((x) => x.s['[data-study-end]']).map((x) => x.t)).toEqual([]);
  expect(instantEntries(f, '.card-front')).toEqual([]);
});

test('motion: every sheet and menu animates on its first open and when it closes', async ({ page }, info) => {
  test.setTimeout(90_000);
  await wideScreen(page, info);
  const st = await makeStack(page, [{ front: 'First open card', back: 'x' }]);
  const cases: { url: string; sel: string; open: () => Promise<unknown> }[] = [
    { url: '/', sel: '.add-stack', open: () => nav(page).getByRole('button', { name: 'Add', exact: true }).click() },
    { url: `/study/${st.slug}`, sel: '.sheet-panel', open: () => page.getByRole('button', { name: 'Edit', exact: true }).click() },
    { url: `/study/${st.slug}`, sel: '.sheet-panel', open: () => page.getByRole('button', { name: 'Study options' }).click() },
    { url: `/stacks/${st.slug}/edit`, sel: '.menu-pop', open: () => page.getByRole('button', { name: 'More stack actions' }).click() },
    { url: `/stacks/${st.slug}/edit`, sel: '.sheet-panel', open: () => page.getByRole('button', { name: 'Edit stack' }).click() },
  ];
  for (const c of cases) {
    await page.goto(c.url);
    await page.waitForTimeout(1000);
    let f = await record(page, [c.sel], c.open);
    expect.soft(movingFrames(f, c.sel), `${c.sel} on ${c.url} animates in`).toBeGreaterThanOrEqual(3);
    f = await record(page, [c.sel], () => page.keyboard.press('Escape'), 600);
    expect.soft(instantExits(f, c.sel), `${c.sel} on ${c.url} animates out`).toEqual([]);
  }
});

test('motion: a confirmation swaps with its button without a blank moment', async ({ page }, info) => {
  await wideScreen(page, info);
  await page.goto('/settings');
  const button = page.getByRole('button', { name: 'Sign Out Others' });
  await button.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  let f = await record(page, ['.swap-layer'], () => button.click(), 500);
  expect(blank(f, '.swap-layer')).toEqual([]);
  f = await record(page, ['.swap-layer'], () => page.getByRole('button', { name: 'Keep' }).click(), 500);
  expect(blank(f, '.swap-layer')).toEqual([]);
  await expect(page.getByRole('button', { name: 'Sign Out Others' })).toBeVisible();
});

test('motion: Settings opens complete, with no blank page and no late section', async ({ page }, info) => {
  await wideScreen(page, info);
  await page.goto('/stats');
  await page.waitForTimeout(1000);
  const layer = '.screen-layer:not(.screen-layer-out)';
  const f = await record(page, ['.screen-layer', `${layer} #settings-study`, `${layer} #settings-ai`, `${layer} h1`], () => nav(page).getByRole('button', { name: /Settings/ }).click(), 1000);
  expect(blank(f.slice(1), '.screen-layer')).toEqual([]);
  const first = (sel: string, text?: string) => f.find((x) => x.s[sel] && (!text || x.s[sel]!.text === text))?.t;
  const heading = first(`${layer} h1`, 'Settings');
  expect(heading).toBeDefined();
  expect(first(`${layer} #settings-study`)).toBe(heading);
  expect(first(`${layer} #settings-ai`)).toBe(heading);
});

test('motion: the typed field opens and closes with its height, and Free Practice swaps the card', async ({ page }, info) => {
  await wideScreen(page, info);
  const st = await makeStack(page, [{ front: 'Typed one', back: '1' }, { front: 'Typed two', back: '2' }]);
  await page.goto(`/study/${st.slug}`);
  await page.waitForTimeout(900);
  await page.getByRole('button', { name: 'Study options' }).click();
  await page.waitForTimeout(500);
  const field = '.card-front .reveal-box';
  let f = await record(page, [field], () => page.getByRole('button', { name: 'Typed Recall' }).click());
  expect(new Set(f.map((x) => Math.round(x.s[field]?.h ?? 0))).size).toBeGreaterThanOrEqual(5);
  expect(jumps(f, field, 24)).toEqual([]);
  f = await record(page, [field], () => page.getByRole('button', { name: 'Flip Card' }).click());
  expect(new Set(f.map((x) => Math.round(x.s[field]?.h ?? 0))).size).toBeGreaterThanOrEqual(5);
  f = await record(page, ['.practice-badge', '.card-front'], () => page.getByRole('button', { name: 'Free Practice' }).click(), 1200);
  expect(settleTime(f, '.practice-badge'), 'the badge animates in').toBeGreaterThanOrEqual(100);
  expect(instantExits(f, '.card-front')).toEqual([]);
  expect(blank(f, '.card-front')).toEqual([]);
  f = await record(page, ['.practice-badge'], () => page.getByRole('button', { name: 'Scheduled' }).click(), 600);
  expect(instantExits(f, '.practice-badge')).toEqual([]);
});

test('motion: back on Today after a review, the cards fan out and the number rolls when the pile shows', async ({ page }, info) => {
  await wideScreen(page, info);
  const name = `Motion pile ${info.project.name} ${Date.now() % 1e6}`;
  await makeStack(page, [{ front: 'Pile one', back: '1' }, { front: 'Pile two', back: '2' }], name);
  await page.goto('/');
  await page.waitForTimeout(900);
  // The total on the pile must drop by one after the review. With many stacks the
  // daily new-card limit can keep it level, so the page gets a fixed lower total.
  const before = (await page.request.get('/api/stacks').then((r) => r.json())) as { totalDue: number };
  await page.route('**/api/stacks', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), totalDue: before.totalDue - 1 } });
  });
  await page.getByRole('button', { name: `Study ${name}, 2 due` }).click();
  await page.waitForTimeout(1000);
  await page.keyboard.press('Space');
  await page.waitForTimeout(500);
  await page.keyboard.press('4');
  await page.waitForTimeout(1000);
  const f = await record(page, ['.pile-top', '.pile-num', '.pile-card-1'], async () => {
    const top = nav(page).getByRole('button', { name: /Today/ });
    if (await top.count()) await top.first().click();
    else await page.getByRole('button', { name: 'Back to Today' }).first().click();
  }, 1500);
  const shown = f.filter((x) => x.s['.pile-num'] && x.s['.pile-top']);
  const change = shown.findIndex((x, i) => i > 0 && x.s['.pile-num']!.text !== shown[i - 1].s['.pile-num']!.text);
  expect(change, 'the number changes on screen').toBeGreaterThan(0);
  expect(shown[change].s['.pile-top']!.op, 'the pile is visible when the number rolls').toBeGreaterThan(0.9);
  const xs = f.filter((x) => x.s['.pile-card-1']).map((x) => Math.round(x.s['.pile-card-1']!.x));
  expect(new Set(xs).size, 'the back card moves to its place').toBeGreaterThanOrEqual(3);
});
