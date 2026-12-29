import { expect, test, type Page } from '@playwright/test';
import { makeStack, studyMenu, openList } from './helpers';
import { cuts, instantEntries, instantExits, jumps, recordFromLoad, startRecording, stopRecording, type Frame, stalls } from './motion';

// Motion rules, checked frame by frame (e2e/motion.ts records each animation frame):
// everything that comes in animates; everything that goes animates out;
// in a swap the old content leaves first, then the new content comes in: the
// two never show at the same time; nothing appears late; nothing jumps.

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
const wideScreen = async (page: Page, info: { project: { name: string } }) => {
  if (info.project.name === 'desktop') await page.setViewportSize({ width: 1280, height: 900 });
};

test('motion: opening a stack never shows the session-end panel', { tag: '@once' }, async ({ page }) => {
  const name = `Motion entry ${Date.now() % 1e6}`;
  await makeStack(page, [{ front: 'Entry one', back: '1' }], name);
  await page.goto('/');
  await page.waitForTimeout(900);
  const f = await record(page, ['[data-study-end]', '.card-front'], () => page.getByRole('button', { name: `Study ${name}, 1 due` }).click(), 1400);
  expect(f.filter((x) => x.s['[data-study-end]']).map((x) => x.t)).toEqual([]);
  expect(instantEntries(f, '.card-front')).toEqual([]);
});

/** Answers of the study queue come this much later, so what shows while it loads can be seen. */
const slowQueue = (page: Page) =>
  page.route('**/api/study/queue**', async (route) => {
    await new Promise((r) => setTimeout(r, 250));
    await route.continue().catch(() => {});
  });
const PANEL = '[data-study-end]';
const HEAD = ['.study-back', '.study-title', '.study-progress', '.study-keys'];

test('motion: a stack opens from nothing, and the card and Show Answer come in together', { tag: '@once' }, async ({ page }) => {
  const name = `Motion open ${Date.now() % 1e6}`;
  await makeStack(page, [{ front: 'Open one', back: '1' }], name);
  await page.goto('/');
  await page.waitForTimeout(900);
  await slowQueue(page);
  const f = await record(page, ['.card-front', '.study-dock', ...HEAD], () => page.getByRole('button', { name: `Study ${name}, 1 due` }).click(), 1500);
  expect(f.at(-1)!.s['.card-front']!.op).toBe(1);
  for (const sel of ['.card-front', '.study-dock', ...HEAD]) {
    expect(f.find((x) => x.s[sel])!.s[sel]!.op, `${sel} starts invisible`).toBeLessThan(0.5);
    expect(settleTime(f, sel), `${sel} takes its time`).toBeGreaterThanOrEqual(100);
  }
  expect(f.filter((x) => x.s['.card-front'] && Math.abs(x.s['.card-front']!.op - x.s['.study-dock']!.op) > 0.05).map((x) => x.t)).toEqual([]);
});

test('motion: Free Practice with nothing due waits for its cards, then changes in one movement', { tag: '@once' }, async ({ page }) => {
  const st = await makeStack(page, [{ front: 'Panel card', back: '1' }]);
  await page.goto(`/study/${st.slug}`);
  await expect(page.locator('.card-front')).toBeVisible();
  await page.keyboard.press('Space');
  await page.waitForTimeout(500);
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Nothing due right now')).toBeVisible();
  await page.waitForTimeout(700);
  await slowQueue(page);

  const KEY = `${PANEL} .t-btn:not(.primary)`;
  let f = await record(page, [PANEL, KEY, '.card-front', '.study-dock', '.practice-badge', ...HEAD], () => page.getByRole('button', { name: 'Free Practice' }).click(), 1600);
  expect(f.at(-1)!.s['.card-front']!.op).toBe(1);
  // Nothing changes before the panel leaves, and it leaves from where it is.
  const atRest = f[0].s;
  for (const x of f.filter((y) => y.s[PANEL] && y.s[PANEL]!.op > 0.05)) {
    expect(Math.abs(x.s[PANEL]!.y - atRest[PANEL]!.y), `the panel stays in its place at ${x.t}ms`).toBeLessThanOrEqual(13);
    expect(x.s[KEY], `the key stays with its panel at ${x.t}ms`).not.toBeNull();
    expect(x.s['.study-back']!.y).toBeCloseTo(atRest['.study-back']!.y, 0);
    for (const sel of ['.card-front', '.practice-badge', '.study-progress', '.study-keys']) expect(x.s[sel], `${sel} waits at ${x.t}ms`).toBeNull();
  }
  expect(instantExits(f, PANEL)).toEqual([]);
  for (const sel of ['.card-front', '.study-dock', '.practice-badge', '.study-progress', '.study-keys']) {
    expect(instantEntries(f, sel)).toEqual([]);
    expect(settleTime(f, sel), `${sel} takes its time`).toBeGreaterThanOrEqual(100);
  }
  for (const sel of ['.study-back', '.study-title']) expect(jumps(f, sel, 4)).toEqual([]);
  expect(f.filter((x) => x.s['.card-front'] && Math.abs(x.s['.card-front']!.op - x.s['.study-dock']!.op) > 0.05).map((x) => x.t)).toEqual([]);

  // And back: the progress and the keys go with the card.
  await studyMenu(page, 'Study Options');
  await page.waitForTimeout(500);
  f = await record(page, [PANEL, '.card-front', '.practice-badge', ...HEAD], () => page.getByRole('button', { name: 'Scheduled' }).click(), 1600);
  expect(f.at(-1)!.s[PANEL]!.op).toBe(1);
  for (const sel of ['.card-front', '.practice-badge', '.study-progress', '.study-keys']) {
    expect(instantExits(f, sel)).toEqual([]);
    expect(f.at(-1)!.s[sel]).toBeNull();
  }
  for (const sel of ['.study-back', '.study-title']) expect(jumps(f, sel, 4)).toEqual([]);
});

test('Free Practice that cannot load leaves the screen as it is and says so', { tag: '@once' }, async ({ page }) => {
  const st = await makeStack(page, [{ front: 'Stays here', back: '1' }]);
  await page.goto(`/study/${st.slug}`);
  await expect(page.locator('.card-front')).toContainText('Stays here');
  await page.route('**/api/study/queue**', (route) => route.fulfill({ status: 500, json: { error: 'No cards today' } }));
  await studyMenu(page, 'Study Options');
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await expect(page.getByText('No cards today')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scheduled' })).toHaveClass(/primary/);
  await expect(page.locator('.card-front')).toContainText('Stays here');
  await expect(page.locator('.practice-badge')).toHaveCount(0);
});

test('motion: every sheet and menu animates on its first open and when it closes', async ({ page }, info) => {
  test.setTimeout(90_000);
  await wideScreen(page, info);
  const st = await makeStack(page, [{ front: 'First open card', back: 'x' }]);
  const cases: { url: string; sel: string; open: () => Promise<unknown> }[] = [
    { url: '/', sel: '.sheet-panel', open: () => page.getByRole('button', { name: 'New Stack', exact: true }).click() },
    { url: '/settings', sel: '.sheet-panel', open: () => page.locator('button[aria-haspopup="dialog"]').filter({hasText:'Trash'}).click() },
    { url: `/study/${st.slug}`, sel: '.sheet-panel', open: () => studyMenu(page, 'Edit Card') },
    { url: `/study/${st.slug}`, sel: '.sheet-panel', open: () => studyMenu(page, 'Study Options') },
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

/**
 * A swap in sequence: the text changes only while the content is (almost)
 * invisible, and both the exit and the entry take time. Returns faults.
 */
function sequenceFaults(f: Frame[], sel: string, from: string, to: string): string[] {
  const out: string[] = [];
  const shown = f.filter((x) => x.s[sel]);
  const i = shown.findIndex((x) => x.s[sel]!.text.includes(to));
  if (i < 0) return [`${to} never shows`];
  const before = shown.slice(0, i).filter((x) => x.s[sel]!.text.includes(from));
  if (before.length === 0) return [`${from} never shows`];
  const lastOld = before[before.length - 1].s[sel]!;
  const firstNew = shown[i].s[sel]!;
  if (lastOld.op > 0.5) out.push(`the old content is still visible (${lastOld.op}) when the new one comes`);
  if (firstNew.op > 0.6) out.push(`the new content comes in at once (${firstNew.op})`);
  if (before.filter((x) => x.s[sel]!.op < 0.98).length < 2) out.push('the old content leaves at once');
  return out;
}

test('motion: a confirmation swaps with its button in sequence, exit then entry', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const button = page.getByRole('button', { name: 'Sign Out Others' });
  await button.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  // The Other Devices row is above Study History, the last row of the Account card.
  const layer = '#settings-account .rounded-2xl > div:nth-last-child(2) .swap-layer';
  await expect(page.locator('#settings-account .rounded-2xl > div:nth-last-child(2)')).toContainText('Other Devices');
  let f = await record(page, [layer], () => button.click(), 700);
  expect(sequenceFaults(f, layer, 'Sign Out Others', 'Keep')).toEqual([]);
  f = await record(page, [layer], () => page.getByRole('button', { name: 'Keep' }).click(), 700);
  expect(sequenceFaults(f, layer, 'Keep', 'Sign Out Others')).toEqual([]);
  await expect(page.getByRole('button', { name: 'Sign Out Others' })).toBeVisible();
});

test('motion: the member list changes into Edit Member, the delete question and back in one sheet, with no jump', async ({ page }, info) => {
  await wideScreen(page, info);
  // A second member, for this page only: nothing is made on the server.
  await page.route('**/api/admin/users', async (route) => {
    const res = await route.fetch();
    const data = (await res.json()) as { users: Record<string, unknown>[] };
    const other = { ...data.users[0], id: 'other', displayName: 'Robin', role: 'member', stackCount: 3, cardCount: 1240 };
    await route.fulfill({ response: res, json: { ...data, users: [...data.users, other] } });
  });
  await page.goto('/settings');
  // The last row: other tests can leave members above it.
  const list = await openList(page, 'Members');
  await page.waitForTimeout(700);
  const layer = '.sheet-panel > .swap-box > .swap-layer';
  let f = await record(page, [layer, '.sheet-panel'], () => list.getByRole('button', { name: 'Edit Robin' }).click(), 700);
  expect(sequenceFaults(f, layer, 'Members', 'Edit Member')).toEqual([]);
  f = await record(page, [layer, '.sheet-panel'], () => page.getByRole('button', { name: 'Delete Member…' }).click(), 700);
  expect(sequenceFaults(f, layer, 'Edit Member', 'Delete “Robin”?')).toEqual([]);
  expect(settleTime(f, '.sheet-panel'), 'the sheet takes its new height over time').toBeGreaterThan(100);
  await expect(page.getByRole('dialog')).toContainText(
    'This permanently removes the member, with 3 stacks, 1,240 cards and the study history. You cannot undo this.',
  );
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/member-${info.project.name}.png` });
  f = await record(page, [layer, '.sheet-panel'], () => page.getByRole('button', { name: 'Cancel' }).click(), 700);
  expect(sequenceFaults(f, layer, 'Delete “Robin”?', 'Edit Member')).toEqual([]);
  expect(settleTime(f, '.sheet-panel')).toBeGreaterThan(100);
});

test('motion: Settings opens complete, with no blank page and no late section', { tag: '@once' }, async ({ page }) => {
  await page.goto('/stats');
  await page.waitForTimeout(1000);
  // The page on screen: not the one that waits for its data, and not the one that leaves.
  const layer = '.screen-layer:not(.screen-layer-pending):not([inert])';
  const f = await record(page, [`${layer} #settings-study`, `${layer} #settings-library`, `${layer} #settings-connections`, `${layer} h1`], () => nav(page).getByRole('button', { name: /Settings/ }).click(), 1000);
  const first = (sel: string, text?: string) => f.find((x) => x.s[sel] && (!text || x.s[sel]!.text === text))?.t;
  const heading = first(`${layer} h1`, 'Settings');
  expect(heading).toBeDefined();
  expect(first(`${layer} #settings-study`)).toBe(heading);
  expect(first(`${layer} #settings-library`)).toBe(heading);
  expect(first(`${layer} #settings-connections`)).toBe(heading);
});

test('motion: Settings waits for saved backups and recent activity without pushing Account down', { tag: '@once' }, async ({ page }) => {
  await page.route('**/api/approvals', async (route) => {
    await new Promise((r) => setTimeout(r, 350));
    const activity = [{ id: 'one', name: 'Assistant', summary: 'Created a stack', time: Date.now(), outcome: 'Completed', undoable: false }];
    await route.fulfill({ json: { pending: [], activity } });
  });
  await page.route('**/api/backups', async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    const backups = [{ name: 'reverb-backup-1.zip', kind: 'auto', bytes: 90_000, createdAt: Date.now() - 3_600_000 }];
    await route.fulfill({ json: { backups, settings: { frequency: 'daily', keep: 7 }, keepChoices: [3, 7, 14], failure: null } });
  });
  await page.goto('/stats');
  const account = '.screen-layer:not(.screen-layer-pending):not([inert]) #settings-account';
  const f = await record(page, [account], () => nav(page).getByRole('button', { name: /Settings/ }).click(), 1900);
  // record() fails when the section is pushed down in one frame.
  expect(f.some((x) => x.s[account]), 'Settings opens').toBe(true);
  await expect(page.locator('#settings-data').getByText('Saved Backups')).toBeVisible();
  await expect(page.locator('#settings-connections').getByText('Recent Activity')).toBeVisible();
});

test('motion: the typed field opens and closes with its height, and Free Practice swaps the card', { tag: '@once' }, async ({ page }) => {
  const st = await makeStack(page, [{ front: 'Typed one', back: '1' }, { front: 'Typed two', back: '2' }]);
  await page.goto(`/study/${st.slug}`);
  await page.waitForTimeout(900);
  await studyMenu(page, 'Study Options');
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
  const DUE = '.pile-unit > span:last-child';
  const f = await record(page, ['.pile-top', '.pile-num', '.pile-card-1', DUE], async () => {
    const top = nav(page).getByRole('button', { name: /Today/ });
    if (await top.count()) await top.first().click();
    else await page.getByRole('button', { name: 'Back to Today' }).first().click();
  }, 1500);
  const shown = f.filter((x) => x.s['.pile-num'] && x.s['.pile-top']);
  const change = shown.findIndex((x, i) => i > 0 && x.s['.pile-num']!.text !== shown[i - 1].s['.pile-num']!.text);
  expect(change, 'the number changes on screen').toBeGreaterThan(0);
  expect(shown[change].s['.pile-top']!.op, 'the pile is visible when the number rolls').toBeGreaterThan(0.9);
  if (info.project.name === 'desktop') {
    const xs = f.filter((x) => x.s['.pile-card-1']).map((x) => Math.round(x.s['.pile-card-1']!.x));
    expect(new Set(xs).size, 'the back card moves to its place').toBeGreaterThanOrEqual(3);
    // The cards fan out while the pile still rises in: one motion, with no near stop between the two.
    expect(stalls(f, '.pile-card-1'), 'the pile comes in and fans out in one motion').toEqual([]);
  }
  // Only the words that change roll with the number: "due" never rolls. It keeps its height on the card.
  const dueY = f.filter((x) => x.s[DUE] && x.s['.pile-top']).map((x) => x.s[DUE]!.y - x.s['.pile-top']!.y);
  expect(Math.max(...dueY) - Math.min(...dueY), '"due" does not roll').toBeLessThan(0.5);
});

test('motion: pages change in sequence, sideways between Today, Drafts, Stats and Settings, and up and down to a stack page', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'the top keys show on wide screens');
  await wideScreen(page, info);
  const name = `Motion page ${Date.now() % 1e6}`;
  await makeStack(page, [{ front: 'Page one', back: '1' }], name);
  await page.goto('/');
  await page.waitForTimeout(1000);
  const IN = '.screen-layer:not(.screen-layer-pending):not([inert])';
  const OUT = '.screen-layer[inert]';
  const both = (f: Frame[]) => f.filter((x) => (x.s[IN]?.op ?? 0) > 0.05 && (x.s[OUT]?.op ?? 0) > 0.05).map((x) => `${x.t}ms`);
  // The new page: where its first visible frame is, compared with where it ends.
  const travel = (f: Frame[]) => {
    const t0 = f.findIndex((x) => x.s[OUT]);
    const s = f.slice(Math.max(0, t0)).filter((x) => !x.s[OUT] && x.s[IN] && x.s[IN]!.op > 0.02);
    const a = s[0].s[IN]!;
    const b = s[s.length - 1].s[IN]!;
    return { dx: Math.round(a.x - b.x), dy: Math.round(a.y - b.y), outFrames: f.filter((x) => x.s[OUT]).length };
  };
  const go = (key: RegExp | (() => Promise<unknown>)) =>
    record(page, [IN, OUT], typeof key === 'function' ? key : () => nav(page).getByRole('button', { name: key }).click(), 1100);

  let f = await go(/Drafts/);
  expect(both(f)).toEqual([]);
  expect(travel(f).dx, 'Drafts comes in from the right').toBeGreaterThan(3);

  f = await go(/Stats/);
  expect(both(f), 'two pages show at once').toEqual([]);
  let t = travel(f);
  expect(t.outFrames, 'Drafts plays an exit').toBeGreaterThanOrEqual(3);
  expect(t.dx, 'Stats is to the right: it comes in from the right').toBeGreaterThan(3);
  expect(t.dy).toBe(0);

  f = await go(/Settings/);
  expect(both(f)).toEqual([]);
  expect(travel(f).dx, 'Settings comes in from the right').toBeGreaterThan(3);

  f = await go(/Today/);
  expect(both(f)).toEqual([]);
  t = travel(f);
  expect(t.dx, 'Today is to the left: it comes in from the left').toBeLessThan(-3);
  await page.waitForTimeout(300);

  // Other tests leave stacks above this one: scroll to it first, so the click's own scroll is not recorded.
  const edit = page.getByRole('button', { name: `Edit ${name}` });
  await edit.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  f = await go(() => edit.click());
  expect(both(f)).toEqual([]);
  t = travel(f);
  expect(t.dy, 'the stack page is one level down: it rises from below').toBeGreaterThan(3);
  expect(t.dx).toBe(0);
  await page.waitForTimeout(300);

  f = await go(/Today/);
  expect(both(f)).toEqual([]);
  expect(travel(f).dy, 'back up to Today: it comes in from above').toBeLessThan(-3);
});

test('motion: the stack page comes in with its cards, never with "No cards" first', { tag: '@once' }, async ({ page }) => {
  const name = `Motion index ${Date.now() % 1e6}`;
  await makeStack(page, [{ front: 'Index one', back: '1' }], name);
  await page.goto('/');
  await page.waitForTimeout(1000);
  // A slower server: the page waits for its cards.
  await page.route('**/api/cards?*', async (route) => {
    await new Promise((r) => setTimeout(r, 120));
    await route.continue();
  });
  const IN = '.screen-layer:not(.screen-layer-pending):not([inert])';
  const empty = `${IN} .index-split .p-8`;
  const row = `${IN} .index-split [data-card]`;
  const f = await record(page, [empty, row], () => page.getByRole('button', { name: `Edit ${name}` }).click(), 1200);
  expect(f.filter((x) => (x.s[empty]?.op ?? 0) > 0).map((x) => x.t), '"No cards" shows').toEqual([]);
  expect(f.some((x) => x.s[row]), 'the card list shows').toBe(true);
});

test('motion: Today key opens room before the badge pops, and the badge goes before the room closes', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'the top keys show on wide screens');
  await wideScreen(page, info);
  await makeStack(page, [{ front: 'Badge one', back: '1' }]);
  await page.goto('/');
  await page.waitForTimeout(1000);
  const key = 'nav[aria-label="Main"] .nav-key:first-child';
  const badge = `${key} .count-badge`;
  let f = await record(page, [key, badge], () => nav(page).getByRole('button', { name: /Stats/ }).click(), 1000);
  const widths = f.map((x) => Math.round(x.s[key]!.w));
  expect(new Set(widths).size, 'the key widens smoothly').toBeGreaterThanOrEqual(4);
  const firstBadge = f.findIndex((x) => (x.s[badge]?.op ?? 0) > 0 && x.s[badge]!.w > 2);
  const grown = f.findIndex((x) => x.s[key]!.w >= widths[widths.length - 1] - 8);
  expect(firstBadge, 'the badge shows').toBeGreaterThan(0);
  expect(f[firstBadge].t - f[0].t, 'the badge waits for the room').toBeGreaterThanOrEqual(150);
  expect(grown).toBeLessThanOrEqual(firstBadge + 3);
  expect(cuts(f, key), 'the key never changes size in one frame').toEqual([]);
  f = await record(page, [key, badge], () => nav(page).getByRole('button', { name: /Today/ }).click(), 1100);
  expect(cuts(f, key), 'the key never changes size in one frame').toEqual([]);
  const w0 = f[0].s[key]!.w;
  const shrinkStart = f.findIndex((x) => x.s[key]!.w < w0 - 1);
  const badgeGone = f.findIndex((x) => !x.s[badge] || x.s[badge]!.w < 2);
  expect(shrinkStart, 'the key narrows').toBeGreaterThan(0);
  expect(badgeGone, 'the badge has shrunk before the room closes').toBeLessThanOrEqual(shrinkStart + 1);
});

test('motion: the study counter keeps its place while its number rolls', { tag: '@once' }, async ({ page }) => {
  const st = await makeStack(page, [{ front: 'Count one', back: '1' }, { front: 'Count two', back: '2' }]);
  await page.goto(`/study/${st.slug}`);
  await page.waitForTimeout(1000);
  const slash = '.study-count';
  const left = '.study-count .roll-number:first-child';
  const right = '.study-count .roll-number:last-child';
  const f = await record(page, [slash, left, right], async () => {
    await page.keyboard.press('Space');
    await page.waitForTimeout(450);
    await page.keyboard.press('3');
  }, 1300);
  for (const sel of [slash, left, right]) {
    const xs = new Set(f.filter((x) => x.s[sel]).map((x) => Math.round(x.s[sel]!.x)));
    expect(xs.size, `${sel} stays in place`).toBe(1);
  }
  expect(f[f.length - 1].s[left]!.text).toBe('1');
});

test('motion: on a slow server, Today never shows "No stacks yet" before the stacks arrive', { tag: '@once' }, async ({ page }) => {
  await makeStack(page, [{ front: 'Slow one', back: '1' }]);
  await page.route('**/api/stacks', async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await recordFromLoad(page, ['.slot', '.home-title']);
  await page.goto('/');
  await page.waitForTimeout(2000);
  const f = await stopRecording(page);
  const wrong = f.filter((x) => x.s['.slot']?.text.includes('No stacks yet')).map((x) => `${x.t}ms`);
  expect(wrong).toEqual([]);
  expect(f.some((x) => x.s['.home-title']), 'Today shows after the stacks arrive').toBe(true);
});

test('motion: after a reload on a stack page, the stack page still plays its exit with its cards', { tag: '@once' }, async ({ page }) => {
  const { slug } = await makeStack(page, [{ front: 'Reload one', back: '1' }], `Reload ${Date.now() % 1e6}`);
  await page.goto(`/stacks/${slug}/edit`);
  await expect(page.getByText('Reload one')).toBeVisible();
  await page.waitForTimeout(600);
  const OUT = '.screen-layer[inert] .index-split';
  const f = await record(page, [OUT], () => nav(page).getByRole('button', { name: /today/i }).click(), 700);
  const shown = f.filter((x) => (x.s[OUT]?.op ?? 0) > 0.05);
  expect(shown.length, 'the leaving stack page shows during its exit').toBeGreaterThan(2);
});

test('motion: with reduced motion, a new page also starts at its top', { tag: '@once' }, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/settings');
  await expect(page.getByRole('button', { name: 'Help' })).toBeAttached();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
  await page.getByRole('button', { name: 'Help' }).click();
  await expect(page.getByRole('heading', { name: 'Help', level: 1 })).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('motion: on the last card, the rating keys leave with the card, then "Session complete" comes in at once', async ({ page }, info) => {
  await wideScreen(page, info);
  const st = await makeStack(page, [{ front: 'Last one', back: '1' }]);
  await page.goto(`/study/${st.slug}`);
  await page.waitForTimeout(1000);
  await page.keyboard.press('Space');
  await page.waitForTimeout(700);
  const keys = '.r-key-slot';
  const done = '.text-xl.font-bold';
  const f = await record(page, [keys, done], () => page.keyboard.press('4'), 1200);
  // The keys fade while the card flies off (0.38 s), not after it.
  const keysGone = f.find((x) => !x.s[keys] || x.s[keys]!.op < 0.02);
  expect(keysGone, 'the keys fade out').toBeTruthy();
  expect(keysGone!.t, 'the keys are gone before the card is').toBeLessThan(380);
  expect(movingFrames(f, keys), 'the keys fade, not cut').toBeGreaterThan(2);
  // The panel follows the card with no second exit between.
  const panelIn = f.find((x) => x.s[done]?.text.startsWith('Session complete') && x.s[done]!.op > 0.05);
  expect(panelIn, 'Session complete comes in').toBeTruthy();
  expect(panelIn!.t, 'no extra pause before Session complete').toBeLessThan(540);
});

test('motion: the line under Automatic Backups closes when set to Off and opens again, never a cut', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const data = page.locator('#settings-data');
  await data.scrollIntoViewIfNeeded();
  const select = data.getByLabel('Auto Backups');
  const before = await select.inputValue();
  const line = '#settings-data .reveal-box-inner';
  const keep = '#settings-data select[aria-label="Keep"]';
  try {
    await expect(data.getByText('Saved at 3\u00A0AM.')).toBeVisible();
    const off = await record(page, [line, keep], () => select.selectOption('off'), 700);
    const on = await record(page, [line, keep], () => select.selectOption('daily'), 700);
    for (const [name, f] of [['off', off], ['on', on]] as const) {
      expect(movingFrames(f, line), `${name}: the line fades, not cuts`).toBeGreaterThan(3);
      expect(jumps(f, keep), `${name}: the rows below move smoothly`).toEqual([]);
      expect(cuts(f, keep), `${name}: the rows below never move in one frame`).toEqual([]);
    }
    expect(off[off.length - 1].s[line]?.op ?? 0, 'closed at the end').toBeLessThan(0.02);
    expect(on[on.length - 1].s[line]!.op, 'open at the end').toBeGreaterThan(0.98);
  } finally {
    await select.selectOption(before);
  }
});

test('motion: renaming a passkey swaps its lines and the name field with motion, both ways', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  const acct = await openList(page, 'Passkeys');
  await page.waitForTimeout(500);
  // Follow the same row as its title fades, even when another passkey is fully visible.
  const row = '.item-list[aria-label="Your passkeys"] .item-row:first-child';
  const lines = `${row} .item-title`;
  const field = `${row} input`;
  const open = await record(page, [lines, field], () => acct.locator(row).getByRole('button', { name: /^Edit / }).click(), 700);
  expect(instantExits(open, lines), 'the name leaves with motion').toEqual([]);
  expect(instantEntries(open, field), 'the field comes in with motion').toEqual([]);
  const close = await record(page, [lines, field], () => acct.locator(row).getByRole('button', { name: 'Cancel' }).click(), 700);
  expect(instantExits(close, field), 'the field leaves with motion').toEqual([]);
  expect(instantEntries(close, lines), 'the name comes back with motion').toEqual([]);
});

test('motion: a stack row opens and closes with no cut; a deleted row fades, then its room closes', async ({ page }, info) => {
  await wideScreen(page, info);
  const st = await makeStack(page, [{ front: 'Motion row one', back: 'a' }, { front: 'Motion row two', back: 'b' }]);
  await page.goto(`/stacks/${st.slug}/edit`);
  await expect(page.getByText('Motion row two')).toBeVisible();
  await page.waitForTimeout(600);
  const one = '.ix-rw:nth-child(1)';
  const oneRow = '.ix-rw:nth-child(1) .ac-d';
  const two = '.ix-rw:nth-child(2) .ac-d';
  // Open: the row grows and the row under it moves down smoothly (stopRecording checks for cuts).
  let f = await record(page, [oneRow, two], () => page.getByText('Motion row one').click(), 900);
  expect(movingFrames(f, two), 'the next row moves down over several frames').toBeGreaterThan(3);
  expect([...stalls(f, oneRow), ...stalls(f, two)], 'the row opens in one motion').toEqual([]);
  // Close (Escape): the reverse, with no cut, and in one motion: the line space must not
  // shrink first and the key row after it, with a near stop in between.
  f = await record(page, [oneRow, two], () => page.keyboard.press('Escape'), 900);
  expect(movingFrames(f, two), 'the next row moves back up over several frames').toBeGreaterThan(3);
  expect([...stalls(f, oneRow), ...stalls(f, two)], 'the row closes in one motion').toEqual([]);

  await page.getByText('Motion row one').click();
  await page.waitForTimeout(500);
  f = await record(page, [one, two], () => page.locator(oneRow).getByRole('button', { name: 'Delete card' }).click(), 1200);
  const y0 = f[0].s[two]!.y;
  const rises = f.findIndex((x) => x.s[two] && x.s[two]!.y < y0 - 1);
  const faded = f.findIndex((x) => !x.s[one] || x.s[one]!.op < 0.1 || !x.s[one]!.text.includes('Motion row one'));
  expect(rises, 'the next row moves up').toBeGreaterThan(0);
  expect(faded, 'the deleted row has faded before its room closes').toBeLessThanOrEqual(rises);
});

test('motion: renaming a passkey, the field and its keys rise in on one path, and the row keeps its height', { tag: '@once' }, async ({ page }) => {
  await page.goto('/settings');
  await openList(page, 'Passkeys');
  const row = page.getByRole('list', { name: 'Your passkeys' }).locator('.item-row').first();
  await row.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  const h0 = (await row.boundingBox())!.height;
  const ROW = '.item-list[aria-label="Your passkeys"] .item-row:first-child';
  const FIELD = `${ROW} .item-field`;
  const KEY = `${ROW} .item-keys .t-btn:first-child`;
  const f = await record(page, [FIELD, KEY], () => row.getByRole('button', { name: /^Edit / }).click(), 700);
  const both = f.filter((x) => x.s[FIELD] && x.s[KEY]);
  expect(both.length, 'the field and the keys are recorded').toBeGreaterThan(5);
  const last = both[both.length - 1];
  const apart = both.map((x) => Math.abs(x.s[FIELD]!.y - last.s[FIELD]!.y - (x.s[KEY]!.y - last.s[KEY]!.y)));
  expect(Math.max(...apart), 'the field and the keys are the same distance from their places in every frame').toBeLessThan(0.5);
  expect((await row.boundingBox())!.height, 'the row keeps its height').toBeCloseTo(h0, 0);
  await page.keyboard.press('Escape');
});

/** Lists every CSS animation, and every transition of dialogs and toasts, from the moment it starts. */
async function listenForMotion(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __started: string[] };
    w.__started = [];
    const note = (e: Event, what: string) => w.__started.push(`${what} ${(e.target as Element).className}`);
    document.addEventListener('animationstart', (e) => note(e, e.animationName), true);
    document.addEventListener('transitionrun', (e) => note(e, e.propertyName), true);
  });
}
const clearStarted = (page: Page) => page.evaluate(() => void ((window as unknown as { __started: string[] }).__started = []));
const started = (page: Page) => page.evaluate(() => (window as unknown as { __started: string[] }).__started);
const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).getByRole('button', { name }).click();

test('Back: the entries that Back skips do not play later, when the page leaves', async ({ page, isMobile }) => {
  await listenForMotion(page);
  const s = await makeStack(page, [{ front: 'one', back: '1' }]);
  await page.goto('/');
  await page.locator('.folder', { hasText: s.name }).getByRole('button', { name: /^Edit/ }).click();
  await expect(page).toHaveURL(/\/edit$/);
  await page.waitForTimeout(700);
  await page.goBack();
  await expect(page.locator('.folder', { hasText: s.name })).toBeVisible();
  await page.waitForTimeout(300);
  await clearStarted(page);
  await tab(page, 'Stats');
  await page.waitForTimeout(700);
  const afterPage = await started(page);
  expect(afterPage.filter((x) => x.startsWith('pageOut')), 'the page leaves with its motion').toHaveLength(1);
  expect(afterPage.filter((x) => x.startsWith('folderEnter')), 'the stacks do not come in while the page leaves').toEqual([]);

  // Create has no bottom bar. Back shows the bar at once, and it must not slide in at the next tab.
  await page.goto('/');
  await page.goto('/create?stack=' + s.slug);
  await expect(page).toHaveURL(/\/create/);
  await page.waitForTimeout(700);
  await page.goBack();
  await expect(page.locator('.folder', { hasText: s.name })).toBeVisible();
  await page.waitForTimeout(300);
  await clearStarted(page);
  await tab(page, 'Stats');
  await page.waitForTimeout(700);
  const afterTab = await started(page);
  expect(afterTab.filter((x) => /^(folderEnter|bottomBarIn)/.test(x)), 'nothing plays late').toEqual([]);
  if (isMobile) await expect(page.locator('.bottom-bar')).toBeVisible();
});

test('dialogs and toasts always open with their motion, also on a busy device', async ({ page }) => {
  await listenForMotion(page);
  const s = await makeStack(page, Array.from({ length: 40 }, (_, i) => ({ front: `card ${i}`, back: 'b' })));
  await page.goto(`/stacks/${s.slug}/edit`);
  await expect(page.locator('.ix-rw').first()).toBeVisible();
  await page.waitForTimeout(500);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
  for (let i = 0; i < 5; i++) {
    await clearStarted(page);
    await page.getByRole('button', { name: 'Edit Stack' }).click();
    await expect(page.locator('.sheet-panel')).toHaveAttribute('data-state', 'open');
    await expect.poll(async () => (await started(page)).filter((x) => /^top .*sheet-panel/.test(x)).length, 'the dialog slides in').toBe(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('.sheet-panel')).toHaveCount(0);
  }
  // The toast of a new stack.
  await page.goto('/');
  await page.getByRole('button', { name: 'New Stack', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill(`Toast ${Date.now().toString(36)}`);
  await clearStarted(page);
  await page.getByRole('button', { name: 'Create Stack' }).click();
  await expect(page.locator('.toast-pill')).toHaveAttribute('data-state', 'open');
  await expect.poll(async () => (await started(page)).filter((x) => /^transform .*toast-pill/.test(x)).length, 'the toast slides in').toBe(1);
});

const IN = '.screen-layer:not(.screen-layer-pending):not([inert])';
const OUT = '.screen-layer[inert]';

test('Back moves the page as a whole, to the place where it was scrolled; its cards do not come in again', async ({ page }, info) => {
  await listenForMotion(page);
  await wideScreen(page, info);
  const cards = [{ front: 'one', back: '1' }];
  for (let i = 0; i < 9; i++) await makeStack(page, cards);
  const s = await makeStack(page, cards);
  await page.goto('/');
  const edit = page.locator('.folder', { hasText: s.name }).getByRole('button', { name: /^Edit/ });
  await expect(edit).toBeVisible();
  await page.waitForTimeout(900);
  await edit.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(200);

  // The Back key, and Back of the browser. After a swipe on a phone the system moved the page already.
  const swipe = info.project.name === 'phone';
  for (const [how, go, moves] of [
    ['the Back key', () => page.getByRole('button', { name: 'Back', exact: true }).click(), true],
    ['Back of the browser', () => page.goBack(), !swipe],
  ] as const) {
    // Not a mouse click: that can scroll the page first.
    const y = await edit.evaluate((el: HTMLElement) => {
      const at = window.scrollY;
      el.click();
      return at;
    });
    expect(y, 'Today is scrolled down').toBeGreaterThan(60);
    await expect(page).toHaveURL(/\/edit$/);
    await page.waitForTimeout(800);
    await clearStarted(page);
    // A page that changes at once is a cut on purpose: there is no motion to record.
    let f: Frame[] = [];
    if (moves) f = await record(page, [IN, OUT], go, 1000);
    else {
      await go();
      await page.waitForTimeout(600);
    }
    const list = await started(page);
    const moved = list.filter((x) => /^page(Out|In)/.test(x));
    expect(moved, how).toHaveLength(moves ? 2 : 0);
    expect(list.filter((x) => /^(folderEnter|panelIn)/.test(x)), `${how}: no reload look`).toEqual([]);
    expect(f.filter((x) => (x.s[IN]?.op ?? 0) > 0.05 && (x.s[OUT]?.op ?? 0) > 0.05), `${how}: one page at a time`).toEqual([]);
    expect(await page.evaluate(() => window.scrollY), `${how}: the place on Today`).toBe(y);
    if (moves) {
      const seen = f.slice(f.findIndex((x) => x.s[OUT])).filter((x) => !x.s[OUT] && (x.s[IN]?.op ?? 0) > 0.02);
      const last = seen[seen.length - 1].s[IN]!;
      expect(seen[0].s[IN]!.y - last.y, `${how}: Today comes in from above`).toBeLessThan(-3);
      expect(Math.abs(seen[0].s[IN]!.y - last.y), `${how}: at its place, with no jump`).toBeLessThan(20);
    }
  }
});

test('the More menu of Study: deals its items out and folds them back in, and keeps the keys for itself', async ({ page }) => {
  await listenForMotion(page);
  const s = await makeStack(page, [{ front: 'Menu card', back: 'Menu back', hint: 'A hint' }]);
  await page.goto(`/study/${s.slug}`);
  const more = page.getByRole('button', { name: /^More for / });
  await expect(page.getByRole('button', { name: 'Hint' }).locator('svg')).toBeVisible();
  await page.waitForTimeout(700);
  const menu = '.add-stack';
  await clearStarted(page);
  const open = await record(page, [menu], () => more.click(), 600);
  expect(instantEntries(open, menu)).toEqual([]);
  expect((await started(page)).filter((x) => x.startsWith('addItemIn'))).toHaveLength(2);
  await expect(page.getByRole('menuitem')).toHaveText(['Edit Card', 'Study Options']);
  const box = (await page.locator(menu).boundingBox())!;
  expect(box.x, 'inside the screen').toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);

  // Space picks the item: it does not flip the card under the menu.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');
  await expect(page.getByRole('dialog', { name: 'Study Options' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(page.getByRole('button', { name: /^Good/ })).toHaveCount(0);

  await more.click();
  await page.waitForTimeout(500);
  const close = await record(page, [menu], () => page.keyboard.press('Escape'), 600);
  expect(instantExits(close, menu)).toEqual([]);
  await expect(page.locator(menu)).toHaveCount(0);
});
