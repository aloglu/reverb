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
      silent: 0,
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
        if (u.volume === 0 && u.text.trim() === '') {
          log.silent++;
          return;
        }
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
      silent: number;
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

test('Text to Speech is off by default, lives in its own section, stays one line at 360px, and admin manages key, model, voice and Remove', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  const status = await page.request.get('/api/auth/status');
  expect((await status.json()).user.preferences.textToSpeech).toBe(false);
  await clearServerKey(page);

  // The voice list can need a call to OpenRouter. Study must open without it.
  const stack = await makeStack(page, [{ front: 'Default off card', back: 'Back text' }]);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const slowRoute = /\/api\/speech\/(settings|voices)$/;
  await page.route(slowRoute, async (route) => {
    await wait;
    await route.continue().catch(() => {});
  });
  await page.goto(`/study/${stack.slug}`);
  await expect(cardFront(page)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Listen/ })).toHaveCount(0);
  release();
  await page.unroute(slowRoute);

  await page.goto('/settings');
  // Nothing about Text to Speech stays in Preferences.
  await expect(page.locator('#settings-preferences').getByText('Text to Speech')).toHaveCount(0);

  const section = page.locator('#settings-speech');
  await expect(section).toBeVisible();
  const ttsSwitch = section.getByRole('switch', { name: 'Text to Speech' });
  await expect(ttsSwitch).not.toBeChecked();
  await expect(section.getByText('Card text is sent to OpenRouter.')).not.toBeVisible();
  // While it is off, only the switch shows.
  await expect(section.getByLabel('OpenRouter Key')).toBeHidden();
  await expect(section.getByText('Without a key, each device uses its own voice.')).toBeHidden();
  await ttsSwitch.click();
  await expect(ttsSwitch).toBeChecked();
  await expect(section.getByText('Without a key, each device uses its own voice.')).toBeVisible();
  await expect(section.getByLabel('Model')).toBeHidden();
  await expect(section.getByLabel('Voice')).toBeHidden();

  // Bad key is rejected and not saved.
  const keyInput = section.getByLabel('OpenRouter Key');
  await keyInput.fill('sk-or-bad-key-0000');
  await keyInput.press('Enter');
  await expect(section.getByRole('status')).toContainText('did not accept');
  await expect(section.getByLabel('Model')).toBeHidden();

  // Valid key saves, shows masked tail, reveals Model, Voice and OpenRouter notice.
  await keyInput.fill('sk-or-e2e-valid-4f2a');
  await keyInput.press('Enter');
  await expect(section.getByText('••••4f2a')).toBeVisible();
  await expect(section.getByText('Card text is sent to OpenRouter.')).toBeVisible();
  const modelInput = section.getByLabel('Model');
  await expect(modelInput).toBeVisible();
  await expect(modelInput).toHaveValue('google/gemini-3.8-flash-lite-tts');

  // Model label and input stay on one line at 360px with no overflow.
  await page.setViewportSize({ width: 360, height: 640 });
  const [labelBox, inputBox] = await Promise.all([
    section.locator('#speech-model-name').boundingBox(),
    modelInput.boundingBox(),
  ]);
  expect(Math.abs(labelBox!.y + labelBox!.height / 2 - (inputBox!.y + inputBox!.height / 2))).toBeLessThan(6);
  expect(inputBox!.x).toBeGreaterThan(labelBox!.x + labelBox!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Turning Text to Speech off hides all but the switch.
  await ttsSwitch.click();
  await expect(modelInput).toBeHidden();
  await expect(section.getByText('••••4f2a')).toBeHidden();
  await ttsSwitch.click();
  await expect(modelInput).toBeVisible();
  const voiceSelect = section.getByLabel('Voice');
  await expect(voiceSelect).toBeVisible();
  await expect(voiceSelect).toHaveValue('Kore');

  // Wrong model name shows an error and keeps using the last valid model.
  await modelInput.fill('google/does-not-exist');
  await modelInput.press('Enter');
  await expect(section.locator('#speech-model-error')).toContainText('no speech model with this name');

  // Picking a voice plays a sample.
  await voiceSelect.selectOption('Puck');
  await expect.poll(() =>
    page.evaluate(() => ((window as unknown as { __ttsLog: { played: unknown[] } }).__ttsLog.played.length)),
  ).toBeGreaterThan(0);

  // Model without voices shows disabled "Default"; switching back restores the person's chosen voice ("Puck").
  await modelInput.fill('fish-audio/s3-pro');
  await modelInput.press('Enter');
  await expect(voiceSelect).toBeDisabled();

  await modelInput.fill('google/gemini-3.8-flash-lite-tts');
  await modelInput.press('Enter');
  await expect(voiceSelect).toBeEnabled();
  await expect(voiceSelect).toHaveValue('Puck');

  // Remove asks first. Then it hides Model/Voice and removes OpenRouter notice.
  await section.getByRole('button', { name: 'Remove…' }).click();
  const ask = page.getByRole('dialog', { name: 'Remove OpenRouter Key' });
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  await expect(section.getByText('••••4f2a')).toBeVisible();
  // The popup leaves the page behind it alone. A page that is locked anew flashes on iPhones.
  const page0 = () => page.evaluate(() => [scrollY, getComputedStyle(document.body).position]);
  const still = await page0();
  await section.getByRole('button', { name: 'Remove…' }).click();
  await expect(ask).toHaveAttribute('data-state', 'open');
  expect(await page0()).toEqual(still);
  expect(await section.locator('.reveal-box[data-open="true"]').first().evaluate((el) => getComputedStyle(el).transform)).toBe('none');
  // The page behind the popup stays as it is until the popup is gone. Then it closes with the words it had.
  const frames = await page.evaluate(async () => {
    const out: { popup: boolean; height: number; voice: string; dim: string; seen: boolean }[] = [];
    const box = document.querySelector('#settings-speech')!;
    const voice = box.querySelector('select, [role="combobox"]')!;
    const remove = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] button')).find((b) => b.textContent === 'Remove Key')!;
    remove.click();
    for (const end = performance.now() + 1500; performance.now() < end; ) {
      await new Promise(requestAnimationFrame);
      out.push({
        popup: Boolean(document.querySelector('[role="dialog"]')),
        height: Math.round(box.getBoundingClientRect().height),
        voice: voice.querySelector('.dd-val')!.textContent!,
        dim: getComputedStyle(voice).opacity,
        seen: getComputedStyle(voice).visibility === 'visible',
      });
    }
    return out;
  });
  expect(new Set(frames.filter((f) => f.popup).map((f) => f.height)).size).toBe(1);
  expect(new Set(frames.filter((f) => f.seen).map((f) => f.voice + f.dim)).size).toBe(1);
  expect(new Set(frames.map((f) => f.height)).size, 'the rows close with motion').toBeGreaterThan(4);
  await expect(ask).toHaveCount(0);
  await expect(section.getByLabel('OpenRouter Key')).toBeVisible();
  await expect(section.getByText('Without a key, each device uses its own voice.')).toBeVisible();
  await expect(section.getByText('Card text is sent to OpenRouter.')).not.toBeVisible();
  await expect(voiceSelect).toBeHidden();
  const reset = await page.request.patch('/api/me/preferences', { data: { textToSpeech: false, speechVoice: '' } });
  expect(reset.ok()).toBe(true);
});

test('member sees Text to Speech section without admin controls, picks their own voice with sample, and card URL updates', { tag: '@once' }, async ({ page, browser }) => {
  await page.request.put('/api/speech/key', { data: { apiKey: 'sk-or-e2e-valid-4f2a' } });

  const { url } = (await (await page.request.post('/api/admin/invites')).json()) as { url: string };
  const guest = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: { width: 1280, height: 800 } });
  const gp = await guest.newPage();
  await stubSpeechAPIs(gp);
  const cdp = await guest.newCDPSession(gp);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const memberName = `VoiceMember ${Date.now().toString(36)}`;
  try {
    await gp.goto(url);
    await gp.getByLabel('Display Name').fill(memberName);
    const joined = gp.waitForResponse((r) => r.url().endsWith('/api/stacks') && r.ok());
    await gp.getByRole('button', { name: 'Register Passkey' }).click();
    await joined;

    // Create a card for the member so we can verify card audio URL updates after changing voice.
    const stack = await makeStack(gp, [{ front: 'Hello member', back: 'World' }], 'Member Speech Stack');

    await gp.goto('/settings');
    const section = gp.locator('#settings-speech');
    await expect(section).toBeVisible();
    await expect(gp.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Text to Speech' })).toBeVisible();

    // Member never sees key, key tail, or Model field.
    await expect(section.getByLabel('OpenRouter Key')).toHaveCount(0);
    await expect(section.getByLabel('Model')).toHaveCount(0);
    await expect(section.getByText('4f2a')).toHaveCount(0);

    // Member turns Text to Speech on and picks Aoede -> plays sample.
    const ttsSwitch = section.getByRole('switch', { name: 'Text to Speech' });
    await expect(ttsSwitch).not.toBeChecked();
    await expect(section.getByText('Card text is sent to OpenRouter.')).toBeVisible();
    await expect(section.getByLabel('Voice')).toBeHidden();
    await ttsSwitch.click();
    const voiceSelect = section.getByLabel('Voice');
    await expect(voiceSelect).toBeVisible();
    await expect(voiceSelect).toHaveValue('Kore');

    const sampleUrls: string[] = [];
    gp.on('request', (req) => {
      if (req.url().includes('/api/speech/sample')) sampleUrls.push(req.url());
    });
    await voiceSelect.selectOption('Aoede');
    await expect.poll(() =>
      gp.evaluate(() => ((window as unknown as { __ttsLog: { played: unknown[] } }).__ttsLog.played.length)),
    ).toBeGreaterThan(0);
    expect(sampleUrls.some((u) => u.includes('voice=Aoede') && u.includes('v='))).toBe(true);

    // Go to study, tap speaker, capture card audio URL; change voice to Puck, go back to study -> URL changes.
    const cardUrls: string[] = [];
    gp.on('request', (req) => {
      if (req.url().includes('/api/speech/card/')) cardUrls.push(req.url());
    });
    await gp.goto(`/study/${stack.slug}`);
    await expect(cardFront(gp)).toContainText('Hello member');
    await gp.getByRole('button', { name: /^Listen/ }).click();
    await expect.poll(() => cardUrls.length).toBeGreaterThan(0);
    const firstCardUrl = cardUrls[0];

    await gp.goto('/settings');
    await gp.locator('#settings-speech').getByLabel('Voice').selectOption('Puck');
    await expect.poll(() => sampleUrls.some((u) => u.includes('voice=Puck'))).toBe(true);

    await gp.goto(`/study/${stack.slug}`);
    await expect(cardFront(gp)).toContainText('Hello member');
    await gp.getByRole('button', { name: /^Listen/ }).click();
    await expect.poll(() => cardUrls.length).toBeGreaterThan(1);
    expect(cardUrls.at(-1)).not.toBe(firstCardUrl);

    // A successful HTTP response can still fail when the browser tries to play it.
    await gp.goto('/settings');
    await expect(voiceSelect).toHaveValue('Puck');
    await gp.evaluate(() => {
      HTMLMediaElement.prototype.play = () => Promise.reject(new Error('Playback blocked'));
    });
    await voiceSelect.selectOption('Kore');
    await expect(section.getByText('Could not play sample.')).toBeVisible();
  } finally {
    await guest.close();
    await clearServerKey(page);
    const usersRes = (await (await page.request.get('/api/admin/users')).json()) as { users: { id: string; displayName: string }[] };
    const created = usersRes.users.find((u) => u.displayName === memberName);
    if (created) await page.request.delete(`/api/admin/users/${created.id}`);
  }
});

test('speaker taps for normal speed, holds for 1/4 speed, stops on flip, and falls back for one tap then retries AI', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await setTtsPref(page, true);
  await page.request.put('/api/speech/key', { data: { apiKey: 'sk-or-e2e-valid-7c1d' } });

  try {
    const stack = await makeStack(page, [{ front: 'FAIL_ONCE test phrase', back: 'Answer text' }]);
    await page.goto(`/study/${stack.slug}`);
    await expect(cardFront(page)).toContainText('FAIL_ONCE test phrase');

    const speaker = page.getByRole('button', { name: /^Listen/ });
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

test('desktop: the speaker stays in the header', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Mouse');
  await stubSpeechAPIs(page);
  await setTtsPref(page, true);
  await clearServerKey(page);
  try {
    const stack = await makeStack(page, [{ front: 'Fixed card', back: 'Back' }]);
    await page.goto(`/study/${stack.slug}`);
    // A spot from before, on this computer, does not count.
    await page.evaluate(() => localStorage.setItem('reverb.speakerSpot', '{"side":"left","y":0.5}'));
    await page.reload();
    await expect(cardFront(page)).toBeVisible();
    const speaker = page.getByRole('button', { name: 'Listen. Hold to listen slowly.', exact: true });
    const home = (await speaker.boundingBox())!;
    const stage = (await page.locator('.card-stage').boundingBox())!;
    expect(home.y + home.height).toBeLessThanOrEqual(stage.y);
    await page.mouse.move(home.x + 15, home.y + 15);
    await page.mouse.down();
    await page.mouse.move(stage.x + 20, stage.y + 200, { steps: 8 });
    expect((await speaker.boundingBox())!.x).toBeCloseTo(home.x, 0);
    await page.mouse.up();
    await expect(speaker).not.toHaveClass(/\bout\b/);
  } finally {
    await page.evaluate(() => localStorage.removeItem('reverb.speakerSpot'));
    await setTtsPref(page, false);
  }
});

test('speaker drags to an edge, remembers its spot across reload, and returns home above the card', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'Only phones and tablets can move it');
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

    const speaker = page.getByRole('button', { name: /^Listen/ });
    const homeBox = (await speaker.boundingBox())!;
    const undo = page.getByRole('button', { name: 'Undo last rating' });
    const hint = page.getByRole('button', { name: 'Hint' });
    const widths = async () => {
      const [u, h] = [(await undo.boundingBox())!, (await hint.boundingBox())!];
      return [Math.round(u.width), Math.round(h.width), Math.round(h.x + h.width)];
    };
    const rowBox = (await page.locator('.study-keys').boundingBox())!;
    const rowEnd = Math.round(rowBox.x + rowBox.width);
    // At home: three equal keys, 44px high, and Listen ends the row.
    expect(Math.round(homeBox.height)).toBe(44);
    expect(Math.abs(homeBox.width - (await undo.boundingBox())!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(homeBox.x + homeBox.width - rowEnd)).toBeLessThanOrEqual(1);
    const homeWidths = await widths();

    // Drag to left edge of the card stage.
    const stageBox = (await page.locator('.card-stage').boundingBox())!;
    await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(stageBox.x + 12, stageBox.y + stageBox.height / 2, { steps: 10 });
    await page.mouse.up();

    // Becomes 44px, docked near left edge, and Undo and Hint open up over its place.
    await expect(speaker).toHaveClass(/\bout\b/);
    await expect(page.locator('.study-keys')).not.toHaveClass(/\bwith-listen\b/);
    await expect.poll(async () => (await widths())[2]).toBe(rowEnd);
    const wide = await widths();
    expect(wide[0]).toBeGreaterThan(homeWidths[0]! + 30);
    expect(Math.abs(wide[0]! - wide[1]!)).toBeLessThanOrEqual(1);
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
    await expect(page.locator('.study-keys')).toHaveClass(/\bwith-listen\b/);
    await expect.poll(async () => Math.round((await speaker.boundingBox())!.width)).toBe(Math.round(homeBox.width));
    await expect.poll(widths).toEqual(homeWidths);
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
    // Rate the first card so Undo has something to do on the second.
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.locator('.r-key', { hasText: 'Good' }).click();
    await expect(cardFront(page)).toContainText('Second card');

    const undo = page.getByRole('button', { name: 'Undo last rating' });
    const hint = page.getByRole('button', { name: 'Hint' });
    const speaker = page.getByRole('button', { name: /^Listen/ });
    const more = page.getByRole('button', { name: /^More for / });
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

    // Rate the first card with Easy so Undo and Hint both have something to do on the second card.
    const firstFront = (await cardFront(page).innerText()).trim();
    const expectedHint = firstFront === 'Card one' ? 'Hint two' : 'Hint one';
    const expectedUndoBack = firstFront === 'Card one' ? 'Back one' : 'Back two';
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await page.locator('.r-key', { hasText: 'Easy' }).click();
    await expect(cardFront(page)).toContainText(firstFront === 'Card one' ? 'Card two' : 'Card one');

    const speaker = page.getByRole('button', { name: /^Listen/ });
    const hint = page.getByRole('button', { name: 'Hint' });
    const undo = page.getByRole('button', { name: 'Undo last rating' });
    await expect(hint).toBeEnabled();
    await expect(undo).toBeEnabled();

    // Drag the speaker down to the left edge so Hint opens up over its place.
    const homeBox = (await speaker.boundingBox())!;
    const stageBox = (await page.locator('.card-stage').boundingBox())!;
    await page.mouse.move(homeBox.x + homeBox.width / 2, homeBox.y + homeBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(stageBox.x + 12, stageBox.y + stageBox.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.study-keys')).not.toHaveClass(/\bwith-listen\b/);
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

    const speaker = page.getByRole('button', { name: /^Listen/ });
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

test('quick voice changes finish in order while Study opens without waiting for the save', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await page.request.put('/api/speech/key', { data: { apiKey: 'sk-or-e2e-valid-4f2a' } });
  await page.request.patch('/api/me/preferences', { data: { textToSpeech: true, speechVoice: 'Kore' } });
  const stack = await makeStack(page, [{ front: 'Quick voice', back: 'Answer' }]);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const writes: string[] = [];
  const cards: string[] = [];
  await page.route('**/api/me/preferences', async (route) => {
    const voice = route.request().postDataJSON().speechVoice;
    if (voice) writes.push(voice);
    if (voice === 'Aoede') await wait;
    await route.continue();
  });
  page.on('request', (r) => {
    if (r.url().includes('/api/speech/card/')) cards.push(r.url());
  });
  try {
    await page.goto('/settings');
    const voice = page.locator('#settings-speech').getByLabel('Voice');
    await voice.selectOption('Aoede');
    await expect.poll(() => writes).toEqual(['Aoede']);
    await voice.selectOption('Puck');
    await page.evaluate((slug) => {
      history.pushState(null, '', '/study/' + slug);
      dispatchEvent(new PopStateEvent('popstate'));
    }, stack.slug);
    await expect(cardFront(page)).toContainText('Quick voice');
    const speaker = page.getByRole('button', { name: /^Listen/ });
    await speaker.click();
    expect(writes).toEqual(['Aoede']);
    expect(cards).toHaveLength(0);
    const fresh = page.waitForResponse((r) => r.url().endsWith('/api/speech/status') && r.ok());
    release();
    const status = await (await fresh).json();
    expect(writes).toEqual(['Aoede', 'Puck']);
    expect((await (await page.request.get('/api/speech/settings')).json()).voice).toBe('Puck');
    await speaker.click();
    await expect.poll(() => cards[0]).toContain('?v=' + status.tag + '-');
  } finally {
    release();
    await page.request.patch('/api/me/preferences', { data: { textToSpeech: false, speechVoice: '' } });
    await clearServerKey(page);
  }
});

test('a voice changed on another device costs one tap at most, then the AI voice is back', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await page.request.put('/api/speech/key', { data: { apiKey: 'sk-or-e2e-valid-4f2a' } });
  await page.request.patch('/api/me/preferences', { data: { textToSpeech: true, speechVoice: 'Kore' } });
  const log = () =>
    page.evaluate(() => {
      const l = (window as unknown as { __ttsLog: { spoken: unknown[]; played: unknown[] } }).__ttsLog;
      return [l.spoken.length, l.played.length];
    });
  try {
    const stack = await makeStack(page, [{ front: 'Changed elsewhere', back: 'Answer' }]);
    const first = page.waitForResponse((r) => r.url().endsWith('/api/speech/status') && r.ok());
    await page.goto('/study/' + stack.slug);
    await expect(cardFront(page)).toContainText('Changed elsewhere');
    await first;
    await page.request.patch('/api/me/preferences', { data: { speechVoice: 'Puck' } });

    const speaker = page.getByRole('button', { name: /^Listen/ });
    const fresh = page.waitForResponse((r) => r.url().endsWith('/api/speech/status') && r.ok());
    await speaker.click();
    await expect.poll(log).toEqual([1, 0]);
    await fresh;
    await speaker.click();
    await expect.poll(log).toEqual([1, 1]);
  } finally {
    await page.request.patch('/api/me/preferences', { data: { textToSpeech: false, speechVoice: '' } });
    await clearServerKey(page);
  }
});

test('a recording stays on the device after the app closes, and leaves it at sign-out', { tag: '@once' }, async ({ page }) => {
  await stubSpeechAPIs(page);
  await page.request.put('/api/speech/key', { data: { apiKey: 'sk-or-e2e-valid-4f2a' } });
  await page.request.patch('/api/me/preferences', { data: { textToSpeech: true, speechVoice: 'Kore' } });
  let asked = 0;
  page.on('request', (r) => {
    if (r.url().includes('/api/speech/card/')) asked++;
  });
  const played = () =>
    page.evaluate(() => (window as unknown as { __ttsLog: { played: unknown[] } }).__ttsLog.played.length);
  const kept = () => page.evaluate(async () => (await (await caches.open('reverb-speech-v1')).keys()).length);
  try {
    const stack = await makeStack(page, [{ front: 'Kept recording', back: 'Answer' }]);
    const open = async () => {
      const status = page.waitForResponse((r) => r.url().endsWith('/api/speech/status') && r.ok());
      await page.goto('/study/' + stack.slug);
      await expect(cardFront(page)).toContainText('Kept recording');
      await status;
    };
    const speaker = page.getByRole('button', { name: /^Listen/ });
    await open();
    await speaker.click();
    await expect.poll(played).toBe(1);
    await expect.poll(kept).toBe(1);

    // A fresh page has nothing in memory, as after a force quit. Start from Today, as a person does.
    const status = page.waitForResponse((r) => r.url().endsWith('/api/speech/status') && r.ok());
    await page.goto('/');
    await page.getByRole('button', { name: `Study ${stack.name}` }).click();
    await expect(cardFront(page)).toContainText('Kept recording');
    await status;
    await page.waitForTimeout(300);
    await speaker.click();
    await expect.poll(played).toBe(1);
    // Phones turn a recording down while the device voice runs, so that voice stays out of this tap.
    expect(await page.evaluate(() => (window as unknown as { __ttsLog: { silent: number } }).__ttsLog.silent)).toBe(0);
    expect(asked).toBe(1);

    // The oldest recordings make room for new ones.
    await page.evaluate(async () => {
      const store = await caches.open('reverb-speech-v1');
      for (let i = 0; i < 300; i++) await store.put('/old-' + i, new Response('x'));
    });
    await page.getByRole('button', { name: 'Show Answer' }).click();
    await speaker.click();
    await expect.poll(() => asked).toBe(2);
    await expect.poll(kept).toBe(300);

    // The server ends the session: the recordings go.
    await page.route('**/api/study/review', (route) => route.fulfill({ status: 401, json: { error: 'Not signed in.' } }));
    await page.getByRole('button', { name: /^Good/ }).click();
    await expect.poll(kept).toBe(0);
  } finally {
    await page.request.patch('/api/me/preferences', { data: { textToSpeech: false, speechVoice: '' } });
    await clearServerKey(page);
  }
});

test('returning to sign-in after the session expires removes recordings', { tag: '@once' }, async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Settings/ }).first().waitFor();
  await page.context().clearCookies();
  await page.evaluate(async () => {
    await (await caches.open('reverb-speech-v1')).put('/old-card', new Response('recording'));
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sign In' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => caches.has('reverb-speech-v1'))).toBe(false);
});

test('every control in Settings ends at the right edge of its row, with and without a key', { tag: '@once' }, async ({ page }) => {
  let hasKey = false;
  const short = () =>
    page.evaluate(() => {
      const out: string[] = [];
      for (const row of Array.from(document.querySelectorAll<HTMLElement>('.notification-row'))) {
        const right = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
        const ends = Array.from(row.querySelectorAll('button, input, select, .t-field')).map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0);
        if (!ends.length || row.getBoundingClientRect().height === 0) continue;
        const gap = right - Math.max(...ends.map((r) => r.right));
        if (Math.abs(gap) > 1.5) out.push(`${row.textContent?.trim().slice(0, 30)}: ${Math.round(gap)}px`);
      }
      return out;
    });
  await page.route('**/api/speech/settings', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), hasKey, keyTail: hasKey ? '1234' : '' } });
  });
  await page.request.patch('/api/me/preferences', { data: { textToSpeech: true } });
  try {
    for (const width of [320, 393, 1280]) {
      for (hasKey of [false, true]) {
        await page.setViewportSize({ width, height: 852 });
        await page.goto('/settings');
        await expect(page.locator(hasKey ? '.speech-key-saved' : '#speech-key')).toBeVisible();
        await page.waitForTimeout(600);
        expect(await short(), `${width}px, key saved: ${hasKey}`).toEqual([]);
      }
    }
  } finally {
    await page.request.patch('/api/me/preferences', { data: { textToSpeech: false } });
  }
});
