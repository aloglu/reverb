import type { ScreenName } from '../components/TopBar';

/**
 * Page changes tell the user where a page lives in the map of the app.
 *
 * - Today, Stats and Settings are side by side (the order of their keys):
 *   the pages slide sideways, toward the key that was clicked.
 * - The stack page is one level below Today: it rises from below, and going
 *   back sends it down.
 * - Other changes (Study, Create, Help) keep the app's fade.
 *
 * Every change plays the old page's exit first, then the new page's entry:
 * the two pages never show at the same time.
 */
export interface ScreenMotion {
  /** The class of the leaving page, and how long its exit lasts. */
  exit: string;
  exitMs: number;
  /** The class of the arriving page, and how long its entry lasts. */
  enter: string;
  enterMs: number;
}

/** The order of the side-by-side sections: the order of their keys. */
const SECTIONS: ScreenName[] = ['box', 'stats', 'settings'];

const FADE: ScreenMotion = { exit: 'page-out-fade', exitMs: 160, enter: 'page-in-fade', enterMs: 280 };

export function screenMotion(from: ScreenName, to: ScreenName): ScreenMotion {
  const a = SECTIONS.indexOf(from);
  const b = SECTIONS.indexOf(to);
  if (a >= 0 && b >= 0 && a !== b) {
    // To a key on the right: the old page leaves to the left, the new one comes from the right.
    return b > a
      ? { exit: 'page-out-left', exitMs: 140, enter: 'page-in-right', enterMs: 260 }
      : { exit: 'page-out-right', exitMs: 140, enter: 'page-in-left', enterMs: 260 };
  }
  if (from === 'box' && to === 'index') return { exit: 'page-out-up', exitMs: 140, enter: 'page-in-up', enterMs: 260 };
  if (from === 'index' && to === 'box') return { exit: 'page-out-down', exitMs: 140, enter: 'page-in-down', enterMs: 260 };
  return FADE;
}

/** The entry for the first page after the app opens. */
export const FIRST_ENTRY = FADE;
