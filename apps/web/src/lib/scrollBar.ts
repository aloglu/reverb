import { motionReduced } from './presence';

/**
 * Our scroll bar for a list that scrolls (the list inside a dropdown).
 * It shows when the list gets its size (so you see that it scrolls) and while
 * you scroll, then fades. With a mouse it widens under the pointer; you can
 * drag it, or click its track to move one page. The list fades at an edge
 * that has more items behind it.
 *
 * `list`: the element that scrolls. `bar`: an element with one child, the thumb.
 * Returns a function that removes every listener.
 */
export function attachScrollBar(list: HTMLElement, bar: HTMLElement): () => void {
  const thumb = bar.firstElementChild as HTMLElement | null;
  if (!thumb) return () => undefined;
  let idle = 0;
  let drag: { y: number; t: number } | null = null;
  let hover = false;
  const PAD = 12;

  const fit = (): boolean => {
    const H = list.scrollHeight;
    const h = list.clientHeight;
    const t = list.scrollTop;
    list.classList.toggle('up', t > 1);
    list.classList.toggle('down', t < H - h - 1);
    if (!h || H <= h + 1) {
      bar.hidden = true;
      return false;
    }
    bar.hidden = false;
    const len = h - PAD;
    const size = Math.max(32, (len * h) / H);
    bar.style.height = `${len}px`;
    thumb.style.height = `${size}px`;
    thumb.style.transform = `translateY(${((len - size) * t) / (H - h)}px)`;
    return true;
  };
  const wake = (ms = 1000) => {
    bar.classList.add('on');
    window.clearTimeout(idle);
    idle = window.setTimeout(() => {
      if (!hover && !drag) bar.classList.remove('on');
    }, ms);
  };

  const onScroll = () => {
    fit();
    wake();
  };
  const onMove = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    hover = true;
    wake();
  };
  const onLeave = () => {
    hover = false;
    wake(400);
  };
  const onThumbDown = (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    thumb.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, t: list.scrollTop };
    bar.classList.add('drag');
  };
  const onThumbMove = (e: PointerEvent) => {
    if (!drag) return;
    const H = list.scrollHeight;
    const h = list.clientHeight;
    list.scrollTop = drag.t + ((e.clientY - drag.y) * (H - h)) / (h - PAD - thumb.offsetHeight);
  };
  const onThumbUp = (e: PointerEvent) => {
    if (!drag) return;
    e.stopPropagation();
    drag = null;
    bar.classList.remove('drag');
    wake();
  };
  // A click on the thumb must not reach the option under it.
  const stop = (e: Event) => e.stopPropagation();
  // The mouse wheel over the bar scrolls the list too.
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    list.scrollBy(0, e.deltaY);
  };
  // A click on the empty track moves one page.
  const onTrackDown = (e: PointerEvent) => {
    if (e.target !== bar) return;
    e.preventDefault();
    e.stopPropagation();
    const r = thumb.getBoundingClientRect();
    list.scrollBy({ top: (e.clientY < r.top ? -1 : 1) * list.clientHeight * 0.85, behavior: motionReduced() ? 'auto' : 'smooth' });
  };

  list.addEventListener('scroll', onScroll, { passive: true });
  list.addEventListener('pointermove', onMove);
  list.addEventListener('pointerleave', onLeave);
  thumb.addEventListener('pointerdown', onThumbDown);
  thumb.addEventListener('pointermove', onThumbMove);
  thumb.addEventListener('pointerup', onThumbUp);
  thumb.addEventListener('pointercancel', onThumbUp);
  thumb.addEventListener('click', stop);
  bar.addEventListener('wheel', onWheel, { passive: false });
  bar.addEventListener('pointerdown', onTrackDown);
  // The list gets its size when it opens: show the bar then.
  const ro = new ResizeObserver(() => {
    if (list.clientHeight && fit()) wake(1400);
  });
  ro.observe(list);

  return () => {
    window.clearTimeout(idle);
    ro.disconnect();
    list.removeEventListener('scroll', onScroll);
    list.removeEventListener('pointermove', onMove);
    list.removeEventListener('pointerleave', onLeave);
    thumb.removeEventListener('pointerdown', onThumbDown);
    thumb.removeEventListener('pointermove', onThumbMove);
    thumb.removeEventListener('pointerup', onThumbUp);
    thumb.removeEventListener('pointercancel', onThumbUp);
    thumb.removeEventListener('click', stop);
    bar.removeEventListener('wheel', onWheel);
    bar.removeEventListener('pointerdown', onTrackDown);
  };
}
