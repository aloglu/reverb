import { expect, test, type Page } from '@playwright/test';
import { cardBack, cardFront, makeStack, ratingKey, serverCard, serverCards, studyMenu } from './helpers';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function openOptions(page: Page) {
  await studyMenu(page, 'Study Options');
  await expect(page.locator('.sheet-backdrop')).toBeVisible();
}

async function closeOptions(page: Page) {
  await page.locator('.sheet-backdrop').getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.sheet-backdrop')).toHaveCount(0);
}

test('flip with Space, rate with a key, and the server saves the answer', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capital of Peru', back: 'Lima' }]);
  await page.goto(`/study/${stack.slug}`);

  await expect(cardFront(page)).toContainText('Capital of Peru');
  await expect(page.getByText('0 / 1')).toBeVisible();
  await page.keyboard.press('Space');
  await expect(cardBack(page)).toContainText('Lima');
  // Easy: the card leaves the learning steps, so it does not come back in this session.
  await page.keyboard.press('4');

  await expect(page.getByText('Session complete')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, 'Capital of Peru')).isDue).toBe(false);
  // The end screen's button (phones also have the Back icon in the session header).
  await page.getByRole('button', { name: 'Back to Today' }).filter({ hasText: 'Back to Today' }).click();
  await expect(page).toHaveURL(/\/$|\/stacks/);
});

test('buttons: Show Answer, then each rating key shows its next interval', async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'H2O', back: 'Water' }]);
  await page.goto(`/study/${stack.slug}`);

  await page.getByRole('button', { name: 'Show Answer' }).click();
  for (const label of ['Again', 'Hard', 'Good', 'Easy'] as const) {
    await expect(ratingKey(page, label)).toContainText(/in \d+(m|h|d|mo|y)/);
  }
  await expect(ratingKey(page, 'Good')).toHaveAttribute('aria-keyshortcuts', '3');
  // A new card: Again comes back in minutes, Easy in days.
  await expect(ratingKey(page, 'Again')).toContainText(/in \d+m/);
  await expect(ratingKey(page, 'Easy')).toContainText(/in \d+d/);
  await ratingKey(page, 'Easy').click();
  await expect(page.getByText('Session complete')).toBeVisible();
  await expect
    .poll(async () => (await serverCard(page, stack.id, 'H2O')).due - Date.now())
    .toBeGreaterThan(DAY);
});

test('tap the card to flip it back and forth', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Tap flip', back: 'Flipped answer' }]);
  await page.goto(`/study/${stack.slug}`);

  await expect(cardFront(page)).toContainText('Tap flip');
  await page.locator('.card-mover').click();
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await expect(cardBack(page)).toContainText('Flipped answer');
  await page.locator('.card-mover').click();
  await expect(page.locator('.card-flipper.flipped')).toHaveCount(0);
});

test('undo with Z brings the card back and removes the answer on the server', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Undo me', back: '1' },
    { front: 'Second', back: '2' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  const front = (await cardFront(page).textContent())!.includes('Undo me') ? 'Undo me' : 'Second';

  await page.keyboard.press('Space');
  // Easy, so the card does not come back in this session and the count stays at 2.
  await page.keyboard.press('4');
  await expect(page.getByText('1 / 2')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, front)).isDue).toBe(false);

  await page.keyboard.press('z');
  await expect(page.getByText('0 / 2')).toBeVisible();
  await expect(cardFront(page)).toContainText(front);
  await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, front)).isDue).toBe(true);
  await expect(page.getByRole('button', { name: 'Undo last rating' })).toBeDisabled();
});

test('Typed recall: a wrong answer shows a diff, a right one shows Matched; the user still rates', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Typed one', back: 'Photosynthesis' },
    { front: 'Typed two', back: 'Photosynthesis' },
  ]);
  await page.goto(`/study/${stack.slug}`);
  await openOptions(page);
  await page.getByRole('button', { name: 'Typed Recall' }).click();
  await closeOptions(page);

  const input = page.getByPlaceholder('Type your recall & press Enter…');
  const flipped = page.locator('.card-flipper.flipped');
  await input.fill('fotosynthesis');
  await input.press('Enter');
  // The card turns after a short pause; rate only after it turns, as a user does.
  await expect(flipped).toBeVisible();
  await expect(cardBack(page)).toContainText('Photosynthesis');
  await expect(cardBack(page)).toContainText(/fotosynthesis|otosynthesis/i);
  await expect(cardBack(page)).not.toContainText('Matched');
  await page.keyboard.press('4');
  await expect(page.getByText('1 / 2')).toBeVisible();

  // Case and punctuation do not matter.
  await input.fill('photosynthesis!');
  await input.press('Enter');
  await expect(flipped).toBeVisible();
  await expect(cardBack(page)).toContainText('✓ Matched');
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();
});

test('Free Practice does not change the schedule', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Practice card', back: 'x' }]);
  const before = await serverCard(page, stack.id, 'Practice card');
  await page.goto(`/study/${stack.slug}`);
  await openOptions(page);
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await closeOptions(page);
  await expect(page.getByText('Free Practice').first()).toBeVisible();

  await page.keyboard.press('Space');
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();
  const after = await serverCard(page, stack.id, 'Practice card');
  expect(after.due).toBe(before.due);
  expect(after.isDue).toBe(true);
});

test('Free Practice has all the cards of a stack, brings back Again, and can start over', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, Array.from({ length: 35 }, (_, i) => ({ front: `Practice ${i}`, back: 'x' })));
  await page.goto(`/study/${stack.slug}`);
  await openOptions(page);
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await closeOptions(page);
  await expect(page.getByText('0 / 35')).toBeVisible();

  // Again: the card is added once more, and Undo takes it out.
  const first = await cardFront(page).innerText();
  await page.keyboard.press('Space');
  await page.keyboard.press('1');
  await expect(page.getByText('1 / 36')).toBeVisible();
  await expect(cardFront(page)).not.toHaveText(first);
  await page.getByRole('button', { name: 'Undo last rating' }).click();
  await expect(page.getByText('0 / 35')).toBeVisible();
  await expect(cardFront(page)).toHaveText(first);
});

test('the last practice card comes straight back after Again, and Practice Again starts over', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Only one', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await openOptions(page);
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await closeOptions(page);
  await expect(page.locator('.practice-badge')).toBeVisible();
  await page.keyboard.press('Space');
  await page.keyboard.press('1');
  await expect(page.getByText('1 / 2')).toBeVisible();
  await expect(cardFront(page)).toContainText('Only one');
  await page.keyboard.press('Space');
  await page.keyboard.press('3');
  await expect(page.getByText('Session complete')).toBeVisible();
  await page.getByRole('button', { name: 'Practice Again' }).click();
  await expect(page.getByText('0 / 1')).toBeVisible();
  await expect(cardFront(page)).toContainText('Only one');
});

test('cloze card hides the word on the front and shows it on the back; hints open on request', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [
    { front: 'Mitochondria are the {{powerhouse}} of the cell', cardType: 'cloze', hint: 'Energy' },
  ]);
  await page.goto(`/study/${stack.slug}`);

  await expect(cardFront(page).locator('[aria-label="blank"]')).toHaveCount(1);
  await expect(cardFront(page)).not.toContainText('powerhouse');
  // A closed hint is hidden from the eye and from screen readers.
  const hintBox = page.locator('.reveal-box', { hasText: 'Energy' });
  await expect(hintBox).toHaveAttribute('data-open', 'false');
  expect(await page.getByRole('main').ariaSnapshot()).not.toContain('Energy');
  await page.getByRole('button', { name: 'Hint' }).click();
  await expect(hintBox).toHaveAttribute('data-open', 'true');
  expect(await page.getByRole('main').ariaSnapshot()).toContain('Energy');

  await page.keyboard.press('Space');
  await expect(cardBack(page)).toContainText('powerhouse');
  await expect(page.getByRole('button', { name: 'Hint' })).toBeDisabled();
});

test('edit a card during review: the Manual card, saved on its own, and the change shows at once', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capitol of France', back: 'Paris' }]);
  await page.goto(`/study/${stack.slug}`);
  await studyMenu(page, 'Edit Card');
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  // The card you write on, as in Add Cards: no Save key.
  await expect(sheet.locator('.ac-stage')).toBeVisible();
  await expect(sheet.getByRole('button', { name: /^Save/ })).toHaveCount(0);
  const front = sheet.getByRole('textbox', { name: 'Front' });
  await expect(front).toHaveText('Capitol of France');
  await front.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Capital of France');
  // A short pause in typing saves it, and says so.
  await expect(sheet.getByText('Saved')).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, 'Capital of France')).back).toBe('Paris');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);

  await expect(cardFront(page)).toContainText('Capital of France');
  await expect.poll(async () => (await serverCard(page, stack.id, 'Capital of France')).back).toBe('Paris');
  // Editing is not answering: the card is still to do.
  await expect(page.getByText('0 / 1')).toBeVisible();
});

test('daily limits: 20 new cards by default, and Today only lowers it', { tag: '@once' }, async ({ page }) => {
  const cards = Array.from({ length: 22 }, (_, i) => ({ front: `New ${i + 1}`, back: 'x' }));
  const stack = await makeStack(page, cards);
  await page.goto(`/study/${stack.slug}`);
  await expect(page.getByText('0 / 20')).toBeVisible();

  const res = await page.request.patch(`/api/stacks/${stack.id}`, { data: { newLimitToday: 3 } });
  expect(res.ok()).toBe(true);
  await page.reload();
  await expect(page.getByText('0 / 3')).toBeVisible();
});

test('an answer given offline is kept and sent when the connection returns', { tag: '@once' }, async ({ page, context }) => {
  const stack = await makeStack(page, [{ front: 'Offline card', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Offline card');

  await context.setOffline(true);
  await page.keyboard.press('Space');
  await page.keyboard.press('3');
  await expect(page.getByText('Session complete')).toBeVisible();
  await context.setOffline(false);

  await expect(page.getByText(/Synced 1 offline review/)).toBeVisible();
  await expect.poll(async () => (await serverCard(page, stack.id, 'Offline card')).isDue).toBe(false);
});

test('a stack with nothing due says so and offers Free Practice', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Done soon', back: 'x' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Done soon');
  await page.keyboard.press('Space');
  await page.keyboard.press('4');
  await expect(page.getByText('Session complete')).toBeVisible();

  await page.reload();
  await expect(page.getByText('Nothing due right now')).toBeVisible();
  await page.getByRole('button', { name: 'Free Practice' }).click();
  await expect(cardFront(page)).toContainText('Done soon');
});

test('line breaks show on the card, and an edit keeps them', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'line one\nline two', back: 'answer' }]);
  await page.goto(`/study/${stack.slug}`);
  // Two lines: the second line is lower than the first.
  const box = cardFront(page).getByText('line one');
  await expect(box).toBeVisible();
  const text = await box.evaluate((el) => (el as HTMLElement).innerText);
  expect(text).toBe('line one\nline two');

  await studyMenu(page, 'Edit Card');
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  // Type in the field: a one-line field would drop the line break here.
  const field = sheet.getByRole('textbox', { name: 'Front' });
  await field.click();
  await field.press('ControlOrMeta+End');
  await field.pressSequentially('!');
  // Closing saves at once.
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await serverCard(page, stack.id, 'line one\nline two!')).back).toBe('answer');
});

test('an edit made just before Back is still saved', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Capitol of France', back: 'Paris' }]);
  await page.goto('/');
  // Into the study page inside the app, so Back stays in the app.
  await page.evaluate((slug) => {
    history.pushState(null, '', `/study/${slug}`);
    dispatchEvent(new PopStateEvent('popstate'));
  }, stack.slug);
  await studyMenu(page, 'Edit Card');
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  const front = sheet.getByRole('textbox', { name: 'Front' });
  await expect(front).toHaveText('Capitol of France');
  await front.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Capital of France');
  // Back at once, before the short pause that saves.
  await page.goBack();
  await expect(page).not.toHaveURL(/\/study\//);
  await expect.poll(async () => (await serverCards(page, stack.id)).map((c) => `${c.front}|${c.back}`)).toEqual(['Capital of France|Paris']);
});

test('a card edited to hide a word becomes a cloze card at once: its front hides the word', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'The nucleus holds DNA', back: 'cell part' }]);
  await page.goto(`/study/${stack.slug}`);
  await studyMenu(page, 'Edit Card');
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  const front = sheet.getByRole('textbox', { name: 'Front' });
  await front.click();
  await page.evaluate(() => {
    const el = document.querySelector('[role="dialog"] [aria-label="Front"]')!;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = (n.textContent ?? '').indexOf('nucleus');
      if (at < 0) continue;
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + 'nucleus'.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
  });
  await sheet.getByRole('button', { name: 'Hide word' }).click();
  await expect(sheet.getByText('Saved')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(cardFront(page)).not.toContainText('{{');
  await expect(cardFront(page)).not.toContainText('nucleus');
});

test('switching to Typed Recall waits until Study Options closes before focusing the field', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'Capital of Turkey', back: 'Ankara' }]);
  await page.goto(`/study/${stack.slug}`);

  const showBtn = page.getByRole('button', { name: 'Show Answer' });
  await expect(showBtn).toBeVisible();
  const box = (await showBtn.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);

  await studyMenu(page, 'Study Options');
  const sheet = page.getByRole('dialog', { name: 'Study Options' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Typed Recall' }).click();

  const typed = page.getByPlaceholder(/Type your recall/i);
  await expect(typed).not.toBeFocused();

  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toHaveCount(0);
  // Desktop focuses the typed field; phones never pop the keyboard without an explicit field tap.
  if (info.project.name === 'phone') {
    await expect(typed).not.toBeFocused();
  } else {
    await expect(typed).toBeFocused();
  }
});

test('Edit Card switching to Back does not auto-focus on phone', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'Acrimonious', back: 'Angry and bitter' }]);
  await page.goto(`/study/${stack.slug}`);
  await studyMenu(page, 'Edit Card');
  const sheet = page.getByRole('dialog', { name: 'Edit Card' });
  await expect(sheet).toBeVisible();

  await sheet.getByRole('radio', { name: 'Back' }).click();
  const back = sheet.getByRole('textbox', { name: 'Back' });
  if (info.project.name === 'phone') {
    await expect(back).not.toBeFocused();
  } else {
    await expect(back).toBeFocused();
  }
});

test('Study locks outer scroll on phone and displays readable hint text', async ({ page }, info) => {
  const stack = await makeStack(page, [{ front: 'Acrimonious', back: 'Angry and bitter', hint: 'Starts with acri-' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toContainText('Acrimonious');

  if (info.project.name === 'phone') {
    const scrollState = await page.evaluate(() => ({
      locked: document.documentElement.classList.contains('study-locked'),
      overflow: getComputedStyle(document.body).overflowY,
    }));
    expect(scrollState.locked).toBe(true);
    expect(scrollState.overflow).toBe('hidden');
  }

  await page.getByRole('button', { name: 'Hint' }).click();
  const hint = page.getByText('Starts with acri-');
  await expect(hint).toBeVisible();
  const fontSize = await hint.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(fontSize).toBeGreaterThanOrEqual(14);
});

test('Markdown renders bold, italic, code, lists, and safe links without flipping on link click', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [
    {
      front: '**Bold** and *italic* with `code` and [docs](https://example.com)',
      back: '- First bullet\n- Second bullet\n\n```js\nconst n = 42;\n```',
    },
  ]);
  await page.goto(`/study/${stack.slug}`);
  const front = cardFront(page);
  await expect(front.locator('strong')).toHaveText('Bold');
  await expect(front.locator('em')).toHaveText('italic');
  await expect(front.locator('code')).toHaveText('code');
  const link = front.getByRole('link', { name: 'docs' });
  await expect(link).toHaveAttribute('href', 'https://example.com');
  await expect(link).toHaveAttribute('target', '_blank');

  // Flip to back and check list + highlighted code block.
  await page.keyboard.press('Space');
  const back = cardBack(page);
  await expect(back.locator('ul.md-list li')).toHaveCount(2);
  await expect(back.locator('pre.md-pre .md-tok-keyword')).toHaveText('const');
  await expect(back.locator('pre.md-pre .md-tok-number')).toHaveText('42');
});

test('a word can be hidden in a code block, a list and bold text', async ({ page }, info) => {
  const front = 'Which **{{keyword}}** makes a fixed value?\n\n- not {{let}}\n\n```js\n{{const}} answer = 42;\nconsole.log(answer);\n```';
  const stack = await makeStack(page, [{ front, back: 'It cannot be assigned again.', cardType: 'cloze' }]);
  await page.goto(`/study/${stack.slug}`);
  const shot = async (side: string) => {
    if (!process.env.SHOT_DIR) return;
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${process.env.SHOT_DIR}/code-${side}-${info.project.name}.png` });
  };
  const face = cardFront(page);
  await expect(face.locator('.cloze-slot')).toHaveCount(3);
  await expect(face.locator('pre.md-pre .cloze-slot')).toHaveCount(1);
  await expect(face.locator('.md-list .cloze-slot')).toHaveCount(1);
  await expect(face.locator('strong .cloze-slot')).toHaveCount(1);
  await expect(face).not.toContainText(/keyword|let|const |\*|`/);
  await shot('front');
  await page.keyboard.press('Space');
  const back = cardBack(page);
  await expect(back.locator('pre.md-pre')).toHaveText('const answer = 42;\nconsole.log(answer);');
  await expect(back.locator('strong')).toHaveText('keyword');
  await shot('back');
});

test.describe('Study queue changes', () => {
  test.use({ serviceWorkers: 'block' });

  test('Retry after a failed first load brings back a working header and card', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Retry me', back: 'Yes', hint: 'A clue' }]);
    await page.route('**/api/study/queue**', (route) => route.fulfill({ status: 500, json: { error: 'Queue failed' } }));
    await page.goto(`/study/${stack.slug}`);
    await expect(page.getByText('Queue failed')).toBeVisible();
    await page.unroute('**/api/study/queue**');
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.getByRole('button', { name: 'Hint' }).click();
    await expect(page.getByText('A clue')).toBeVisible();
    await page.keyboard.press('Space');
    await expect(cardBack(page)).toContainText('Yes');
  });

  test('the last scheduled answer cannot add a repeat to Free Practice', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'One card', back: 'One answer' }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/study/review', async (route) => {
      await gate;
      await route.continue();
    });
    await page.goto(`/study/${stack.slug}`);
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.keyboard.press('1');
    await page.getByRole('button', { name: 'Free Practice' }).click();
    const order: string[] = [];
    page.on('response', (res) => {
      if (res.url().includes('/api/study/review')) order.push('review');
      if (res.url().includes('/api/study/queue?mode=free')) order.push('practice');
    });
    release();
    await expect(page.locator('.practice-badge')).toBeVisible();
    await expect(page.getByText('0 / 1')).toBeVisible();
    expect(order).toEqual(['review', 'practice']);
  });

  test('a slow change to Free Practice never rates the scheduled card underneath', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Still scheduled', back: 'Yes' }]);
    await page.goto(`/study/${stack.slug}`);
    await page.getByRole('button', { name: 'Show Answer' }).click();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/study/queue**', async (route) => {
      await gate;
      await route.continue();
    });
    await openOptions(page);
    await page.getByRole('button', { name: 'Free Practice' }).click();
    await closeOptions(page);
    await page.keyboard.press('4');
    release();
    await expect(page.locator('.practice-badge')).toBeVisible();
    expect((await serverCard(page, stack.id, 'Still scheduled')).isDue).toBe(true);
  });

  test('changing back before practice loads keeps progress and Undo with reduced motion', { tag: '@once' }, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const stack = await makeStack(page, [{ front: 'Keep my answer', back: 'Yes' }]);
    await page.goto(`/study/${stack.slug}`);
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.keyboard.press('4');
    await expect(page.getByText('Session complete')).toBeVisible();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/study/queue?mode=free**', async (route) => {
      await gate;
      await route.continue();
    });
    await openOptions(page);
    const dialog = page.getByRole('dialog');
    const pending = page.waitForRequest('**/api/study/queue?mode=free**');
    await dialog.getByRole('button', { name: 'Free Practice' }).click();
    await pending;
    await dialog.getByRole('button', { name: 'Scheduled' }).click();
    const late = page.waitForResponse('**/api/study/queue?mode=free**');
    release();
    await late;
    await closeOptions(page);
    await page.getByRole('button', { name: 'Undo last rating' }).click();
    await expect(cardFront(page)).toContainText('Keep my answer');
    await expect(page.locator('.practice-badge')).toHaveCount(0);
  });

  test('a failed Undo during the last card flight does not leave an invisible card', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Still done', back: 'Yes' }]);
    await page.route('**/api/study/undo', (route) => route.fulfill({ status: 500, json: { error: 'Undo failed' } }));
    await page.goto(`/study/${stack.slug}`);
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.keyboard.press('4');
    await page.keyboard.press('z');
    await expect(page.getByText('Undo failed')).toBeVisible();
    await expect(page.getByText('Session complete')).toBeVisible();
  });

  test('Keep Going in all stacks keeps the panel for another try if loading fails', { tag: '@once' }, async ({ page }) => {
    const stack = await makeStack(page, [{ front: 'Finished here', back: 'Yes' }]);
    await makeStack(page, [{ front: 'More to learn', back: 'Yes' }]);
    await page.goto(`/study/${stack.slug}`);
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.keyboard.press('4');
    const more = page.getByRole('button', { name: /due in all stacks/ });
    await page.route('**/api/study/queue**', (route) => route.fulfill({ status: 500, json: { error: 'Try again' } }));
    await more.click();
    await expect(page.getByText('Try again')).toBeVisible();
    await page.unroute('**/api/study/queue**');
    await expect(page.getByText('Session complete')).toBeVisible();
    await more.click();
    await expect(cardFront(page)).toBeVisible();
    await expect(page.locator('.study-head')).not.toHaveAttribute('inert');
  });
});

test('a long hint leaves Show Answer in reach on a small phone', { tag: '@once' }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const stack = await makeStack(page, [{ front: 'Small phone', back: 'Yes', hint: 'Try a different word. '.repeat(22) }]);
  await page.goto(`/study/${stack.slug}`);
  await page.getByRole('button', { name: 'Hint' }).click();
  await page.waitForTimeout(500);
  await expect(page.getByRole('button', { name: 'Show Answer' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText(/^Try a different/)).toBeInViewport();
});

test('cloze cards keep private characters on both sides', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: '\uE000 {{answer\uEFFF}}', cardType: 'cloze' }]);
  await page.goto('/study/' + stack.slug);
  await expect(cardFront(page)).toContainText('\uE000');
  await expect(cardFront(page).locator('.cloze-slot')).toHaveCount(1);
  await page.keyboard.press('Space');
  await expect(cardBack(page)).toContainText('answer\uEFFF');
});

test('leaving Free Practice with Back lets the next review open in scheduled mode', { tag: '@once' }, async ({ page }) => {
  const stack = await makeStack(page, [{ front: 'Back from practice', back: 'Scheduled' }]);
  await page.goto('/');

  await page.getByRole('button', { name: `Free Practice with ${stack.name}` }).click();
  await expect(page.locator('.practice-badge')).toBeVisible();

  await page.goBack();
  await expect(page.locator('.home-title')).toBeVisible();

  await page.getByRole('button', { name: new RegExp(`^Study ${stack.name}`) }).click();
  await expect(cardFront(page)).toContainText('Back from practice');
  await expect(page.locator('.practice-badge')).toHaveCount(0);
});
