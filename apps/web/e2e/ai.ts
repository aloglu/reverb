import { expect, type Page } from '@playwright/test';

/** What the "model" writes for the next request (e2e/fake-ai.mjs). */
export interface FakeAnswer {
  cards: { cardType: string; front: string; back: string; hint?: string; replaces?: number | null }[];
  /** For a change: the numbers of the drafts to take out. */
  remove?: number[];
  suggestedStackName?: string | null;
  /** The time that it takes for one card. */
  gapMs?: number;
  /** Refuse the request with this HTTP status and message. */
  status?: number;
  error?: string;
  /** Break off after so many cards (the model's output limit). */
  stopAfter?: number;
}

const control = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3131) + 1000}/`;

export async function modelWrites(page: Page, answer: FakeAnswer) {
  expect((await page.request.post(control, { data: answer })).ok()).toBe(true);
}
/** The words of the last request to the model. */
export async function modelGot(page: Page): Promise<string> {
  return ((await (await page.request.get(control)).json()) as { last: string }).last;
}

/** Draft with an own key, and start with an empty board. */
export async function aiOn(page: Page) {
  // Saving the key tests it: the "model" of the test before may still refuse everything.
  await modelWrites(page, { cards: [] });
  const res = await page.request.put('/api/ai/config', { data: { aiAccessMode: 'byok', provider: 'openrouter', model: 'fake', apiKey: 'sk-or-e2e-only' } });
  expect(res.ok(), await res.text()).toBe(true);
  await page.request.delete('/api/ai/drafts');
}
export async function aiOff(page: Page) {
  await page.request.delete('/api/ai/drafts');
  await page.request.put('/api/ai/config', { data: { aiAccessMode: 'off' } });
}
export const boardOf = async (page: Page) =>
  (await (await page.request.get('/api/ai/drafts')).json()) as { task: string | null; notes: string; drafts: { id: string; front: string; back: string; off: boolean }[] };
