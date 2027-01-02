import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, type Page } from '@playwright/test';

/** The secret of the test server (playwright.config.ts). */
export const SERVER_SECRET = 'e2e-only-secret-0123456789abcdef0123456789abcdef';

export interface NewCard {
  front: string;
  back?: string;
  hint?: string;
  cardType?: 'basic' | 'cloze';
}

export interface ServerCard {
  id: string;
  front: string;
  back: string;
  due: number;
  isDue: boolean;
  suspended: boolean;
}

/** The More menu of the study page. */
export async function studyMenu(page: Page, item: 'Edit Card' | 'Study Options') {
  await page.getByRole('button', { name: /^More for / }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

let counter = 0;

/** Make a stack with cards through the API. Every test gets its own stack. */
export async function makeStack(page: Page, cards: NewCard[], name?: string) {
  const stackName = name ?? `Study ${Date.now().toString(36)}-${++counter}`;
  const res = await page.request.post('/api/stacks', { data: { name: stackName } });
  expect(res.ok()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  // Create in reverse, so the first card in the list is the oldest (shown first).
  for (const card of [...cards].reverse()) {
    const r = await page.request.post('/api/cards', { data: { stackId: id, back: '', ...card } });
    expect(r.ok(), await r.text()).toBe(true);
  }
  const list = (await (await page.request.get('/api/stacks')).json()) as { stacks: { id: string; slug: string }[] };
  const slug = list.stacks.find((s) => s.id === id)!.slug;
  return { id, slug, name: stackName };
}

/** The card was learned, and then forgotten `lapses` times. By answers alone this takes weeks. */
export function forgotten(cardId: string, lapses: number) {
  const db = new DatabaseSync(path.join(process.env.E2E_DATA_DIR!, 'reverb.db'));
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    db.prepare('UPDATE cards SET state = 2, stability = 2, difficulty = 9, reps = 30, lapses = ?, scheduled_days = 2, last_review = ?, due = ? WHERE id = ?').run(
      lapses, Date.now() - 3 * 86_400_000, Date.now() - 86_400_000, cardId);
  } finally {
    db.close();
  }
}

export async function serverCards(page: Page, stackId: string): Promise<ServerCard[]> {
  const res = await page.request.get(`/api/cards?stackId=${encodeURIComponent(stackId)}`);
  return ((await res.json()) as { cards: ServerCard[] }).cards;
}

export async function serverCard(page: Page, stackId: string, front: string): Promise<ServerCard> {
  const card = (await serverCards(page, stackId)).find((c) => c.front === front);
  if (!card) throw new Error(`No card "${front}"`);
  return card;
}

/** The face of the card that is on top of the study stack. */
export function cardFront(page: Page) {
  return page.locator('.card-front');
}

export function cardBack(page: Page) {
  return page.locator('.card-back');
}

export function ratingKey(page: Page, label: 'Again' | 'Hard' | 'Good' | 'Easy') {
  return page.locator('.r-key', { hasText: label });
}

/** Opens a popup of Settings from the row that names it: Passkeys or Members. */
export async function openList(page: Page, name: 'Passkeys' | 'Members') {
  await page
    .locator(name === 'Passkeys' ? '#settings-account' : '#settings-members')
    .locator('div:has(> button[aria-haspopup="dialog"])')
    .filter({ hasText: name })
    .getByRole('button', { name: 'Open' })
    .click();
  const dialog = page.getByRole('dialog', { name });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openOptions(page: Page) {
  await studyMenu(page, 'Study Options');
  await expect(page.locator('.sheet-backdrop')).toBeVisible();
}

export async function closeOptions(page: Page) {
  await page.locator('.sheet-backdrop').getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('.sheet-backdrop')).toHaveCount(0);
}
