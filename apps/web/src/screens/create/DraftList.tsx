import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { playClick } from '../../lib/sound';
import type { Draft } from '../../lib/draftBoard';
import { EASE, play, useHeightChange } from '../../lib/motion';
import { motionReduced } from '../../lib/presence';
import { AnchoredMenu, type AnchoredMenuItem } from '../../components/AnchoredMenu';
import { LABEL, Swap, type SwapMotion } from '../../components/Swap';
import { EditRow, useRowFollow } from './EditRow';
import { Icon } from './icons';
import { dealIn } from './motion';

const NO_LIST = { current: null };

/** The X turns into the undo key, and back. */
const TURN: SwapMotion = {
  exit: { ms: 110, easing: 'ease-in', frame: { opacity: '0', transform: 'rotate(-60deg) scale(0.6)' } },
  enter: { ms: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', frame: { opacity: '0', transform: 'rotate(60deg) scale(0.6)' } },
};

/**
 * The AI model wrote other words for this draft: the old words fade, then the new ones come
 * in, while the row takes its new height. Until the old ones are gone, the row shows them.
 */
function useNewWords(draft: Draft, row: React.RefObject<HTMLDivElement | null>) {
  const [rev, setRev] = useState(draft.rev);
  // While the words change, lines open and close at once, so the row's new height is known.
  const [still, setStill] = useState(false);
  const old = useRef(draft);
  const changing = rev !== draft.rev;
  if (!changing) old.current = draft;

  useEffect(() => {
    if (!changing) return;
    let live = true;
    const next = draft.rev;
    const txt = row.current?.querySelector('.ac-txt');
    const done = () => {
      if (!live) return;
      setStill(true);
      setRev(next);
    };
    if (txt) void play(txt, [{ opacity: getComputedStyle(txt).opacity }, { opacity: 0 }], { duration: 150, easing: 'ease-in', fill: 'forwards' }).then(done);
    else done();
    return () => {
      live = false;
    };
  }, [changing, draft.rev, row]);

  useHeightChange(row, rev);
  useLayoutEffect(() => {
    if (!still) return;
    const txt = row.current?.querySelector('.ac-txt');
    txt?.getAnimations().forEach((a) => !(a instanceof CSSTransition) && a.cancel());
    if (txt && !motionReduced()) {
      txt.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: EASE.spring });
    }
    const frame = requestAnimationFrame(() => requestAnimationFrame(() => setStill(false)));
    return () => cancelAnimationFrame(frame);
  }, [still, row]);

  return { shown: changing ? { ...old.current, off: draft.off } : draft, rev, still };
}

function DraftRow({
  draft,
  focused,
  redoing,
  busy,
  onFocusRow,
  onBlurRow,
  update,
  onRedo,
  onStop,
  onError,
  openMenu,
  menuOpen,
}: {
  draft: Draft;
  focused: boolean;
  /** The AI model writes this draft again. */
  redoing: boolean;
  /** The AI model does something: it cannot do another thing now. */
  busy: boolean;
  onFocusRow: (id: string) => void;
  onBlurRow: (id: string) => void;
  update: (id: string, patch: Partial<Draft>) => void;
  onRedo?: (id: string) => void;
  onStop?: () => void;
  onError: (msg: string) => void;
  openMenu: (anchor: HTMLElement, items: AnchoredMenuItem[], byKeyboard: boolean) => void;
  menuOpen: boolean;
}) {
  const row = useRef<HTMLDivElement>(null);
  const { shown, rev, still } = useNewWords(draft, row);
  return (
    <EditRow
      card={shown}
      rowRef={row}
      fillKey={rev}
      focused={focused}
      off={draft.off}
      locked={redoing}
      className={still ? 'ac-still' : ''}
      attrs={{ 'data-draft': draft.id }}
      onFocusRow={() => onFocusRow(draft.id)}
      onBlurRow={() => onBlurRow(draft.id)}
      update={(patch) => update(draft.id, patch)}
      onError={onError}
      openMenu={openMenu}
      menuOpen={menuOpen}
      keysEnd={
        onRedo && (
          <button
            type="button"
            className="t-btn"
            disabled={busy && !redoing}
            title={redoing ? undefined : 'Write this card again, in another way'}
            onClick={(e) => {
              playClick(redoing ? 300 : 420);
              if (redoing) return onStop?.();
              // The caret leaves the lines, but the row stays open.
              e.currentTarget.focus({ preventScroll: true });
              onRedo(draft.id);
            }}
          >
            <Swap as="span" id={redoing ? 'Stop' : 'Redo'} motion={() => LABEL} size="width">
              {redoing ? 'Stop' : 'Redo'}
            </Swap>
          </button>
        )
      }
      trail={
        <button
          type="button"
          className="t-btn icon-only ac-x ac-aside"
          aria-label={draft.off ? 'Put this draft back' : 'Leave this draft out'}
          onClick={() => {
            if (focused) {
              (document.activeElement as HTMLElement | null)?.blur();
              onBlurRow(draft.id);
            }
            playClick(draft.off ? 480 : 260);
            update(draft.id, { off: !draft.off });
          }}
        >
          <Swap as="span" id={draft.off ? 'undo' : 'x'} motion={() => TURN} className="ac-x-ic">
            <Icon name={draft.off ? 'undo' : 'x'} />
          </Swap>
        </button>
      }
    />
  );
}

/**
 * The drafts from AI Assist. Each draft is edited where it is: tap a line to
 * write; the keys (Hide word, Image, Hint, Redo) open under the draft you are in.
 * A draft that changes size never makes the page jump.
 */
export function DraftList({
  drafts,
  dealFirst,
  redoingId,
  busy,
  locked,
  update,
  onRedo,
  onStop,
  onError,
  listRef,
  inSheet = false,
}: {
  drafts: Draft[];
  /** The drafts that are there at first are new too (not drafts from an earlier visit). */
  dealFirst: boolean;
  redoingId: string | null;
  busy: boolean;
  /** All drafts are being changed. */
  locked: boolean;
  update: (id: string, patch: Partial<Draft>) => void;
  /** Left out: a draft here cannot be written again. */
  onRedo?: (id: string) => void;
  onStop?: () => void;
  onError: (msg: string) => void;
  listRef: React.RefObject<HTMLDivElement | null>;
  /** In a sheet, the sheet scrolls and not the page. */
  inSheet?: boolean;
}) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; items: AnchoredMenuItem[]; byKeyboard: boolean; rowId: string } | null>(null);
  const tail = useRef<HTMLDivElement>(null);

  // New drafts are dealt in, one after the other.
  const known = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    const seen = known.current ?? new Set(dealFirst ? [] : drafts.map((d) => d.id));
    const fresh = new Set(drafts.filter((d) => !seen.has(d.id)).map((d) => d.id));
    known.current = new Set(drafts.map((d) => d.id));
    if (fresh.size === 0 || !listRef.current) return;
    dealIn(Array.from(listRef.current.querySelectorAll<HTMLElement>('.ac-d')).filter((el) => fresh.has(el.dataset.draft ?? '')));
  }, [dealFirst, drafts, listRef]);

  useRowFollow(inSheet ? NO_LIST : listRef, tail);

  const onBlurRow = useCallback(
    (id: string) => {
      setFocusedId((cur) => (cur === id ? null : cur));
      const d = drafts.find((x) => x.id === id);
      // A hint switched on but left empty switches off again.
      if (d && d.hintOn && d.hint.trim() === '') update(id, { hintOn: false });
    },
    [drafts, update],
  );
  const closeMenu = useCallback(() => setMenu(null), []);

  return (
    <>
      <div className="ac-dl" ref={listRef} inert={locked} aria-busy={locked || undefined}>
        {drafts.map((d) => (
          <DraftRow
            key={d.id}
            draft={d}
            focused={focusedId === d.id}
            redoing={redoingId === d.id}
            busy={busy}
            onFocusRow={setFocusedId}
            onBlurRow={onBlurRow}
            update={update}
            onRedo={onRedo}
            onStop={onStop}
            onError={onError}
            menuOpen={menu?.rowId === d.id}
            openMenu={(anchor, items, byKeyboard) => setMenu((cur) => (cur && cur.anchor === anchor ? null : { anchor, items, byKeyboard, rowId: d.id }))}
          />
        ))}
      </div>
      <div className="ac-tail" ref={tail} />
      <AnchoredMenu label="Image" anchor={menu?.anchor ?? null} items={menu?.items ?? []} focusFirst={menu?.byKeyboard} onClose={closeMenu} />
    </>
  );
}
