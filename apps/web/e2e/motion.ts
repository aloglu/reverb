import type { Page } from '@playwright/test';

/**
 * A frame recorder for motion checks. On each animation frame it samples the
 * elements that match each selector: position, size, opacity (with the
 * opacity of all ancestors) and text. The checks below find the motion faults
 * that the user does not want: jumps, instant entries, instant exits, and
 * gaps where nothing shows during a swap.
 */
export interface Sample {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Opacity on screen: the element's opacity times its ancestors'. */
  op: number;
  text: string;
}
export interface Frame {
  t: number;
  s: Record<string, Sample | null>;
}

function install(sels: string[]) {
    const w = window as unknown as { __rec?: { frames: unknown[]; on: boolean } };
    // Each recording has its own loop: stop any earlier one.
    if (w.__rec) w.__rec.on = false;
    const rec = { frames: [] as unknown[], on: true };
    w.__rec = rec;
    const t0 = performance.now();
    // With several matches (a crossfade), the sample is the most visible one.
    const sample = (sel: string) => {
      let best: { x: number; y: number; w: number; h: number; op: number; text: string } | null = null;
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
        if (el.getClientRects().length === 0) continue;
        const r = el.getBoundingClientRect();
        let op = 1;
        for (let n: HTMLElement | null = el; n; n = n.parentElement) {
          const cs = getComputedStyle(n);
          op *= Number(cs.opacity);
          if (cs.visibility === 'hidden') op = 0;
        }
        op = Math.round(op * 1000) / 1000;
        if (!best || op > best.op) best = { x: r.x, y: r.y, w: r.width, h: r.height, op, text: (el.textContent ?? '').trim().slice(0, 40) };
      }
      return best;
    };
    const tick = () => {
      if (!rec.on) return;
      const s: Record<string, unknown> = {};
      for (const sel of sels) s[sel] = sample(sel);
      rec.frames.push({ t: Math.round(performance.now() - t0), s });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
}

export async function startRecording(page: Page, selectors: string[]) {
  await page.evaluate(install, selectors);
}

/** Records from the very start of the next page load (and of each later load). */
export async function recordFromLoad(page: Page, selectors: string[]) {
  await page.addInitScript(install, selectors);
}

export async function stopRecording(page: Page): Promise<Frame[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __rec: { frames: Frame[]; on: boolean } };
    w.__rec.on = false;
    return w.__rec.frames;
  });
}

const near = (a: number, b: number, d: number) => Math.abs(a - b) <= d;

/** Frames where the element moves or resizes more than `maxPx` in one frame. */
export function jumps(frames: Frame[], sel: string, maxPx = 24): string[] {
  const out: string[] = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1].s[sel];
    const b = frames[i].s[sel];
    if (!a || !b || a.op < 0.05 || b.op < 0.05) continue;
    const d = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h));
    if (d > maxPx) out.push(`${sel} jumps ${Math.round(d)}px at ${frames[i].t}ms`);
  }
  return out;
}

/** The element appears at once: absent or invisible, then fully visible and still in the next frame. */
export function instantEntries(frames: Frame[], sel: string): string[] {
  const out: string[] = [];
  for (let i = 1; i < frames.length - 1; i++) {
    const a = frames[i - 1].s[sel];
    const b = frames[i].s[sel];
    const c = frames[i + 1].s[sel];
    const wasGone = !a || a.op < 0.05;
    if (!wasGone || !b || !c) continue;
    const still = near(b.x, c.x, 0.5) && near(b.y, c.y, 0.5) && near(b.w, c.w, 0.5) && near(b.h, c.h, 0.5) && near(b.op, c.op, 0.02);
    if (b.op > 0.9 && still) out.push(`${sel} appears at once at ${frames[i].t}ms`);
  }
  return out;
}

/** The element leaves at once: fully visible, then gone in the next frame. */
export function instantExits(frames: Frame[], sel: string): string[] {
  const out: string[] = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1].s[sel];
    const b = frames[i].s[sel];
    if (a && a.op > 0.5 && (!b || b.op < 0.05)) out.push(`${sel} vanishes at once at ${frames[i].t}ms (opacity ${a.op})`);
  }
  return out;
}

/**
 * During a swap from `from` to `to`: frames where neither shows well, after
 * the swap starts and before it ends. A visible gap reads as a flicker.
 */
export function swapGaps(frames: Frame[], from: string, to: string, minOp = 0.5): string[] {
  const start = frames.findIndex((f) => f.s[from] && f.s[from]!.op > 0.9);
  if (start < 0) return [`${from} never shows`];
  const end = frames.findIndex((f, i) => i > start && f.s[to] && f.s[to]!.op > 0.9);
  if (end < 0) return [`${to} never shows`];
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    const op = Math.max(frames[i].s[from]?.op ?? 0, frames[i].s[to]?.op ?? 0);
    if (op < minOp) out.push(`gap at ${frames[i].t}ms (best opacity ${op})`);
  }
  return out;
}

/** A short text log of one selector, every `step` frames, to read by eye. */
export function trace(frames: Frame[], sel: string, step = 2): string {
  return frames
    .filter((_, i) => i % step === 0)
    .map((f) => {
      const s = f.s[sel];
      return s ? `${f.t}:${Math.round(s.x)},${Math.round(s.y)} ${Math.round(s.w)}x${Math.round(s.h)} o${s.op}${s.text ? ` "${s.text.slice(0, 14)}"` : ''}` : `${f.t}:-`;
    })
    .join(' | ');
}
