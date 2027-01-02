import { motionReduced } from './presence';

/** How far, in pages, a trackpad swipe must go to reach the next page. */
const ENOUGH = 0.12;
/** With no step for this long, a trackpad swipe has ended (ms). */
const PAUSE = 160;

interface SidePagesOptions {
  /** Another page is the one in view: a swipe passed the middle, or `go` was called. */
  onPage: (index: number) => void;
  /** True while the pages move; false when one of them is at rest. */
  onMoving: (moving: boolean) => void;
}

/**
 * Pages side by side in a box that scrolls sideways (CSS scroll snap), one in view.
 * A finger moves them without any code. A trackpad gets its own: it sends many small steps, and
 * the browser can snap back after each of them, so here they move the pages together, and one
 * swipe ends on the next page at most.
 */
export function attachSidePages(box: HTMLElement, start: number, { onPage, onMoving }: SidePagesOptions) {
  let page = start;
  let target: number | null = null;
  let moving = false;
  let rest = 0;
  let width = box.clientWidth;
  /** The pages slide to `page` by themselves, after `go` or a finished swipe. */
  let gliding = false;
  /** How often a slide was started again because something had stopped it. */
  let again = 0;

  const last = () => box.children.length - 1;
  const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
  const show = (index: number) => {
    if (index === page) return;
    page = index;
    onPage(index);
  };
  const move = (on: boolean) => {
    if (moving === on) return;
    moving = on;
    onMoving(on);
  };
  const scrollTo = (index: number, smooth: boolean) =>
    box.scrollTo({ left: index * box.clientWidth, behavior: smooth && !motionReduced() ? 'smooth' : 'instant' });

  function settle() {
    if (swipe && !swipe.done) return;
    // Something stopped the slide on its way, such as a tile that the browser scrolled into view: go on.
    if (target !== null && Math.abs(box.scrollLeft - target * width) > 1 && again < 3) {
      again++;
      scrollTo(target, again < 3);
      return settleSoon();
    }
    again = 0;
    target = null;
    gliding = false;
    move(false);
  }
  const settleSoon = () => {
    window.clearTimeout(rest);
    rest = window.setTimeout(settle, 120);
  };
  function onScroll() {
    // The box has just changed its width, and the pages are not in their new places yet.
    if (box.clientWidth !== width) return;
    move(true);
    if (swipe && !swipe.done) show(clamp(Math.round(swipe.from + moved(swipe)), 0, last()));
    else if (target === null) show(clamp(Math.round(box.scrollLeft / (width || 1)), 0, last()));
    settleSoon();
  }

  /** `start` and `at` are scroll positions: a swipe can start while the pages still slide. */
  let swipe: { from: number; start: number; at: number; step: number; peak: number; done: boolean } | null = null;
  let pause = 0;
  /** How far a swipe has come, in pages. */
  const moved = (s: { start: number; at: number }) => clamp((s.at - s.start) / (width || 1), -1, 1);
  /** Ends a trackpad swipe and a slide where they are. */
  function cancel() {
    window.clearTimeout(pause);
    swipe = null;
    target = null;
    gliding = false;
    box.style.scrollSnapType = '';
  }
  // The finger takes over from a move that is still on its way.
  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') cancel();
  };

  const waitForEnd = () => {
    pause = window.setTimeout(() => {
      swipe = null;
    }, PAUSE);
  };
  function finish() {
    window.clearTimeout(pause);
    if (!swipe) return;
    const way = moved(swipe);
    const to = clamp(swipe.from + (Math.abs(way) > ENOUGH ? Math.sign(way) : 0), 0, last());
    gliding = Math.abs(way) > ENOUGH;
    // Too short so far: the page goes back, and more of the same swipe starts again from where it is.
    if (!gliding) swipe = null;
    else swipe.done = true;
    target = to;
    show(to);
    scrollTo(to, true);
    box.style.scrollSnapType = '';
    settleSoon();
    if (swipe) waitForEnd();
  }
  function onWheel(e: WheelEvent) {
    // Zoom, or up and down: not for the pages.
    if (e.ctrlKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    e.preventDefault();
    const step = e.deltaX * (e.deltaMode === 1 ? 16 : 1);
    const size = Math.abs(step);
    window.clearTimeout(pause);
    if (swipe?.done) {
      // The rest of a finished swipe is its momentum. Only a clear new push starts another one.
      const push = size > 12 && size > swipe.step * 1.5;
      swipe.step = size;
      if (!push) return waitForEnd();
      swipe = null;
    }
    if (!swipe) {
      const at = box.scrollLeft;
      swipe = { from: page, start: gliding ? at : page * width, at, step: 0, peak: 0, done: false };
      target = null;
      gliding = false;
      box.style.scrollSnapType = 'none';
    }
    swipe.at = clamp(swipe.at + step, Math.max(0, swipe.from - 1) * width, Math.min(last(), swipe.from + 1) * width);
    box.scrollTo({ left: swipe.at, behavior: 'instant' });
    swipe.step = size;
    swipe.peak = Math.max(swipe.peak, size);
    // It slows down and has come far enough: end it now, without waiting for the last steps.
    if (size < swipe.peak * 0.4 && Math.abs(moved(swipe)) > ENOUGH) finish();
    else pause = window.setTimeout(finish, PAUSE);
  }

  const resized = new ResizeObserver(() => {
    if (box.clientWidth === width) return;
    width = box.clientWidth;
    cancel();
    scrollTo(page, false);
    settleSoon();
  });
  resized.observe(box);
  box.addEventListener('scroll', onScroll, { passive: true });
  box.addEventListener('pointerdown', onPointerDown);
  box.addEventListener('wheel', onWheel, { passive: false });
  scrollTo(start, false);

  return {
    /** Slides to a page. A long way is cut short: only the page next to it goes by. */
    go(index: number) {
      if (index === page) return;
      const from = page;
      swipe = null;
      window.clearTimeout(pause);
      show(index);
      target = index;
      gliding = true;
      move(true);
      settleSoon();
      if (!motionReduced() && Math.abs(index - from) > 1) {
        box.style.scrollSnapType = 'none';
        scrollTo(index + (from < index ? -1 : 1), false);
      }
      box.style.scrollSnapType = '';
      scrollTo(index, true);
    },
    stop() {
      window.clearTimeout(rest);
      cancel();
      resized.disconnect();
      box.removeEventListener('scroll', onScroll);
      box.removeEventListener('pointerdown', onPointerDown);
      box.removeEventListener('wheel', onWheel);
    },
  };
}
