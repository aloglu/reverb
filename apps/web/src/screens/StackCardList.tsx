import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, type CardItem } from '../lib/api';
import { playClick } from '../lib/sound';
import { AnchoredMenu, type AnchoredMenuItem } from '../components/AnchoredMenu';
import { LABEL, Swap } from '../components/Swap';
import { EditRow, useRowFollow, type RowCard } from './create/EditRow';
import { Icon } from './create/icons';

/** Row saves that have not ended yet, from every row on the page. */
const pendingSaves = new Set<Promise<void>>();
/** For each row on the page: send its waiting change now (an edit in its short pause). */
const flushers = new Set<() => void>();

/**
 * Wait until the open row has saved. A row leaves (and saves) one moment
 * after it loses focus, so this waits that moment first. For a batch action:
 * it must not run before the change that the row still sends.
 */
export async function rowSavesDone(): Promise<void> {
  await new Promise((r) => window.setTimeout(r, 0));
  // A row that did not leave (its image menu was open) still has a change in its pause.
  for (const flush of flushers) flush();
  await Promise.all([...pendingSaves]);
}

const toRow = (c: CardItem): RowCard => ({
  front: c.front,
  back: c.back,
  hint: c.hint,
  hintOn: c.hint !== '',
  frontImageId: c.frontImageId,
  backImageId: c.backImageId,
});
const frontOk = (r: RowCard) => r.front.trim() !== '' || r.frontImageId !== null;
function sameRow(a: RowCard, b: RowCard): boolean {
  return (
    a.front.trim() === b.front.trim() &&
    a.back.trim() === b.back.trim() &&
    (a.hintOn ? a.hint.trim() : '') === (b.hintOn ? b.hint.trim() : '') &&
    a.frontImageId === b.frontImageId &&
    a.backImageId === b.backImageId
  );
}
function sameCardData(a: RowCard, b: RowCard): boolean {
  return (
    a.front === b.front &&
    a.back === b.back &&
    a.hint === b.hint &&
    a.frontImageId === b.frontImageId &&
    a.backImageId === b.backImageId
  );
}
/** How long a change waits for more typing before it saves. Leaving the row saves at once. */
const SAVE_AFTER_MS = 700;

export type CardPatch = Partial<Pick<CardItem, 'front' | 'back' | 'hint' | 'frontImageId' | 'backImageId' | 'suspended'>>;

/**
 * One card on the stack page, edited in place.
 * It saves on its own: a short pause in typing, a new picture, or leaving the
 * row. A front left empty is not saved: the old front comes back.
 */
function CardRow({
  card,
  checked,
  focused,
  onToggle,
  onFocusRow,
  onBlurRow,
  openMenu,
  menuOpen,
  onSaved,
  onPause,
  onDelete,
  onToast,
}: {
  card: CardItem;
  checked: boolean;
  focused: boolean;
  onToggle: () => void;
  onFocusRow: () => void;
  onBlurRow: () => void;
  openMenu: (anchor: HTMLElement, items: AnchoredMenuItem[], byKeyboard: boolean) => void;
  menuOpen: boolean;
  onSaved: (patch: CardPatch) => void;
  onPause: () => void;
  onDelete: () => Promise<boolean>;
  onToast: (msg: string) => void;
}) {
  const [edit, setEdit] = useState(() => toRow(card));
  const editRef = useRef(edit);
  // What the server has: only the differences are sent.
  const saved = useRef(toRow(card));
  const [fillKey, setFillKey] = useState(0);
  const [savingCount, setSavingCount] = useState(0);
  const mounted = useRef(true);

  const [flash, setFlash] = useState(false);
  const timer = useRef<number | null>(null);
  const flashTimer = useRef<number | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Set when the card is being deleted: nothing more is saved.
  const gone = useRef(false);

  const send = async () => {
    if (gone.current) return;
    const e = editRef.current;
    const s = saved.current;
    const body: CardPatch = {};
    if (frontOk(e)) {
      if (e.front.trim() !== s.front.trim()) body.front = e.front.trim();
      if (e.frontImageId !== s.frontImageId) body.frontImageId = e.frontImageId;
    }
    if (e.back.trim() !== s.back.trim()) body.back = e.back.trim();
    const hint = e.hintOn ? e.hint.trim() : '';
    if (hint !== s.hint.trim()) body.hint = hint;
    if (e.backImageId !== s.backImageId) body.backImageId = e.backImageId;
    if (Object.keys(body).length === 0) return;
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(card.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      const nextSaved = { ...s, ...body } as RowCard;
      nextSaved.hintOn = nextSaved.hint !== '';
      saved.current = nextSaved;
      onSaved(body);
      if (!mounted.current) return;
      setFlash(true);
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlash(false), 1400);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the card');
    }
  };
  const saveNow = () => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
    setSavingCount((n) => n + 1);
    const p = (queue.current = queue.current.then(send));
    pendingSaves.add(p);
    void p.finally(() => {
      pendingSaves.delete(p);
      if (mounted.current) setSavingCount((n) => n - 1);
    });
  };
  const saveSoon = () => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(saveNow, SAVE_AFTER_MS);
  };

  const update = (patch: Partial<RowCard>) => {
    const next = { ...editRef.current, ...patch };
    editRef.current = next;
    setEdit(next);
    if ('frontImageId' in patch || 'backImageId' in patch) saveNow();
    else saveSoon();
  };

  // Leaving the page saves what is not saved yet. A batch action does too (rowSavesDone).
  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;
  useEffect(() => {
    mounted.current = true;
    const flush = () => {
      if (timer.current) saveRef.current();
    };
    flushers.add(flush);
    return () => {
      mounted.current = false;
      flushers.delete(flush);
      flush();
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
    };
  }, []);

  // Show outside edits once this row is idle and has no unsaved or failed local edit.
  useEffect(() => {
    if (focused || menuOpen || savingCount > 0 || timer.current !== null) return;
    if (!sameRow(editRef.current, saved.current)) return;
    const incoming = toRow(card);
    if (sameCardData(incoming, saved.current)) return;
    saved.current = incoming;
    editRef.current = incoming;
    setEdit(incoming);
    setFillKey((k) => k + 1);
  }, [card.front, card.back, card.hint, card.frontImageId, card.backImageId, focused, menuOpen, savingCount]);

  const leave = () => {

    let e = editRef.current;
    // A hint switched on but left empty switches off again.
    if (e.hintOn && e.hint.trim() === '') e = { ...e, hintOn: false };
    if (!frontOk(e)) {
      e = { ...e, front: saved.current.front, frontImageId: saved.current.frontImageId };
      setFillKey((k) => k + 1);
      onToast('The front was empty, so the card kept its old front.');
    }
    editRef.current = e;
    setEdit(e);
    saveNow();
    onBlurRow();
  };

  const tag = card.suspended ? 'paused' : card.dueLabel;

  return (
    <EditRow
      card={edit}
      focused={focused}
      className={`ix-row ${checked ? 'sel' : ''}`}
      attrs={{ 'data-card': card.id }}
      fillKey={fillKey}
      onFocusRow={onFocusRow}
      onBlurRow={leave}
      update={update}
      onError={onToast}
      openMenu={openMenu}
      menuOpen={menuOpen}
      lead={
        <label className="t-check-hit ac-aside ix-check">
          <input type="checkbox" className="t-check" checked={checked} aria-label={`Select ${card.front || 'card'}`} onChange={onToggle} />
        </label>
      }
      trail={
        <div className="ix-tags">
          {card.isLeech && (
            <span className="ix-leech" title="Forgotten 8 or more times. Rewrite it or pause it.">
              leech
            </span>
          )}
          <Swap
            as="span"
            id={flash ? 'saved' : tag}
            motion={() => LABEL}
            size="width"
            className={`ix-tag ${!flash && card.isDue && !card.suspended ? 'due' : ''}`}
          >
            {flash ? (
              <span className="ix-saved">
                <Icon name="check" />
                Saved
              </span>
            ) : (
              tag
            )}
          </Swap>
        </div>
      }
      keysEnd={
        <>
          <button
            type="button"
            className={`t-btn icon-only ${card.suspended ? 'active' : ''}`}
            aria-label="Pause card"
            aria-pressed={card.suspended}
            title={card.suspended ? 'Paused: tap to resume' : 'Pause card'}
            onClick={onPause}
          >
            <Icon name="pause" />
          </button>
          <button
            type="button"
            className="t-btn icon-only ix-del"
            aria-label="Delete card"
            title="Delete card"
            onClick={async () => {
              if (gone.current) return;
              saveNow();
              await queue.current;
              if (gone.current) return;
              gone.current = true;
              if (!(await onDelete())) gone.current = false;
            }}
          >
            <Icon name="trash" />
          </button>
        </>
      }
    />
  );
}

/** Rows added at a time. Each row is a small editor, so thousands at once make the page slow. */
const ROWS_STEP = 60;
/** How far below the screen the next rows are made, so scrolling never reaches an empty end. */
const ROWS_AHEAD_PX = 1600;
/** Rows shown for each stack: coming back to a stack finds the page as long as it was left. */
const rowsShown = new Map<string, number>();

/** The number of rows to show, and the block that adds more when it comes near the screen. */
function useGrowingList(key: string, total: number) {
  const [limit, setLimit] = useState(() => rowsShown.get(key) ?? ROWS_STEP);
  const end = useRef<HTMLDivElement>(null);
  const more = limit < total;
  useEffect(() => {
    rowsShown.set(key, limit);
    if (!more || !end.current) return;
    // A new observer after each step reports at once, so it also fills a tall screen.
    const seen = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setLimit((n) => n + ROWS_STEP), {
      rootMargin: `0px 0px ${ROWS_AHEAD_PX}px 0px`,
    });
    seen.observe(end.current);
    return () => seen.disconnect();
  }, [key, limit, more]);
  return { limit, more, end };
}

/**
 * The cards of a stack. Each card is changed where it is; the checkbox only
 * selects. Cards that leave (deleted, moved) fade, then their room closes;
 * cards that come back open their room, then fade in.
 */
export function StackCardList({
  stackId,
  cards,
  selected,
  leaving,
  arriving,
  onToggle,
  onSaved,
  onPause,
  onDelete,
  onToast,
  tailRef,
}: {
  stackId: string;
  cards: CardItem[];
  selected: Record<string, boolean>;
  leaving: Set<string>;
  arriving: Set<string>;
  onToggle: (id: string) => void;
  onSaved: (id: string, patch: CardPatch) => void;
  onPause: (card: CardItem) => void;
  /** How often a card got other words from outside its row: the row then starts again with them. */
  onDelete: (id: string) => Promise<boolean>;
  onToast: (msg: string) => void;
  /** An empty block under the list box (see useRowFollow). */
  tailRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; items: AnchoredMenuItem[]; byKeyboard: boolean; rowId: string } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useRowFollow(list, tailRef);
  const { limit, more, end } = useGrowingList(stackId, cards.length);
  const closeMenu = useCallback(() => setMenu(null), []);

  return (
    <>
      <div ref={list}>
        {cards.slice(0, limit).map((c) => (
          <div key={c.id} className={`ix-rw ${leaving.has(c.id) ? 'gone' : ''} ${arriving.has(c.id) ? 'arrive' : ''}`}>
            <div>
              <CardRow
                card={c}
                checked={Boolean(selected[c.id])}
                focused={focusedId === c.id}
                onToggle={() => {
                  playClick(360, 0.02);
                  onToggle(c.id);
                }}
                onFocusRow={() => setFocusedId(c.id)}
                onBlurRow={() => setFocusedId((cur) => (cur === c.id ? null : cur))}
                openMenu={(anchor, items, byKeyboard) => setMenu((cur) => (cur && cur.anchor === anchor ? null : { anchor, items, byKeyboard, rowId: c.id }))}
                menuOpen={menu?.rowId === c.id}
                onSaved={(patch) => onSaved(c.id, patch)}
                onPause={() => onPause(c)}
                onDelete={() => onDelete(c.id)}
                onToast={onToast}
              />
            </div>
          </div>
        ))}
      </div>
      {more && <div ref={end} aria-hidden="true" />}
      <AnchoredMenu label="Image" anchor={menu?.anchor ?? null} items={menu?.items ?? []} focusFirst={menu?.byKeyboard} onClose={closeMenu} />
    </>
  );
}
