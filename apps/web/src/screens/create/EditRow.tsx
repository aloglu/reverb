import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { playClick } from '../../lib/sound';
import { canAutoFocus, useHeld } from '../../lib/presence';
import { transitionsEnd } from '../../lib/motion';
import { type AnchoredMenuItem } from '../../components/AnchoredMenu';
import { Reveal } from '../../components/Field';
import { Swap } from '../../components/Swap';
import { fillField, readField } from './cloze';
import { hideSelection } from './CardEditor';
import { Icon } from './icons';
import { mediaUrl, pickImageFile, uploadImage } from './media';
import { pillOut } from './motion';

/** The words and pictures of a card, as a row edits them. */
export interface RowCard {
  front: string;
  back: string;
  hint: string;
  /** The hint line shows (and is saved). Off keeps its words for later. */
  hintOn: boolean;
  frontImageId: string | null;
  backImageId: string | null;
}

type Side = 0 | 1;
const imageKey = (s: Side) => (s === 0 ? 'frontImageId' : 'backImageId');

/** A picture room in a row: it opens, then the picture comes in; the picture leaves, then it closes. */
function PicRoom({ id, loading, side, onTap }: { id: string | null; loading: boolean; side: Side; onTap: (img: HTMLElement, side: Side) => void }) {
  const open = id !== null || loading;
  const shown = useHeld(id, open);
  const state = loading ? 'loading' : shown ? `img:${shown}` : 'none';
  return (
    <div className="ac-pw" data-side={side}>
      <Reveal open={open} className="reveal-even">
        <Swap id={state} className="ac-pw-box">
          {state === 'loading' ? (
            <div className="ac-shim" />
          ) : shown ? (
            <img src={mediaUrl(shown)} alt="" title="Image options" onClick={(e) => onTap(e.currentTarget, side)} />
          ) : null}
        </Swap>
      </Reveal>
    </div>
  );
}

/**
 * One card in a list, changed where it is: the drafts and the cards
 * on a stack page. Tap a line to write in it; the keys (Hide word, Image,
 * Hint, and `keysEnd` at the right) open under the row you are in.
 *
 * Elements with the class `ac-aside` (a checkbox, the X of a draft) never
 * open the row. `asking` replaces the whole key row (a question before a
 * delete), so it fits a phone.
 */
export function EditRow({
  card,
  focused,
  off = false,
  className = '',
  attrs,
  lead,
  trail,
  keysEnd,
  asking,
  fillKey = 0,
  locked = false,
  rowRef,
  onFocusRow,
  onBlurRow,
  update,
  onError,
  openMenu,
  menuOpen,
}: {
  card: RowCard;
  focused: boolean;
  /** Left out (a draft): the lines cannot be changed. */
  off?: boolean;
  className?: string;
  attrs?: Record<string, string>;
  /** Before the lines (a checkbox). */
  lead?: ReactNode;
  /** After the lines (the X of a draft, the due tag of a card). */
  trail?: ReactNode;
  /** Keys at the right end of the key row. */
  keysEnd?: ReactNode;
  /** A question that takes the place of the key row. */
  asking?: ReactNode;
  /** A new value writes `card` into the lines again (for example after a change is undone). */
  fillKey?: number;
  /** Prevent edits while a change is in progress. */
  locked?: boolean;
  rowRef?: RefObject<HTMLDivElement | null>;
  onFocusRow: () => void;
  onBlurRow: () => void;
  update: (patch: Partial<RowCard>) => void;
  onError: (msg: string) => void;
  openMenu: (anchor: HTMLElement, items: AnchoredMenuItem[], byKeyboard: boolean) => void;
  menuOpen: boolean;
}) {
  const ownRow = useRef<HTMLDivElement>(null);
  const row = rowRef ?? ownRow;
  const f = useRef<HTMLDivElement>(null);
  const b = useRef<HTMLDivElement>(null);
  const h = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState<[boolean, boolean]>([false, false]);
  // While an image moves to the other face, keep the destination visually closed
  // until the old slot finishes collapsing; both sides are saved in one update.
  const [movingTo, setMovingTo] = useState<Side | null>(null);
  // A first tap on a row only opens it; a tap on a hidden word then shows the word.
  const ready = useRef(false);
  const d = useRef(card);
  d.current = card;

  // The words are written on first show (and again for a new fillKey); after that
  // the fields belong to the user (React does not redraw them).
  useLayoutEffect(() => {
    if (f.current) fillField(f.current, d.current.front, true);
    if (b.current) fillField(b.current, d.current.back, false);
    if (h.current) fillField(h.current, d.current.hint, false);
  }, [fillKey]);

  useEffect(() => {
    if (!focused) ready.current = false;
  }, [focused]);

  const save = () =>
    update({
      front: f.current ? readField(f.current) : card.front,
      back: b.current ? readField(b.current) : card.back,
      hint: h.current ? readField(h.current) : card.hint,
    });

  const setPic = (side: Side, id: string | null) => {
    setMovingTo((cur) => (cur === side ? null : cur));
    update({ [imageKey(side)]: id } as Partial<RowCard>);
  };
  const addPic = async (side: Side) => {
    const file = await pickImageFile();
    if (!file) return;
    setLoading((l) => (side === 0 ? [true, l[1]] : [l[0], true]));
    try {
      const id = await uploadImage(file);
      playClick(460);
      setPic(side, id);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not add the image');
    } finally {
      setLoading((l) => (side === 0 ? [false, l[1]] : [l[0], false]));
    }
  };
  // Moving: save both sides in one update so the image is never orphaned on the server,
  // while visually letting the picture leave its face first and then enter the other.
  const movePic = async (side: Side) => {
    const id = d.current[imageKey(side)];
    const other: Side = side === 0 ? 1 : 0;
    if (!id) return;
    setMovingTo(other);
    update({ [imageKey(side)]: null, [imageKey(other)]: id } as Partial<RowCard>);
    await transitionsEnd(row.current?.querySelector(`.ac-pw[data-side="${side}"] .reveal-box`) ?? null);
    setMovingTo((cur) => (cur === other ? null : cur));
  };

  const imageKeyMenu = (anchor: HTMLElement, byKeyboard: boolean) => {
    const items: AnchoredMenuItem[] = [];
    if (!card.frontImageId) items.push({ label: 'Add to Front…', icon: <Icon name="upload" />, onSelect: () => void addPic(0) });
    if (!card.backImageId) items.push({ label: 'Add to Back…', icon: <Icon name="upload" />, onSelect: () => void addPic(1) });
    openMenu(anchor, items, byKeyboard);
  };
  const pictureMenu = (img: HTMLElement, side: Side) => {
    const other: Side = side === 0 ? 1 : 0;
    const items: AnchoredMenuItem[] = [{ label: 'Replace Image…', icon: <Icon name="upload" />, onSelect: () => void addPic(side) }];
    if (!card[imageKey(other)]) {
      items.push({ label: `Move to ${other === 1 ? 'Back' : 'Front'}`, icon: <Icon name={side === 0 ? 'down' : 'up'} />, onSelect: () => void movePic(side) });
    }
    items.push({ label: 'Remove Image', icon: <Icon name="trash" />, danger: true, onSelect: () => setPic(side, null) });
    if (!focused && canAutoFocus()) f.current?.focus({ preventScroll: true });
    openMenu(img, items, false);
  };

  const toggleHint = () => {
    const on = !card.hintOn;
    update({ hintOn: on });
    if (canAutoFocus()) {
      if (on) requestAnimationFrame(() => h.current?.focus({ preventScroll: true }));
      else if (document.activeElement === h.current) f.current?.focus({ preventScroll: true });
    }
  };

  const editable = off || locked ? 'false' : undefined;
  const hasHint = card.hintOn && (focused || card.hint.trim() !== '');

  return (
    <div
      ref={row}
      className={`ac-d ${className} ${focused ? 'focus' : ''} ${off ? 'off' : ''}`}
      {...attrs}
      aria-busy={locked || undefined}
      onFocus={(e) => {
        if ((e.target as HTMLElement).closest('.ac-aside')) return;
        if (!off) onFocusRow();
      }}
      onBlur={() =>
        window.setTimeout(() => {
          if (row.current?.contains(document.activeElement) || menuOpen) return;
          onBlurRow();
        }, 0)
      }
      onInput={(e) => {
        if ((e.target as HTMLElement).closest('.ac-fld')) save();
      }}
      onKeyDown={(e) => {
        const t = e.target as HTMLElement;
        if (e.key === 'Enter' && t.classList.contains('ac-fld') && t !== b.current) e.preventDefault();
        if (e.key === 'Escape' && !menuOpen) (document.activeElement as HTMLElement | null)?.blur();
      }}
      // A tap that is not on a line must not take the caret out of the row
      // (that would close the row and open it again). The X never opens a draft.
      onMouseDown={(e) => {
        const t = e.target as HTMLElement;
        if (t.closest('.ac-x, .ac-rowkeys .t-btn, .ac-pw img')) return e.preventDefault();
        if (focused && !t.closest('.ac-fld')) e.preventDefault();
      }}
      onClick={(e) => {
        const t = e.target as HTMLElement;
        if (off || locked || t.closest('.ac-aside')) return;
        const wasReady = ready.current;
        ready.current = true;
        const blank = t.closest('.ac-f .blank');
        if (blank instanceof HTMLElement && wasReady) return void pillOut(blank).then(save);
        if (t.closest('.ac-pw img, .ac-rowkeys')) return;
        if (!t.closest('.ac-fld')) {
          // A tap beside the lines: the caret goes to the end of the nearest line.
          const lines = Array.from(row.current?.querySelectorAll<HTMLElement>('.ac-fld') ?? []).filter((n) => n.getBoundingClientRect().height > 2);
          const dist = (n: HTMLElement) => {
            const r = n.getBoundingClientRect();
            return e.clientY < r.top ? r.top - e.clientY : e.clientY > r.bottom ? e.clientY - r.bottom : 0;
          };
          const near = lines.sort((x, y) => dist(x) - dist(y))[0] ?? f.current;
          if (!near || !canAutoFocus()) return;
          near.focus({ preventScroll: true });
          const range = document.createRange();
          range.selectNodeContents(near);
          range.collapse(false);
          getSelection()?.removeAllRanges();
          getSelection()?.addRange(range);
        }
      }}
    >
      {lead}
      <div className="ac-txt">
        <PicRoom id={movingTo === 0 ? null : card.frontImageId} loading={loading[0]} side={0} onTap={pictureMenu} />
        <div ref={f} className="ac-f ac-fld" contentEditable={editable ?? 'true'} suppressContentEditableWarning data-ph="Front" spellCheck={false} role="textbox" aria-label="Front" />
        <PicRoom id={movingTo === 1 ? null : card.backImageId} loading={loading[1]} side={1} onTap={pictureMenu} />
        <Reveal open={focused || card.back.trim() !== ''} className="reveal-even">
          <div ref={b} className="ac-b ac-fld" contentEditable={editable ?? 'plaintext-only'} suppressContentEditableWarning data-ph="Back" spellCheck={false} role="textbox" aria-label="Back" />
        </Reveal>
        <Reveal open={hasHint} className="reveal-even">
          <div className="ac-m">
            <Icon name="hint" />
            <div ref={h} className="ac-fld" contentEditable={editable ?? 'plaintext-only'} suppressContentEditableWarning data-ph="Hint" role="textbox" aria-label="Hint" />
          </div>
        </Reveal>
      </div>
      {trail}
      <div className="ac-bar">
        <Reveal open={focused} className="reveal-even">
          <div className="ac-rowkeys">
            <Swap id={asking ? 'ask' : 'keys'} layerClassName="ac-rk">
              {asking ?? (
                <>
                  <button
                    type="button"
                    className="t-btn icon-only"
                    aria-label="Hide word"
                    title="Hide word: select a word first"
                    disabled={locked}
                    onClick={() => {
                      if (f.current && hideSelection(f.current)) save();
                    }}
                  >
                    <Icon name="hide" />
                  </button>
                  <button
                    type="button"
                    className="t-btn icon-only"
                    aria-label="Image"
                    title="Image"
                    aria-haspopup="menu"
                    disabled={locked || Boolean(card.frontImageId && card.backImageId)}
                    onClick={(e) => imageKeyMenu(e.currentTarget, e.detail === 0)}
                  >
                    <Icon name="image" />
                  </button>
                  <button type="button" className={`t-btn icon-only ${card.hintOn ? 'active' : ''}`} aria-label="Hint" aria-pressed={card.hintOn} title="Hint" disabled={locked} onClick={toggleHint}>
                    <Icon name="hint" />
                  </button>
                  {keysEnd && (
                    <>
                      <span className="ac-sp" />
                      {keysEnd}
                    </>
                  )}
                </>
              )}
            </Swap>
          </div>
        </Reveal>
      </div>
    </div>
  );
}

/**
 * A row that changes size must never make the page jump.
 * - Growing: if the open row's bottom goes under something fixed at the bottom
 *   of the screen (a dock, the batch bar, the tab bar), the page follows it,
 *   frame by frame, so its keys stay in view.
 * - Shrinking at the end of the page: the browser would pull the page down.
 *   The tail under the list takes that room, and gives it back as you scroll up.
 */
export function useRowFollow(listRef: RefObject<HTMLElement | null>, tailRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const list = listRef.current;
    const t = tailRef.current;
    if (!list || !t) return;
    // A short page is still at least one viewport tall. Its scrollHeight
    // can't tell us how much of the tail fits in otherwise empty space.
    // Only reserve space for scroll that the browser could actually undo.
    const setTail = (height: number) => {
      t.style.height = `${Math.max(0, Math.min(window.scrollY, height))}px`;
    };
    const trimTail = () => {
      const room = document.documentElement.scrollHeight - window.innerHeight - window.scrollY;
      setTail(t.offsetHeight - Math.max(0, room));
    };
    // How low the open row may reach: above what floats over the bottom of the page.
    // The Add Cards dock starts with a soft fade, so a row may reach 4px into it.
    const floor = () => {
      let lim = window.innerHeight;
      for (const [sel, gap] of [['.ac-dock', -4], ['.floating-dock[data-open="true"]', 8], ['.bottom-bar', 8]] as const) {
        document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
          const top = el.getBoundingClientRect().top;
          if (top > 0 && top - gap < lim) lim = top - gap;
        });
      }
      return lim;
    };
    let settling = 0;
    const settle = (row: HTMLElement) => {
      setTail(t.offsetHeight + row.offsetHeight);
      const until = performance.now() + 560;
      settling++;
      const step = () => {
        if (row.isConnected && row.classList.contains('focus')) {
          const r = row.getBoundingClientRect();
          const over = r.bottom - floor();
          const room = r.top - 70;
          if (over > 0) window.scrollBy(0, Math.min(over, Math.max(0, room)));
        }
        if (performance.now() < until) return void requestAnimationFrame(step);
        if (--settling === 0) trimTail();
      };
      requestAnimationFrame(step);
    };
    const onScroll = () => {
      if (t.offsetHeight && !settling) trimTail();
    };
    // Selecting or pausing changes a row's look, not its size. Without this, Select All
    // would make room for every row at once: a long empty end of the page.
    const maySize = (r: MutationRecord, row: HTMLElement) => {
      if (r.attributeName !== 'class' || row.classList.contains('focus')) return true;
      const words = (c: string) => c.split(/\s+/).filter((w) => w && w !== 'sel').join(' ');
      return r.target === row && words(r.oldValue ?? '') !== words(row.className);
    };
    const observer = new MutationObserver((recs) => {
      const rows = new Set<HTMLElement>();
      for (const r of recs) {
        const row = (r.target as HTMLElement).closest?.('.ac-d');
        if (row instanceof HTMLElement && maySize(r, row)) rows.add(row);
      }
      rows.forEach(settle);
    });
    observer.observe(list, { attributes: true, attributeOldValue: true, subtree: true, attributeFilter: ['class', 'data-open'] });
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
    };
  }, [listRef, tailRef]);
}
