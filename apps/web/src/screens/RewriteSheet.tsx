import { useCallback, useEffect, useRef, useState } from 'react';
import type { CardType, RatingValue } from '@reverb/shared';
import { apiFetch } from '../lib/api';
import type { Draft } from '../lib/draftBoard';
import { useHeld } from '../lib/presence';
import { playClick } from '../lib/sound';
import type { ShowToast } from '../lib/toast';
import { SheetModal } from '../components/ModalPortal';
import { LABEL, Swap } from '../components/Swap';
import { DraftList } from './create/DraftList';
import { EditRow } from './create/EditRow';
import { Icon } from './create/icons';

/** The card that is hard to remember. */
export interface RewriteCard {
  id: string;
  front: string;
  back: string;
  hint: string;
  frontImageId: string | null;
  backImageId: string | null;
}

/** What the card is now. */
export interface RewriteResult {
  card: RewriteCard & { cardType: CardType };
  intervals: Record<RatingValue, string>;
  /** The cards that were added beside it. */
  addedIds: string[];
}

const usable = (d: Draft) => !d.off && (d.front.trim() !== '' || d.frontImageId !== null);
const nothing = () => undefined;

function Suggestions({
  card,
  onClose,
  onDone,
  onToast,
}: {
  card: RewriteCard;
  onClose: () => void;
  onDone: (result: RewriteResult) => void;
  onToast: ShowToast;
}) {
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** Goes up with each request to the AI model. */
  const [round, setRound] = useState(1);
  /** Suggestions that the user did not want: the next ones must be different. */
  const refused = useRef<{ front: string; back: string }[]>([]);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Closing the sheet stops the AI model: nobody needs the answer any more.
    const stop = new AbortController();
    const timer = window.setTimeout(() => {
      apiFetch<{ cards: { front: string; back: string; hint: string }[] }>('/api/ai/rewrite', {
        method: 'POST',
        body: JSON.stringify({ cardId: card.id, refused: refused.current.slice(-20) }),
        signal: stop.signal,
      })
        .then(({ cards }) => {
          if (stop.signal.aborted) return;
          setDrafts(
            cards.map((c, i) => ({
              id: `${round}-${i}`,
              front: c.front,
              back: c.back,
              hint: c.hint,
              hintOn: c.hint !== '',
              // The pictures of the card go with its first new version.
              frontImageId: i === 0 ? card.frontImageId : null,
              backImageId: i === 0 ? card.backImageId : null,
              off: false,
              rev: 0,
            })),
          );
        })
        .catch((err) => {
          if (!stop.signal.aborted) setProblem(err instanceof Error ? err.message : 'That did not work. Try again.');
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [card, round]);

  const again = () => {
    playClick(420);
    refused.current.push(...(drafts ?? []).map(({ front, back }) => ({ front, back })));
    setDrafts(null);
    setProblem(null);
    setRound((n) => n + 1);
  };
  const update = useCallback((id: string, patch: Partial<Draft>) => setDrafts((cur) => cur && cur.map((d) => (d.id === id ? { ...d, ...patch } : d))), []);
  const onError = useCallback((msg: string) => onToast(msg, 'error'), [onToast]);

  const kept = (drafts ?? []).filter(usable);
  const replace = async () => {
    if (kept.length === 0 || saving) return;
    setSaving(true);
    try {
      const res = await apiFetch<RewriteResult>(`/api/cards/${encodeURIComponent(card.id)}/rewrite`, {
        method: 'POST',
        body: JSON.stringify({
          cards: kept.map((d) => ({
            front: d.front.trim(),
            back: d.back.trim(),
            hint: d.hintOn ? d.hint.trim() : '',
            frontImageId: d.frontImageId,
            backImageId: d.backImageId,
          })),
        }),
      });
      playClick(520);
      onDone(res);
      onToast(kept.length === 1 ? 'Card replaced' : `Card replaced with ${kept.length} cards`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not replace the card', 'error');
      setSaving(false);
    }
  };

  const waiting = drafts === null && problem === null;
  const label = kept.length > 1 ? `Replace with ${kept.length} Cards` : 'Replace Card';
  return (
    <div className="rw">
      <div className="ac-sheet-head">
        <div className="text-base font-bold flex-1">Rewrite Card</div>
        <button type="button" className="t-btn icon-only" onClick={onClose} title="Close" aria-label="Close">
          <Icon name="x" />
        </button>
      </div>
      <div className="rw-old" role="group" aria-label="The card now">
        <EditRow
          card={{ ...card, hintOn: card.hint !== '' }}
          focused={false}
          off
          onFocusRow={nothing}
          onBlurRow={nothing}
          update={nothing}
          onError={onError}
          openMenu={nothing}
          menuOpen={false}
        />
      </div>
      <Swap id={waiting ? `wait-${round}` : problem !== null ? `problem-${round}` : `list-${round}`} className="rw-new">
        {waiting ? (
          <div role="status" aria-label="The AI model is writing" className="rw-wait">
            <div className="ac-shim" />
            <div className="ac-shim" />
          </div>
        ) : problem !== null ? (
          <p className="ac-note" role="alert" data-tone="error">
            {problem}
          </p>
        ) : (
          // Escape in a line leaves the line, not the sheet.
          <div onKeyDown={(e) => e.key === 'Escape' && (e.target as HTMLElement).closest('.ac-d') && e.stopPropagation()}>
            <DraftList
              drafts={drafts ?? []}
              dealFirst
              inSheet
              redoingId={null}
              busy={false}
              locked={saving}
              update={update}
              onError={onError}
              listRef={list}
            />
          </div>
        )}
      </Swap>
      <div className="rw-keys">
        <button type="button" className="t-btn" disabled={waiting || saving} onClick={again}>
          Try Again
        </button>
        <button type="button" className="t-btn primary" disabled={kept.length === 0 || saving} onClick={() => void replace()}>
          <Swap as="span" id={label} motion={() => LABEL}>
            {label}
          </Swap>
        </button>
      </div>
    </div>
  );
}

/**
 * A card that is forgotten again and again is often badly written. The AI model suggests what
 * to put in its place: one clearer card, or one for each fact. The user changes them or leaves
 * them out, as with the AI Assist drafts. Nothing is saved before Replace.
 */
export function RewriteSheet({
  card,
  onClose,
  onDone,
  onToast,
}: {
  /** The card, or null while the sheet is closed. */
  card: RewriteCard | null;
  onClose: () => void;
  onDone: (result: RewriteResult) => void;
  onToast: ShowToast;
}) {
  const shown = useHeld(card, card !== null);
  return (
    <SheetModal open={card !== null} ariaLabel="Rewrite Card" onClose={onClose} maxWidthClass="max-w-md">
      {shown && <Suggestions key={shown.id} card={shown} onClose={onClose} onDone={onDone} onToast={onToast} />}
    </SheetModal>
  );
}
