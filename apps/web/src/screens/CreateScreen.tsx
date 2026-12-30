import { useScreenReady } from '../components/ScreenStage';
import {
  currentBoard,
  selectBatch,
  editBoard,
  editDraft,
  saveBoard,
  addDraftCards,
  useDraftBoard,
  recoverBoard,
  draftsChanged,
  type Draft,
} from '../lib/draftBoard';
import { DraftList } from './create/DraftList';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { hasClozeBlanks } from '@reverb/shared';
import { apiFetch, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { canAutoFocus, motionReduced } from '../lib/presence';
import { EASE } from '../lib/motion';
import { Reveal } from '../components/Field';
import { NEW_STACK, StackPicker, type StackChoice } from '../components/StackPicker';
import { CardEditor, EMPTY_CARD, type CardEditorHandle } from './create/CardEditor';
import { Icon } from './create/icons';
import { flyCopyInto } from './create/motion';
import type { StackSaveToastState } from '../components/StackSaveToast';

interface CreateScreenProps {
  stacks: StackSummary[];
  initialStackId?: string | null;
  onBack: () => void;
  onStackToast: (next: StackSaveToastState | null, autoHideMs?: number) => void;
  onCardAdded: () => Promise<void>;
  onToast: (msg: string) => void;
}

const LAST_STACK_KEY = 'reverb.lastStack';

function rememberStack(id: string) {
  try {
    localStorage.setItem(LAST_STACK_KEY, id);
  } catch {
    // Private mode or full storage: the picker then starts at the first stack.
  }
}

/** The stack the user saved to last, if it still exists; else the first stack. */
function defaultStackId(stacks: { id: string }[]): string | undefined {
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_STACK_KEY);
  } catch {
    last = null;
  }
  return stacks.find((s) => s.id === last)?.id ?? stacks[0]?.id;
}

/** The stack that the key shows, as the board keeps it. */
const boardStack = (stackId: string, newName: string | undefined) =>
  stackId === NEW_STACK
    ? { stackId: null, newStackName: newName?.trim() || null }
    : { stackId: stackId || null, newStackName: null };

const plural = (n: number) => `${n} Card${n === 1 ? '' : 's'}`;

type ReviewProps = CreateScreenProps & { id?: string; onDone: () => void };
const reviewLayout = 'ac-screen w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2';

export function ReviewBatch({ id, ...props }: ReviewProps) {
  const [loaded, setLoaded] = useState('');
  const [error, setError] = useState('');
  const [retry, again] = useState(0);
  useScreenReady(!!loaded || !!error);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setError('');
    selectBatch(id, controller.signal)
      .then(() => {
        if (!controller.signal.aborted) setLoaded(id);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e.message);
          draftsChanged();
        }
      });
    return () => {
      controller.abort();
      void saveBoard();
    };
  }, [id, retry]);
  if (loaded && (!id || id === loaded)) return <CardWorkspace key={loaded} {...props} review onDone={props.onDone} />;
  return (
    <section className={reviewLayout}>
      <div className="ac-top">
        <button className="t-btn icon-only" aria-label="Back" onClick={props.onBack}>
          <Icon name="back" />
        </button>
        <h1 className="page-title">Review drafts</h1>
      </div>
      <p className="lib-note" role="status">
        {error || 'Opening drafts…'}
      </p>
      {error && (
        <button className="t-btn self-start" onClick={() => again((n) => n + 1)}>
          Try again
        </button>
      )}
    </section>
  );
}

export function CreateScreen(props: CreateScreenProps) {
  return <CardWorkspace {...props} review={false} onDone={props.onBack} />;
}

function CardWorkspace({
  review,
  stacks,
  initialStackId,
  onBack,
  onDone,
  onStackToast,
  onCardAdded,
  onToast,
}: CreateScreenProps & { review: boolean; onDone: () => void }) {
  const board = useDraftBoard();
  const firstStack = review ? board.stackId : initialStackId;
  const newName = review ? board.newStackName : null;
  const [stackId, setStackId] = useState(
    firstStack || (newName || !stacks.length ? NEW_STACK : review ? '' : (defaultStackId(stacks) ?? NEW_STACK)),
  );
  const [pending, setPending] = useState<{ id: string; name: string } | null>(
    newName ? { id: NEW_STACK, name: newName } : null,
  );
  // Counts the key shows instead of the server's while cards fly (so the count rolls when they land).
  const [held, setHeld] = useState<Record<string, number>>({});
  const stackKey = useRef<HTMLElement | null>(null);
  const lastInitialStackRef = useRef<string | null | undefined>(initialStackId);
  const stackChosenRef = useRef(Boolean(firstStack || newName));

  useEffect(() => {
    if (initialStackId && initialStackId !== lastInitialStackRef.current) {
      setStackId(initialStackId);
      stackChosenRef.current = true;
      lastInitialStackRef.current = initialStackId;
    }
  }, [initialStackId]);

  useEffect(() => {
    if (stackChosenRef.current) return;
    if (review) {
      setStackId(stacks.length ? '' : NEW_STACK);
      return;
    }
    const fallback = defaultStackId(stacks);
    if (fallback && stackId !== fallback && !stacks.some((s) => s.id === stackId)) setStackId(fallback);
  }, [review, stackId, stacks]);

  // A made stack is in the server's list now: the list's own entry takes over.
  useEffect(() => {
    if (pending && pending.id !== NEW_STACK && stacks.some((s) => s.id === pending.id)) setPending(null);
  }, [pending, stacks]);
  // A held count ends when the server's count has caught up.
  useEffect(() => {
    const done = Object.entries(held).filter(([id, n]) => stacks.find((s) => s.id === id)?.totalCards === n);
    if (done.length === 0) return;
    setHeld((h) => {
      const next = { ...h };
      for (const [id] of done) delete next[id];
      return next;
    });
  }, [held, stacks]);

  const countOf = (id: string) => held[id] ?? stacks.find((s) => s.id === id)?.totalCards ?? 0;
  const choices: StackChoice[] = [
    ...(pending && !stacks.some((s) => s.id === pending.id)
      ? [{ id: pending.id, name: pending.name, count: countOf(pending.id), isNew: pending.id === NEW_STACK }]
      : []),
    ...stacks.map((s) => ({ id: s.id, name: s.name, count: countOf(s.id) })),
  ];

  /** The user chose a stack: it is also the stack of the drafts that wait. */
  const keepChoice = (id: string, newName?: string) => {
    stackChosenRef.current = true;
    if (review) editBoard(boardStack(id, newName));
  };
  const chooseStack = (id: string) => {
    keepChoice(id);
    if (id !== NEW_STACK && pending?.id === NEW_STACK) setPending(null);
    setStackId(id);
  };
  const discardPending = () => {
    playClick(300, 0.02);
    const id = review ? '' : (defaultStackId(stacks) ?? NEW_STACK);
    keepChoice(id);
    setPending(null);
    setStackId(id);
  };
  const showDiscardPending = stackId === NEW_STACK && pending?.id === NEW_STACK && stacks.length > 0;
  const nameStack = (name: string) => {
    keepChoice(NEW_STACK, name);
    setPending(name ? { id: NEW_STACK, name } : null);
    setStackId(NEW_STACK);
  };

  /** The key's count rolls up by `n` (the cards have landed). */
  const land = (id: string, from: number, n: number) => {
    setHeld((h) => ({ ...h, [id]: from + n }));
    const key = stackKey.current;
    if (key && !motionReduced()) {
      key.animate(
        [{ transform: 'none' }, { transform: 'translateY(2px) scale(1.05)', offset: 0.4 }, { transform: 'none' }],
        { duration: 420, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' },
      );
    }
  };

  // ---------- Manual ----------
  const editor = useRef<CardEditorHandle>(null);
  const [canAdd, setCanAdd] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  function dealBlankCard(stage: HTMLElement | null | undefined) {
    editor.current?.fill(EMPTY_CARD);
    if (stage && !motionReduced()) {
      stage.animate(
        [
          { opacity: 0, transform: 'translateY(14px) scale(0.97)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 340, easing: EASE.spring },
      );
    }
  }
  async function addCard() {
    const card = editor.current?.read() ?? EMPTY_CARD;
    if (!card.front && !card.frontImageId) return;
    if (stackId === NEW_STACK && !pending?.name.trim()) {
      onToast('Enter a name for the new stack');
      return;
    }
    if (saving || uploading) return;
    setSaving(true);
    try {
      const target = stackId;
      const before = countOf(target);
      setHeld((h) => ({ ...h, [target]: before }));
      const stage = editor.current?.stage();
      const cardEl = stage?.querySelector<HTMLElement>('.ac-card') ?? null;
      const face =
        cardEl?.querySelector<HTMLElement>(cardEl.classList.contains('flipped') ? '.ac-face.back' : '.ac-face.front') ??
        null;
      const save = apiFetch<{ stackId: string }>('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          stackId: target,

          newStackName: target === NEW_STACK ? pending?.name : undefined,
          cardType: hasClozeBlanks(card.front) ? 'cloze' : 'basic',
          front: card.front,
          back: card.back,
          hint: card.hint,
          frontImageId: card.frontImageId,
          backImageId: card.backImageId,
        }),
      });
      playClick(520);
      // The card flies while it saves; it lands when both are done.
      const flight =
        face && cardEl && stackKey.current ? flyCopyInto(face, stackKey.current, cardEl) : Promise.resolve();
      const [result] = await Promise.allSettled([save, flight]);

      if (result.status === 'rejected') {
        // The card did not save: it comes back as it was.
        setHeld((h) => ({ ...h, [target]: before }));
        onToast(result.reason instanceof Error ? result.reason.message : 'Could not save the card');
      } else {
        const destination = result.value.stackId || target;
        if (target === NEW_STACK) {
          setPending({ id: destination, name: pending!.name });
          setStackId(destination);
          stackChosenRef.current = true;
        }
        rememberStack(destination);
        land(destination, before, 1);
        void onCardAdded();
        dealBlankCard(stage);
      }
      cardEl?.style.removeProperty('visibility');
      if (canAutoFocus() && result.status === 'fulfilled') requestAnimationFrame(() => editor.current?.focus());
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the card');
    } finally {
      setSaving(false);
    }
  }
  const [committing, setCommitting] = useState(false);
  // Added drafts have left the board, but they stay on screen until the page leaves.
  const [added, setAdded] = useState<{ title: string; drafts: Draft[] } | null>(null);
  const drafts = added?.drafts ?? board.drafts;
  const committingRef = useRef(false);
  useLayoutEffect(() => {
    if (!review || committing || added || !board.loaded) return;
    // The board includes the user's unsaved choice. Keep the field as typed, including spaces.
    const local = boardStack(stackId, pending?.name);
    const name = board.stackId ? null : board.newStackName?.trim() || null;
    if (local.stackId === board.stackId && local.newStackName === name) return;
    stackChosenRef.current = !!(board.stackId || name);
    setStackId(board.stackId || (name || !stacks.length ? NEW_STACK : ''));
    setPending(name ? { id: NEW_STACK, name } : null);
  }, [review, committing, added, board.loaded, board.stackId, board.newStackName, stackId, pending, stacks.length]);
  const mountedRef = useRef(true);
  const saveTimerRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, []);
  // Only drafts with a front (text or image) can be added: the key counts those.
  const kept = drafts.filter((d) => !d.off && !d.later && (d.front.trim() || d.frontImageId)).length;
  async function addDrafts() {
    if (!stackId) return;
    const wanted = () => currentBoard().drafts.filter((d) => !d.off && !d.later && (d.front.trim() || d.frontImageId));
    const toAdd = wanted();
    if (toAdd.length === 0 || committingRef.current) return;
    committingRef.current = true;
    setCommitting(true);
    // The stack was chosen a moment ago, and it has some of these cards: the board says so
    // now, and the key has a new number. The user looks before anything is added.
    await saveBoard();
    const current = currentBoard();
    if (
      wanted().length !== toAdd.length ||
      !mountedRef.current ||
      current.stackId !== board.stackId ||
      current.newStackName !== board.newStackName
    ) {
      committingRef.current = false;
      if (mountedRef.current) setCommitting(false);
      return;
    }
    const targetName = stacks.find((s) => s.id === stackId)?.name ?? pending?.name ?? 'stack';
    try {
      if (stackId === NEW_STACK && !pending?.name.trim()) {
        onToast('Enter a name for the new stack');
        return;
      }
      playClick(540);
      onStackToast({ phase: 'saving', count: toAdd.length, stackName: targetName });
      const adding = new Set(toAdd.map((d) => d.id));
      const stays = board.drafts.filter((d) => !d.off && !adding.has(d.id));
      if (stays.length === 0) setAdded({ title: board.title ?? '', drafts: board.drafts });
      const target = await addDraftCards(boardStack(stackId, pending?.name), [...adding], board.drafts);
      rememberStack(target);
      setStackId(target);
      void onCardAdded();

      if (!mountedRef.current) {
        onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName, onToday: true }, 1100);
        return;
      }

      if (stays.length > 0) {
        onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName }, 1500);
        onToast(
          stays.some((d) => d.later)
            ? 'Remaining cards kept in Drafts'
            : stays.length === 1
              ? '1 draft has no front, so it was not added.'
              : `${stays.length} drafts have no front, so they were not added.`,
        );
        return;
      }

      onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName });
      if (!motionReduced()) {
        await new Promise<void>((resolve) => {
          saveTimerRef.current = window.setTimeout(() => {
            saveTimerRef.current = null;
            resolve();
          }, 500);
        });
      }
      if (!mountedRef.current) {
        onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName, onToday: true }, 1100);
        return;
      }
      onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName, onToday: true }, 1100);
      onDone();
    } catch (error) {
      onToast((error as Error).message);
      if (mountedRef.current) setAdded(null);
      onStackToast({ phase: 'error', count: toAdd.length, stackName: targetName }, 2600);
    } finally {
      committingRef.current = false;
      if (mountedRef.current) setCommitting(false);
    }
  }

  const missingTarget = stackId !== NEW_STACK && !choices.some((c) => c.id === stackId);
  const disabled = review
    ? committing || !kept || !!board.conflict || missingTarget || (stackId === NEW_STACK && !pending?.name.trim())
    : !canAdd || saving || uploading || missingTarget;
  const label = review ? (committing ? 'Adding…' : kept ? 'Add ' + plural(kept) : 'No Cards to Add') : 'Add Card';
  return (
    <section className={review ? reviewLayout : 'ac-screen w-full max-w-[632px] mx-auto px-4 pt-2'}>
      <div className="ac-top">
        <button
          type="button"
          className="t-btn icon-only"
          onClick={() => {
            playClick(320, 0.024);
            onBack();
          }}
          title="Back"
          aria-label="Back"
        >
          <Icon name="back" className="w-4 h-4" />
        </button>
        <h1 className={`min-w-0 truncate ${review ? 'page-title' : 'ac-title'}`}>
          {review ? added?.title || board.title || 'Review drafts' : 'Add Cards'}
        </h1>
      </div>
      <div inert={saving || committing}>
        <div className="ac-stackrow">
          <StackPicker
            choices={choices}
            value={missingTarget ? '' : stackId}
            onChoose={chooseStack}
            onName={nameStack}
            keyRef={stackKey}
            fieldOnly={stacks.length === 0 && !(pending && pending.id !== NEW_STACK)}
            fieldValue={pending?.id === NEW_STACK ? pending.name : ''}
          />
        </div>
        <Reveal open={showDiscardPending} className="reveal-even">
          <div className="flex justify-center pt-0.5 pb-2.5">
            <button
              type="button"
              className="text-link text-xs"
              aria-label="Discard new stack"
              tabIndex={showDiscardPending ? 0 : -1}
              onClick={discardPending}
            >
              Discard unused stack
            </button>
          </div>
        </Reveal>
      </div>
      <div className="ac-body" inert={saving || committing}>
        {review ? (
          <>
            {board.notes && <p className="lib-note whitespace-pre-wrap break-words">{board.notes}</p>}
            {board.offline && (
              <p role="status" className="lib-note">
                Waiting for connection. Keep this page open to save your edits.
              </p>
            )}
            {board.note && (
              <p role="status" className="lib-note">
                {board.note.text}
              </p>
            )}
            {board.conflict && (
              <button
                className="t-btn self-start"
                onClick={() =>
                  void recoverBoard()
                    .then(() => onDone())
                    .catch((e) => onToast(e.message))
                }
              >
                Save a separate copy
              </button>
            )}
            {!!board.repeats && <p className="lib-note">Repeated cards in this batch · {board.repeats}</p>}
            {!!board.elsewhere && <p className="lib-note">Also in other batches · {board.elsewhere}</p>}
            {drafts.some((d) => d.off) && (
              <p className="lib-note">Excluded cards will be discarded when you finish. Choose Later to keep them.</p>
            )}
            <DraftList drafts={drafts} update={editDraft} onError={onToast} listRef={list} />
          </>
        ) : (
          <CardEditor ref={editor} onChange={setCanAdd} onError={onToast} onUploading={setUploading} />
        )}
      </div>
      {(!review || drafts.length > 0) && (
        <div className="ac-dock">
          <button
            className="t-btn primary ac-main"
            disabled={disabled}
            onClick={() => void (review ? addDrafts() : addCard())}
          >
            {label}
          </button>
        </div>
      )}
    </section>
  );
}
