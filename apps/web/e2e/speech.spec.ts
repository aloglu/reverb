import { expect, test, type Page } from '@playwright/test';
import { cardFront, makeStack } from './helpers';

/** Stub speechSynthesis and HTMLMediaElement playback so tests run deterministically in headless Chromium. */
async function stubSpeechAPIs(page: Page) {
  await page.addInitScript(() => {
    const spoken: { text: string; lang: string; rate: number }[] = [];
    let synthCanceled = 0;
    let currentUtterance: SpeechSynthesisUtterance | null = null;
    (window as unknown as Record<string, unknown>).__ttsLog = {
      spoken,
      played: [] as { src: string; rate: number; preservesPitch: boolean }[],
      get synthCanceled() {
        return synthCanceled;
      },
      paused: 0,
    };

    class MockUtterance {
      text: string;
      lang = '';
      rate = 1;
      volume = 1;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    (window as unknown as Record<string, unknown>).SpeechSynthesisUtterance = MockUtterance;

    const mockSynth = {
      speaking: false,
      pending: false,
      speak(u: SpeechSynthesisUtterance) {
        if (u.volume === 0 && u.text.trim() === '') return;
        currentUtterance = u;
        this.speaking = true;
        spoken.push({ text: u.text, lang: u.lang, rate: u.rate });
        setTimeout(() => {
          if (currentUtterance === u) u.onstart?.(new Event('start') as SpeechSynthesisEvent);
        }, 10);
      },
      cancel() {
        synthCanceled++;
        this.speaking = false;
        this.pending = false;
        currentUtterance = null;
      },
      getVoices() {
        return [];
      },
    };
    Object.defineProperty(window, 'speechSynthesis', { value: mockSynth, configurable: true });

    const log = (window as unknown as Record<string, unknown>).__ttsLog as {
      played: { src: string; rate: number; preservesPitch: boolean }[];
      paused: number;
    };

    HTMLMediaElement.prototype.play = function () {
      const src = this.src;
      if (src && !src.startsWith('data:audio/wav')) {
        log.played.push({
          src,
          rate: this.playbackRate,
          preservesPitch: Boolean(this.preservesPitch),
        });
      }
      return Promise.resolve();
    };
    const origPause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function () {
      log.paused++;
      try {
        origPause.call(this);
      } catch {
        // Ignore
      }
    };
  });
}

async function setTtsPref(page: Page, enabled: boolean) {
  const res = await page.request.patch('/api/me/preferences', { data: { textToSpeech: enabled } });
  expect(res.ok()).toBe(true);
}

async function clearServerKey(page: Page) {
  await page.request.delete('/api/speech/key');
}

test('Text to Speech is off by default, toggles in Settings, and admin manages key, model, voice and Remove', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await setTtsPref(page, false);
  await clearServerKey(page);

  const stack = await makeStack(page, [{ front: 'Default off card', back: 'Back text' }]);
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toBeVisible();
  await expect(page.getByRole('button', { name: /Read aloud/ })).toHaveCount(0);

  await page.goto('/settings');
  const ttsSwitch = page.getByRole('switch', { name: 'Text to Speech' });
  await expect(ttsSwitch).not.toBeChecked();
  await expect(page.getByText('Card text is sent to OpenRouter.')).toHaveCount(0);

  const section = page.locator('#settings-speech');
  await expect(section).toBeVisible();
  await expect(section.getByText('Without a key, each device uses its own voice.')).toBeVisible();
  await expect(section.getByLabel('Model')).toBeHidden();

  // Bad key is rejected and not saved.
  const keyInput = section.getByLabel('OpenRouter Key');
  await keyInput.fill('sk-or-bad-key-0000');
  await keyInput.press('Enter');
  await expect(section.getByRole('status')).toContainText('did not accept');
  await expect(section.getByLabel('Model')).toBeHidden();

  // Valid key saves, shows masked tail, reveals Model and Voice, and shows Preferences notice.
  await keyInput.fill('sk-or-e2e-valid-4f2a');
  await keyInput.press('Enter');
  await expect(section.getByText('••••4f2a')).toBeVisible();
  await expect(page.getByText('Card text is sent to OpenRouter.')).toBeVisible();
  const modelInput = section.getByLabel('Model');
  await expect(modelInput).toBeVisible();
  await expect(modelInput).toHaveValue('google/gemini-3.8-flash-lite-tts');
  const voiceSelect = section.getByLabel('Voice');
  await expect(voiceSelect).toBeVisible();
  await expect(voiceSelect).toHaveValue('Kore');

  // Wrong model name shows an error and keeps using the last valid model.
  await modelInput.fill('google/does-not-exist');
  await modelInput.press('Enter');
  await expect(section.locator('#speech-model-error')).toContainText('no speech model with this name');

  // Model without voices shows disabled "Default".
  await modelInput.fill('fish-audio/s3-pro');
  await modelInput.press('Enter');
  await expect(voiceSelect).toBeDisabled();

  // Switch back to Google model and pick a voice: triggers sample playback.
  await modelInput.fill('google/gemini-3.8-flash-lite-tts');
  await modelInput.press('Enter');
  await expect(voiceSelect).toBeEnabled();
  await voiceSelect.selectOption('Puck');
  await expect.poll(() =>
    page.evaluate(() => ((window as unknown as { __ttsLog: { played: unknown[] } }).__ttsLog.played.length)),
  ).toBeGreaterThan(0);

  // Remove key hides Model/Voice and removes Preferences notice.
  await section.getByRole('button', { name: 'Remove' }).click();
  await expect(section.getByLabel('OpenRouter Key')).toBeVisible();
  await expect(section.getByText('Without a key, each device uses its own voice.')).toBeVisible();
  await expect(page.getByText('Card text is sent to OpenRouter.')).toHaveCount(0);
});

test('speaker taps for normal speed, holds for 1/4 speed, stops on flip, and falls back for one tap then retries AI', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await setTtsPref(page, true);
  await page.request.put('/api/speech/key', { data: { apiKey: 'sk-or-e2e-valid-7c1d' } });

  try {
    const stack = await makeStack(page, [{ front: 'FAIL_ONCE test phrase', back: 'Answer text' }]);
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toContainText('FAIL_ONCE test phrase');

    const speaker = page.getByRole('button', { name: /Read aloud/ });
    await expect(speaker).toBeVisible();

    // First tap: fake OpenRouter returns 402 once -> falls back to device voice for this tap.
    await speaker.click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __ttsLog: { spoken: { text: string; lang: string; rate: number }[] } }).__ttsLog.spoken),
    ).toEqual([{ text: 'FAIL_ONCE test phrase', lang: 'en-US', rate: 1 }]);

    // Second tap on the same card: tries AI again and succeeds!
    await speaker.click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __ttsLog: { played: { rate: number; preservesPitch: boolean }[] } }).__ttsLog.played.length),
    ).toBe(1);
    const firstAi = await page.evaluate(
      () => (window as unknown as { __ttsLog: { played: { rate: number; preservesPitch: boolean }[] } }).__ttsLog.played[0],
    );
    expect(firstAi.rate).toBe(1);
    expect(firstAi.preservesPitch).toBe(true);

    // Hold 350ms: plays slowly at 0.25x on the same recording while pointer is still down.
    const box = (await speaker.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(420);
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __ttsLog: { played: { rate: number }[] } }).__ttsLog.played.length),
    ).toBe(2);
    await page.mouse.up();
    // Trailing click must NOT trigger a 3rd play.
    await page.waitForTimeout(150);
    const plays = await page.evaluate(
      () => (window as unknown as { __ttsLog: { played: { rate: number; preservesPitch: boolean }[] } }).__ttsLog.played,
    );
    expect(plays.length).toBe(2);
    expect(plays[1].rate).toBe(0.25);
    expect(plays[1].preservesPitch).toBe(true);

    // Flipping stops playback.
    const pausesBefore = await page.evaluate(
      () => (window as unknown as { __ttsLog: { paused: number } }).__ttsLog.paused,
    );
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __ttsLog: { paused: number } }).__ttsLog.paused),
    ).toBeGreaterThan(pausesBefore);
  } finally {
    await setTtsPref(page, false);
    await clearServerKey(page);
  }
});

test('speaker drags to an edge, remembers its spot across reload, and returns home above the card', async ({ page }) => {
  await stubSpeechAPIs(page);
  await setTtsPref(page, true);
  await clearServerKey(page);

  try {
    const stack = await makeStack(page, [
      { front: 'Drag card one', back: 'Back one', hint: 'A helpful hint' },
      { front: 'Drag card two', back: 'Back two', hint: 'Second hint' },
    ]);
    await page.goto(`/study/${stack.slug}`);
    await page.evaluate(() => localStorage.removeItem('reverb.speakerSpot'));
    await page.reload();
    await expect(cardFront(page)).toBeVisible();

    const speaker = page.getByRole('button', { name: /Read aloud/ });
    const homeBox = (await speaker.boundingBox())!;
    expect(Math.round(homeBox.width)).toBe(30);

    // Drag to left edge of the card stage.
    const stageBox = (await page.locator('.card-stage').boundingBox())!;
    await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(stageBox.x + 12, stageBox.y + stageBox.height / 2, { steps: 10 });
    await page.mouse.up();

    // Becomes 44px, docked near left edge, and Hint slides into its place (.speaker-free).
    await expect(speaker).toHaveClass(/\bout\b/);
    await expect(page.locator('.study-keys')).toHaveClass(/\bspeaker-free\b/);
    await expect.poll(async () => Math.round((await speaker.boundingBox())!.width)).toBe(44);
    // Wait for the drop spring animation to finish before measuring the resting position.
    await expect.poll(() => speaker.evaluate((el) => el.getAnimations().length)).toBe(0);

    const dockedBox = (await speaker.boundingBox())!;
    const dockBox = (await page.locator('.study-dock').boundingBox())!;
    expect(dockedBox.y + dockedBox.height).toBeLessThanOrEqual(dockBox.y);

    // Reload remembers the edge spot.
    await page.reload();
    await expect(cardFront(page)).toBeVisible();
    await expect(speaker).toHaveClass(/\bout\b/);
    await expect.poll(async () => Math.abs((await speaker.boundingBox())!.x - dockedBox.x)).toBeLessThan(8);
    const afterReload = (await speaker.boundingBox())!;

    // Drag back above the card to return home.
    await page.mouse.move(afterReload.x + afterReload.width / 2, afterReload.y + afterReload.height / 2);
    await page.mouse.down();
    await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2, { steps: 10 });
    await page.mouse.up();

    await expect(speaker).not.toHaveClass(/\bout\b/);
    await expect(page.locator('.study-keys')).not.toHaveClass(/\bspeaker-free\b/);
    await expect.poll(async () => Math.round((await speaker.boundingBox())!.width)).toBe(30);
  } finally {
    await page.evaluate(() => localStorage.removeItem('reverb.speakerSpot'));
    await setTtsPref(page, false);
  }
});

test('360px phone: More fits with Undo, Hint and speaker all visible', { tag: '@once' }, async ({ page }) => {
  await setTtsPref(page, true);
  await clearServerKey(page);
  try {
    await page.setViewportSize({ width: 360, height: 640 });
    const stack = await makeStack(page, [
      { front: 'First card', back: 'One', hint: 'Hint 1' },
      { front: 'Second card', back: 'Two', hint: 'Hint 2' },
    ]);
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toBeVisible();
    // Rate first card so Undo appears on the second card alongside Hint, speaker, and More.
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.locator('.r-key', { hasText: 'Good' }).click();
    await expect(cardFront(page)).toContainText('Second card');

    const undo = page.getByRole('button', { name: 'Undo last rating' });
    const hint = page.getByRole('button', { name: 'Hint' });
    const speaker = page.getByRole('button', { name: /Read aloud/ });
    const more = page.getByRole('button', { name: 'More', exact: true });
    for (const el of [undo, hint, speaker, more]) await expect(el).toBeVisible();

    const moreBox = (await more.boundingBox())!;
    expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(360);
    // No horizontal page overflow.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  } finally {
    await setTtsPref(page, false);
  }
});

test('moving the speaker to an edge leaves Hint and Undo clickable without force', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await setTtsPref(page, true);
  await clearServerKey(page);
  try {
    await page.setViewportSize({ width: 360, height: 640 });
    const stack = await makeStack(page, [
      { front: 'Card one', back: 'Back one', hint: 'Hint one' },
      { front: 'Card two', back: 'Back two', hint: 'Hint two' },
    ]);
    await page.goto(`/study/${stack.slug}`);
    await page.evaluate(() => localStorage.removeItem('reverb.speakerSpot'));
    await page.reload();
    await expect(cardFront(page)).toBeVisible();

    // Rate the first card with Easy so Undo and Hint are both visible on the second card.
    const firstFront = (await cardFront(page).innerText()).trim();
    const expectedHint = firstFront === 'Card one' ? 'Hint two' : 'Hint one';
    const expectedUndoBack = firstFront === 'Card one' ? 'Back one' : 'Back two';
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.locator('.r-key', { hasText: 'Easy' }).click();
    await expect(cardFront(page)).toContainText(firstFront === 'Card one' ? 'Card two' : 'Card one');

    const speaker = page.getByRole('button', { name: /Read aloud/ });
    const hint = page.getByRole('button', { name: 'Hint' });
    const undo = page.getByRole('button', { name: 'Undo last rating' });
    await expect(hint).toBeVisible();
    await expect(undo).toBeVisible();

    // Drag the speaker down to the left edge so Hint slides over .speaker-home.
    const homeBox = (await speaker.boundingBox())!;
    const stageBox = (await page.locator('.card-stage').boundingBox())!;
    await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(stageBox.x + 12, stageBox.y + stageBox.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.study-keys')).toHaveClass(/\bspeaker-free\b/);
    await page.waitForTimeout(380);

    // Real click on Hint (no force) opens the hint box.
    await hint.click();
    await expect(page.getByText(expectedHint)).toBeVisible();

    // Real click on Undo (no force) brings back the first card.
    await undo.click();
    await expect(page.locator('.card-back')).toContainText(expectedUndoBack);
  } finally {
    await page.evaluate(() => localStorage.removeItem('reverb.speakerSpot'));
    await setTtsPref(page, false);
  }
});

test('clicking the speaker with a mouse does not trap Space; keyboard focus still triggers Space', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Mouse + keyboard interaction');
  await stubSpeechAPIs(page);
  await setTtsPref(page, true);
  await clearServerKey(page);
  try {
    const stack = await makeStack(page, [{ front: 'Mouse focus card', back: 'Flipped answer' }]);
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toContainText('Mouse focus card');

    const speaker = page.getByRole('button', { name: /Read aloud/ });
    await speaker.click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __ttsLog: { spoken: unknown[] } }).__ttsLog.spoken.length),
    ).toBe(1);
    await expect(speaker).not.toBeFocused();

    // Pressing Space after clicking the speaker flips the card rather than replaying speech.
    await page.keyboard.press('Space');
    await expect(page.locator('.card-flipper.flipped')).toBeVisible();
    await page.waitForTimeout(100);
    expect(
      await page.evaluate(() => (window as unknown as { __ttsLog: { spoken: unknown[] } }).__ttsLog.spoken.length),
    ).toBe(1);

    // Explicitly focusing the speaker with the keyboard lets Space read aloud without flipping.
    await speaker.focus();
    await expect(speaker).toBeFocused();
    await page.keyboard.press('Space');
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __ttsLog: { spoken: { text: string }[] } }).__ttsLog.spoken.length),
    ).toBe(2);
    await expect(page.locator('.card-flipper.flipped')).toBeVisible();
  } finally {
    await setTtsPref(page, false);
  }
});
