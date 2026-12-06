import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { playClick } from '../../lib/sound';
import { AnchoredMenu, type AnchoredMenuItem } from '../../components/AnchoredMenu';
import { Swap, type SwapMotion } from '../../components/Swap';
import { EditRow, useRowFollow } from './EditRow';
import { Icon } from './icons';
import { dealIn } from './motion';

export interface Draft {
  id: string;
  front: string;
  back: string;
  hint: string;
  /** The hint line shows (and is saved). Off keeps its words for later. */
  hintOn: boolean;
  frontImageId: string | null;
  backImageId: string | null;
  /** Left out: stays in the list, is not added. */
  off: boolean;
}

/** The X turns into the undo key, and back. */
const TURN: SwapMotion = {
  exit: { ms: 110, easing: 'ease-in', frame: { opacity: '0', transform: 'rotate(-60deg) scale(0.6)' } },
  enter: { ms: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', frame: { opacity: '0', transform: 'rotate(60deg) scale(0.6)' } },
};

function DraftRow({
  draft,
  focused,
  onFocusRow,
  onBlurRow,
  update,
  onError,
  openMenu,
  menuOpen,
}: {
  draft: Draft;
  focused: boolean;
  onFocusRow: (id: string) => void;
  onBlurRow: (id: string) => void;
  update: (id: string, patch: Partial<Draft>) => void;
  onError: (msg: string) => void;
  openMenu: (anchor: HTMLElement, items: AnchoredMenuItem[], byKeyboard: boolean) => void;
  menuOpen: boolean;
}) {
  return (
    <EditRow
      card={draft}
      focused={focused}
      off={draft.off}
      attrs={{ 'data-draft': draft.id }}
      onFocusRow={() => onFocusRow(draft.id)}
      onBlurRow={() => onBlurRow(draft.id)}
      update={(patch) => update(draft.id, patch)}
      onError={onError}
      openMenu={openMenu}
      menuOpen={menuOpen}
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
 * write; the keys (Hide word, Image, Hint) open under the draft you are in.
 * A draft that changes size never makes the page jump.
 */
export function DraftList({
  drafts,
  batch,
  update,
  onError,
  listRef,
}: {
  drafts: Draft[];
  /** A new batch of drafts is dealt in. */
  batch: number;
  update: (id: string, patch: Partial<Draft>) => void;
  onError: (msg: string) => void;
  listRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; items: AnchoredMenuItem[]; byKeyboard: boolean; rowId: string } | null>(null);
  const tail = useRef<HTMLDivElement>(null);

  // A new batch comes in: the drafts are dealt in, one after the other.
  useLayoutEffect(() => {
    if (!listRef.current) return;
    dealIn(Array.from(listRef.current.querySelectorAll<HTMLElement>('.ac-d')));
  }, [batch, listRef]);

  useRowFollow(listRef, tail);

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
      <div className="ac-drafts">
        <div className="ac-dhead">
          <b>{drafts.length === 1 ? '1 draft' : `${drafts.length} drafts`}</b>
          <span>Tap a card to change it</span>
        </div>
        <div className="ac-dl" ref={listRef}>
          {drafts.map((d) => (
            <DraftRow
              key={d.id}
              draft={d}
              focused={focusedId === d.id}
              onFocusRow={setFocusedId}
              onBlurRow={onBlurRow}
              update={update}
              onError={onError}
              menuOpen={menu?.rowId === d.id}
              openMenu={(anchor, items, byKeyboard) => setMenu((cur) => (cur && cur.anchor === anchor ? null : { anchor, items, byKeyboard, rowId: d.id }))}
            />
          ))}
        </div>
      </div>
      <div className="ac-tail" ref={tail} />
      <AnchoredMenu label="Image" anchor={menu?.anchor ?? null} items={menu?.items ?? []} focusFirst={menu?.byKeyboard} onClose={closeMenu} />
    </>
  );
}
