import { expect, test, type Page } from '@playwright/test';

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
    // The browser's own time for this frame: motions follow it, also when a frame is late.
    const tick = (now: number) => {
      if (!rec.on) return;
      const s: Record<string, unknown> = {};
      for (const sel of sels) s[sel] = sample(sel);
      rec.frames.push({ t: Math.max(0, Math.round(now - t0)), s });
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
  }).then((frames) => {
    // Every recording is also a check: nothing that can be seen changes size or place in one
    // frame. (REVERB_CUT_SURVEY=1 lists the cuts with their frames instead of failing.)
    const found: string[] = [];
    const sels = new Set(frames.flatMap((f) => Object.keys(f.s)));
    for (const sel of sels)
      for (const c of cuts(frames, sel)) {
        const t = Number(/at (\d+)ms/.exec(c)![1]);
        const i = frames.findIndex((f) => f.t === t);
        const ctx = frames.slice(Math.max(0, i - 2), i + 3).map((f) => {
          const b = f.s[sel];
          return b ? `${f.t}:x${b.x.toFixed(1)} y${b.y.toFixed(1)} w${b.w.toFixed(1)} h${b.h.toFixed(1)} op${b.op.toFixed(2)}` : `${f.t}:-`;
        });
        found.push(`${c}\n    ${ctx.join('\n    ')}`);
      }
    if (process.env.REVERB_CUT_SURVEY) found.forEach((c) => console.log(`CUT [${test.info().project.name}] ${test.info().title} :: ${c}`));
    else expect(found, 'nothing that can be seen moves or changes size in one frame').toEqual([]);
    // REVERB_STALL_SURVEY=1 lists every motion that nearly stops in the middle, then moves again.
    // (Not a failure here: some motions still do this. Tests ask for stalls() where it must not happen.)
    if (process.env.REVERB_STALL_SURVEY)
      for (const sel of sels)
        stalls(frames, sel).forEach((c) => {
          console.log(`STALL [${test.info().project.name}] ${test.info().title} :: ${c}`);
          const rows = frames.map((f) => {
            const b = f.s[sel];
            return b ? `${f.t}:x${b.x.toFixed(1)} y${b.y.toFixed(1)} w${b.w.toFixed(1)} h${b.h.toFixed(1)} op${b.op.toFixed(2)}` : `${f.t}:-`;
          });
          console.log(`    ${rows.join('\n    ')}`);
        });
    return frames;
  });
}

const near = (a: number, b: number, d: number) => Math.abs(a - b) <= d;

/** Frames where the element moves or resizes more than `maxPx` in one frame. A skipped frame counts as two (see cuts). */
export function jumps(frames: Frame[], sel: string, maxPx = 24): string[] {
  const out: string[] = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1].s[sel];
    const b = frames[i].s[sel];
    if (!a || !b || a.op < 0.05 || b.op < 0.05) continue;
    const d = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h));
    const ms = frames[i].t - frames[i - 1].t;
    if (d > maxPx * Math.max(1, ms / 17)) out.push(`${sel} jumps ${Math.round(d)}px in ${ms}ms at ${frames[i].t}ms`);
  }
  return out;
}

/**
 * A cut: the element changes size or place by more than `minPx` in one frame
 * while it is still in the frames before and after. A small cut (a few px)
 * passes the jump check above, but the eye sees it.
 */
export function cuts(frames: Frame[], sel: string, minPx = 2): string[] {
  const out: string[] = [];
  const step = (i: number) => {
    const a = frames[i - 1]?.s[sel];
    const b = frames[i]?.s[sel];
    // Only what can be seen: a change while the element is transparent is not a cut.
    if (!a || !b || a.op < 0.05 || b.op < 0.05) return null;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h));
  };
  for (let i = 1; i < frames.length; i++) {
    const d = step(i);
    // A busy machine skips frames: one step is then as long as two or three.
    if (d === null || d <= minPx * Math.max(1, (frames[i].t - frames[i - 1].t) / 17)) continue;
    const before = step(i - 1);
    const after = step(i + 1);
    // If the element just appeared at i - 1 (before === null) or disappears at i + 1 (after === null),
    // it was entering or leaving, not standing still before and after.
    if (before !== null && after !== null && before < 1 && after < 1) out.push(`${sel} cuts ${Math.round(d * 10) / 10}px at ${frames[i].t}ms`);
  }
  return out;
}

/**
 * A motion that nearly stops in the middle, then moves again (a "bump"):
 * two motions in sequence, where the first ends before the second starts.
 * The steps of one smooth motion rise once and fall once. Here a step falls
 * under a third of the largest step before it and of the largest step after
 * it, and both of those are real motion (over 1px a frame, and at least a
 * quarter of the largest step). Only what can be seen counts.
 */
export function stalls(frames: Frame[], sel: string): string[] {
  const out: string[] = [];
  // Each direction on its own: a key that is pressed (y) and then grows (w) makes two motions on purpose.
  for (const k of ['x', 'y', 'w', 'h'] as const) {
    const d: number[] = [];
    const ts: number[] = [];
    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1].s[sel];
      const b = frames[i].s[sel];
      d.push(!a || !b || a.op < 0.05 || b.op < 0.05 ? -1 : Math.abs(a[k] - b[k]));
      ts.push(frames[i].t);
    }
    // Look at each run of frames in which the element can be seen.
    let start = 0;
    for (let end = 0; end <= d.length; end++) {
      if (end < d.length && d[end] >= 0) continue;
      const run = d.slice(start, end);
      const max = Math.max(0, ...run);
      for (let i = 1; i < run.length - 1; i++) {
        const before = Math.max(...run.slice(0, i));
        const after = Math.max(...run.slice(i + 1));
        const real = Math.min(before, after);
        if (real > 1 && real >= max / 4 && run[i] < before / 3 && run[i] < after / 3) {
          out.push(`${sel} ${k} nearly stops at ${ts[start + i]}ms (${run[i].toFixed(1)}px a frame, between ${before.toFixed(1)} and ${after.toFixed(1)})`);
          break;
        }
      }
      start = end + 1;
    }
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

/**
 * The element leaves at once: still well visible, then gone in the next frame.
 * A fade is steepest at its end, so on a slow machine its last step can be large.
 * That is no cut when the fade ran for most of its time: the shortest exit takes 110ms.
 */
export function instantExits(frames: Frame[], sel: string): string[] {
  const out: string[] = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1].s[sel];
    const b = frames[i].s[sel];
    if (!a || a.op <= 0.5 || (b && b.op >= 0.05)) continue;
    // Back to where the fade began.
    let start = i - 1;
    while (start > 0 && (frames[start - 1].s[sel]?.op ?? 0) > frames[start].s[sel]!.op + 0.004) start--;
    const faded = frames[start].s[sel]!.op - a.op;
    if (faded > 0.05 && frames[i].t - frames[start].t >= 60) continue;
    out.push(`${sel} vanishes at once at ${frames[i].t}ms (opacity ${a.op})`);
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
