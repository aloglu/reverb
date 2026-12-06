import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { apiFetch } from '../lib/api';
import { LABEL, Swap } from '../components/Swap';
import { CardEditor, type CardData, type CardEditorHandle } from './create/CardEditor';
import { Icon } from './create/icons';

/** How long a change waits for more typing before it saves. Closing the sheet saves at once. */
const SAVE_AFTER_MS = 700;

export interface StudyCardEditHandle {
  /** Saves what is not saved yet. Call it before the sheet closes. */
  leave: () => void;
}

const frontOk = (c: CardData) => c.front.trim() !== '' || c.frontImageId !== null;

/**
 * Edit Card in Study: the same card you write on in Add Cards (Manual), at
 * study size. It saves on its own: a short pause in typing, or closing the
 * sheet. A front left empty is not saved: the card keeps its old front.
 */
export function StudyCardEdit({
  ref,
  cardId,
  card,
  onSaved,
  onToast,
  onClose,
}: {
  ref?: Ref<StudyCardEditHandle>;
  cardId: string;
  card: CardData;
  onSaved: (patch: Partial<CardData>) => void;
  onToast: (msg: string) => void;
  onClose: () => void;
}) {
  const editor = useRef<CardEditorHandle>(null);
  const saved = useRef<CardData>(card);
  const timer = useRef<number | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [flash, setFlash] = useState(false);
  const flashTimer = useRef<number | null>(null);

  useLayoutEffect(() => {
    editor.current?.fill(card);
    // Only on first show: after that the card belongs to the user.
  }, []);

  // Leaving without Close (Back, another page) saves what is not saved yet.
  // A layout cleanup runs while the card editor is still there to read.
  const leaveRef = useRef<() => void>(() => undefined);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) leaveRef.current();
    };
  }, []);
  useEffect(
    () => () => {
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  const send = async (now: CardData) => {
    const s = saved.current;
    const body: Partial<CardData> = {};
    if (frontOk(now)) {
      if (now.front !== s.front) body.front = now.front;
      if (now.frontImageId !== s.frontImageId) body.frontImageId = now.frontImageId;
    }
    if (now.back !== s.back) body.back = now.back;
    if (now.hint !== s.hint) body.hint = now.hint;
    if (now.backImageId !== s.backImageId) body.backImageId = now.backImageId;
    if (Object.keys(body).length === 0) return;
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(cardId)}`, { method: 'PATCH', body: JSON.stringify(body) });
      saved.current = { ...s, ...body };
      onSaved(body);
      if (!mounted.current) return; // Saved after the sheet went: nothing to show.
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
    const now = editor.current?.read();
    if (now) queue.current = queue.current.then(() => send(now));
  };

  const leave = () => {
    const now = editor.current?.read();
    if (now && !frontOk(now)) onToast('The front was empty, so the card kept its old front.');
    saveNow();
  };
  leaveRef.current = leave;
  useImperativeHandle(ref, () => ({ leave }));

  return (
    <div className="ac-sheet-card">
      <div className="ac-sheet-head">
        <div className="text-base font-bold">Edit Card</div>
        <Swap as="span" id={flash ? 'saved' : 'none'} motion={() => LABEL} className="ac-sheet-saved">
          {flash ? (
            <span className="ix-saved">
              <Icon name="check" />
              Saved
            </span>
          ) : null}
        </Swap>
        <button type="button" className="t-btn icon-only" onClick={onClose} title="Close" aria-label="Close">
          <Icon name="x" />
        </button>
      </div>
      <CardEditor
        ref={editor}
        onError={onToast}
        onEdit={() => {
          if (timer.current) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(saveNow, SAVE_AFTER_MS);
        }}
      />
    </div>
  );
}
