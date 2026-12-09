import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { hasClozeBlanks, MAX_DRAFT_CARDS } from '@reverb/shared';
import { apiFetch, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { canAutoFocus, motionReduced } from '../lib/presence';
import { EASE, useHeightChange } from '../lib/motion';
import { Reveal } from '../components/Field';
import { Segmented } from '../components/Segmented';
import { NEW_STACK, StackPicker, type StackChoice } from '../components/StackPicker';
import { LABEL, RISE, SIDE, Swap } from '../components/Swap';
import { CardEditor, EMPTY_CARD, type CardData, type CardEditorHandle } from './create/CardEditor';
import { DraftList, type Draft } from './create/DraftList';
import { Icon } from './create/icons';
import { dealIn, dealOut, flyCopyInto } from './create/motion';
import type { StackSaveToastState } from '../components/StackSaveToast';

interface CreateScreenProps {
  stacks: StackSummary[];
  initialStackId?: string | null;
  initialMode?: 'manual' | 'ai';
  aiEnabled: boolean;
  onBack: () => void;
  onAiSaved: () => void;
  onStackToast: (next: StackSaveToastState | null, autoHideMs?: number) => void;
  onCardAdded: () => Promise<void>;
  onToast: (msg: string) => void;
}

type Style = 'mixed' | 'basic' | 'cloze';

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

const plural = (n: number) => `${n} Card${n === 1 ? '' : 's'}`;

/**
 * Add Cards. One column: the stack key at the top, then the card (Manual) or
 * the notes and drafts (AI Assist), and the main key at the bottom.
 * An added card flies into the stack key, and the key's count rolls up.
 */
export function CreateScreen({ stacks, initialStackId, initialMode = 'manual', aiEnabled, onBack, onAiSaved, onStackToast, onCardAdded, onToast }: CreateScreenProps) {
  const [mode, setMode] = useState<'manual' | 'ai'>(aiEnabled ? initialMode : 'manual');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [stackId, setStackId] = useState(initialStackId || defaultStackId(stacks) || NEW_STACK);
  // A stack that does not exist yet (named in the key, or suggested by AI). `id` is NEW_STACK until it is made.
  const [pending, setPending] = useState<{ id: string; name: string } | null>(null);
  // Counts the key shows instead of the server's while cards fly (so the count rolls when they land).
  const [held, setHeld] = useState<Record<string, number>>({});
  const stackKey = useRef<HTMLElement | null>(null);
  const lastInitialStackRef = useRef<string | null | undefined>(initialStackId);
  // True once the stack comes from the user, the route or an AI suggestion. Until then, the key
  // follows the stack list: on a fresh page load the list is empty at first.
  const stackChosenRef = useRef(Boolean(initialStackId));

  useEffect(() => {
    if (initialStackId && initialStackId !== lastInitialStackRef.current) {
      setStackId(initialStackId);
      stackChosenRef.current = true;
      lastInitialStackRef.current = initialStackId;
    }
  }, [initialStackId]);

  useEffect(() => {
    if (stackChosenRef.current) return;
    const fallback = defaultStackId(stacks);
    if (fallback && stackId !== fallback && !stacks.some((s) => s.id === stackId)) setStackId(fallback);
  }, [stackId, stacks]);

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
    ...(pending && !stacks.some((s) => s.id === pending.id) ? [{ id: pending.id, name: pending.name, count: countOf(pending.id), isNew: pending.id === NEW_STACK }] : []),
    ...stacks.map((s) => ({ id: s.id, name: s.name, count: countOf(s.id) })),
  ];

  const chooseStack = (id: string) => {
    stackChosenRef.current = true;
    if (id !== NEW_STACK && pending?.id === NEW_STACK) setPending(null);
    setStackId(id);
  };
  const discardPending = () => {
    playClick(300, 0.02);
    setPending(null);
    setStackId(defaultStackId(stacks) ?? NEW_STACK);
  };
  const showDiscardPending = stackId === NEW_STACK && pending?.id === NEW_STACK && stacks.length > 0;
  const nameStack = (name: string) => {
    stackChosenRef.current = true;
    setPending(name ? { id: NEW_STACK, name } : null);
    setStackId(NEW_STACK);
  };

  /** The stack to add to: made now if it is new. Null (with a message) if it has no name. */
  async function targetStack(): Promise<string | null> {
    if (stackId !== NEW_STACK) {
      rememberStack(stackId);
      return stackId;
    }
    const name = pending?.name.trim() ?? '';
    if (!name) {
      onToast('Enter a name for the new stack');
      return null;
    }
    const created = await apiFetch<{ id: string }>('/api/stacks', { method: 'POST', body: JSON.stringify({ name, tabColor: 'accent' }) });
    setHeld((h) => ({ ...h, [created.id]: 0 }));
    setPending({ id: created.id, name });
    chooseStack(created.id);
    rememberStack(created.id);
    return created.id;
  }

  /** The key's count rolls up by `n` (the cards have landed). */
  const land = (id: string, from: number, n: number) => {
    setHeld((h) => ({ ...h, [id]: from + n }));
    const key = stackKey.current;
    if (key && !motionReduced()) {
      key.animate([{ transform: 'none' }, { transform: 'translateY(2px) scale(1.05)', offset: 0.4 }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' });
    }
  };

  // ---------- Manual ----------
  const editor = useRef<CardEditorHandle>(null);
  const [canAdd, setCanAdd] = useState(false);
  // The Manual card waits here while AI Assist is open; the next Manual editor starts with it.
  const parked = useRef<CardData | null>(null);
  // Incremented when leaving Manual, so an in-flight addCard() never wipes a newer Manual editor.
  const editorGen = useRef(0);
  const [saving, setSaving] = useState(false);

  async function addCard() {
    const card = editor.current?.read() ?? EMPTY_CARD;
    if (!card.front && !card.frontImageId) return;
    const gen = editorGen.current;
    setSaving(true);
    try {
      const target = await targetStack();
      if (!target) return;
      const before = countOf(target);
      setHeld((h) => ({ ...h, [target]: before }));
      const stage = editor.current?.stage();
      const cardEl = stage?.querySelector<HTMLElement>('.ac-card') ?? null;
      const face = cardEl?.querySelector<HTMLElement>(cardEl.classList.contains('flipped') ? '.ac-face.back' : '.ac-face.front') ?? null;
      const save = apiFetch('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          stackId: target,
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
      const flight = face && cardEl && stackKey.current ? flyCopyInto(face, stackKey.current, cardEl) : Promise.resolve();
      const [result] = await Promise.allSettled([save, flight]);
      const sameEditor = editorGen.current === gen;
      if (result.status === 'rejected') {
        // The card did not save: it comes back as it was.
        setHeld((h) => ({ ...h, [target]: before }));
        if (sameEditor) {
          parked.current = card;
          editor.current?.fill(card);
        } else if (modeRef.current === 'ai') {
          // AI Assist opened meanwhile: Manual brings the failed card back.
          parked.current = card;
        } else {
          // Back in Manual already: only restore if the user has not started a new card.
          const cur = editor.current?.read();
          if (!cur || (!cur.front && !cur.back && !cur.hint && !cur.frontImageId && !cur.backImageId)) {
            editor.current?.fill(card);
          }
        }
        onToast(result.reason instanceof Error ? result.reason.message : 'Could not save the card');
      } else {
        land(target, before, 1);
        void onCardAdded();
        if (sameEditor) {
          parked.current = null;
          editor.current?.fill(EMPTY_CARD);
        }
      }
      // A card is dealt onto the empty place (only if still on that same Manual editor).
      if (sameEditor) {
        cardEl?.style.removeProperty('visibility');
        if (stage && !motionReduced()) {
          stage.animate([{ opacity: 0, transform: 'translateY(14px) scale(0.97)' }, { opacity: 1, transform: 'none' }], { duration: 340, easing: EASE.spring });
        }
        if (canAutoFocus()) editor.current?.focus();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the card');
    } finally {
      setSaving(false);
    }
  }

  // ---------- AI Assist ----------
  const [notes, setNotes] = useState('');
  const [style, setStyle] = useState<Style>('mixed');
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [batch, setBatch] = useState(0);
  const [drafting, setDrafting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const committingRef = useRef(false);
  const mountedRef = useRef(true);
  const saveTimerRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, []);
  const listRef = useRef<HTMLDivElement>(null);
  // Only drafts with a front (text or image) can be added: the key counts those.
  const kept = drafts.filter((d) => !d.off && (d.front.trim() || d.frontImageId)).length;

  const updateDraft = useCallback((id: string, patch: Partial<Draft>) => {
    setDrafts((list) => list.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }, []);

  async function draftCards() {
    if (notes.trim().length < 3) {
      onToast('Paste some notes or name a topic first');
      return;
    }
    setDrafting(true);
    try {
      const excludeFronts = drafts
        .map((d) => d.front.trim())
        .filter(Boolean)
        .slice(0, MAX_DRAFT_CARDS);
      const res = await apiFetch<{
        suggestedStackName: string | null;
        cards: { cardType: string; front: string; back: string; hint: string }[];
        skippedDuplicates?: number;
      }>('/api/ai/draft', {
        method: 'POST',
        body: JSON.stringify({
          notes: notes.trim(),
          style,
          count: 5,
          ...(stackId !== NEW_STACK ? { stackId } : {}),
          ...(excludeFronts.length > 0 ? { excludeFronts } : {}),
        }),
      });
      if (res.cards.length === 0) {
        onToast('All drafted cards were already in this stack. Try a more specific prompt.');
        return;
      }
      // Draft Again replaces every draft: the old ones leave first, then the new ones come in.
      if (listRef.current) await dealOut(Array.from(listRef.current.querySelectorAll<HTMLElement>('.ac-d')));
      playClick(520);
      const stamp = Date.now();
      setDrafts(
        res.cards.map((c, i) => ({
          id: `d${stamp}_${i}`,
          front: c.front,
          back: c.back,
          hint: c.hint ?? '',
          hintOn: Boolean(c.hint),
          frontImageId: null,
          backImageId: null,
          off: false,
        })),
      );
      setBatch((n) => n + 1);
      if (res.suggestedStackName) {
        const name = res.suggestedStackName.trim();
        const fold = (v: string) => v.replace(/\u0130/g, 'i').normalize('NFC').trim().toLowerCase().replace(/\u0307/g, '');
        const match = stacks.find((s) => fold(s.name) === fold(name));
        if (match) chooseStack(match.id);
        else nameStack(name);
      }
      if ((res.skippedDuplicates ?? 0) > 0) {
        onToast(
          res.skippedDuplicates === 1
            ? 'Skipped 1 duplicate already in this stack'
            : `Skipped ${res.skippedDuplicates} duplicates already in this stack`,
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Drafting failed');
    } finally {
      setDrafting(false);
    }
  }

  async function addDrafts() {
    const toAdd = drafts.filter((d) => !d.off && (d.front.trim() || d.frontImageId));
    if (toAdd.length === 0 || committingRef.current) return;
    committingRef.current = true;
    setCommitting(true);
    let targetName = stacks.find((s) => s.id === stackId)?.name ?? pending?.name ?? 'stack';
    try {
      const target = await targetStack();
      if (!target || !mountedRef.current) return;
      targetName = stacks.find((s) => s.id === target)?.name ?? pending?.name ?? targetName;
      playClick(540);
      onStackToast({ phase: 'saving', count: toAdd.length, stackName: targetName });

      await apiFetch<{ ids: string[]; count: number }>('/api/cards/bulk', {
        method: 'POST',
        body: JSON.stringify({
          stackId: target,
          cards: toAdd.map((d) => ({
            cardType: hasClozeBlanks(d.front) ? 'cloze' : 'basic',
            front: d.front.trim(),
            back: d.back.trim(),
            hint: d.hintOn ? d.hint.trim() : '',
            frontImageId: d.frontImageId,
            backImageId: d.backImageId,
          })),
        }),
      });

      const adding = new Set(toAdd.map((d) => d.id));
      const stays = drafts.filter((d) => !d.off && !adding.has(d.id));
      void onCardAdded();

      if (!mountedRef.current) {
        onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName, onToday: true }, 1100);
        return;
      }

      if (stays.length > 0) {
        onStackToast({ phase: 'success', count: toAdd.length, stackName: targetName }, 1500);
        setDrafts(stays);
        onToast(stays.length === 1 ? '1 draft has no front, so it was not added.' : `${stays.length} drafts have no front, so they were not added.`);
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
      onAiSaved();
    } catch {
      onStackToast({ phase: 'error', count: toAdd.length, stackName: targetName }, 2600);
    } finally {
      committingRef.current = false;
      if (mountedRef.current) setCommitting(false);
    }
  }

  const hasDrafts = drafts.length > 0;
  // The main key at the bottom: what it does now, in its words.
  const dockLabel =
    mode === 'manual'
      ? 'Add Card'
      : !hasDrafts
        ? drafting
          ? 'Drafting…'
          : 'Draft Cards'
        : committing
          ? 'Adding…'
          : kept
            ? `Add ${plural(kept)}`
            : 'No Cards to Add';
  const dockDisabled = mode === 'manual' ? !canAdd || saving : hasDrafts ? kept === 0 || committing || drafting : drafting;
  const onDock = () => {
    if (mode === 'manual') void addCard();
    else if (hasDrafts) void addDrafts();
    else void draftCards();
  };

  // The drafts area comes in after the drafts arrive; the head of the list fades in with the first rows.
  const headRef = useRef<HTMLDivElement>(null);
  // Drafts come in and go: the AI area grows and shrinks to them, so the main key under it never jumps.
  useHeightChange(headRef, `${drafts.length}:${batch}`);
  useLayoutEffect(() => {
    const head = headRef.current?.querySelector<HTMLElement>('.ac-dhead');
    if (head && batch > 0) dealIn([head]);
  }, [batch]);

  return (
    <section className="ac-screen">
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
        <h1>Add Cards</h1>
        {aiEnabled && (
          <Segmented
            ariaLabel="How to add"
            value={mode}
            onChange={(m) => {
              playClick(340, 0.022);
              if (m !== mode && mode === 'manual') {
                // A card that is being added is not kept: it is in the stack already.
                parked.current = saving ? null : (editor.current?.read() ?? null);
                editorGen.current += 1;
              }
              modeRef.current = m;
              // Back to Manual: the card that comes back decides Add Card (the
              // same editor can come back before its exit ends, and not report).
              if (m === 'manual') setCanAdd(!!parked.current && (parked.current.front.trim() !== '' || parked.current.frontImageId !== null));
              setMode(m);
            }}
            options={[
              { value: 'manual', label: 'Manual' },
              { value: 'ai', label: 'AI Assist' },
            ]}
          />
        )}
      </div>

      <div className="ac-stackrow">
        <StackPicker
          choices={choices}
          value={stackId}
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

      {/* Manual and AI Assist are keys side by side: the content slides toward the key that was clicked. */}
      <Swap id={mode} motion={(_, to) => SIDE(to === 'ai' ? 1 : -1)} className="ac-body" layerClassName="ac-body-layer">
        {mode === 'manual' ? (
          <CardEditor
            ref={editor}
            initial={parked.current}
            onChange={setCanAdd}
            onError={onToast}
            onImageUploaded={(s, id) => {
              if (modeRef.current !== 'manual' && parked.current) {
                parked.current = s === 0 ? { ...parked.current, frontImageId: id } : { ...parked.current, backImageId: id };
              }
            }}
          />
        ) : (
          <div ref={headRef}>
            <div className="ac-notes">
              <textarea
                id="create-notes-or-topic"
                aria-label="Notes or topic"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Paste notes or an article, or name a topic"
              />
            </div>
            <div className="ac-tools">
              <Segmented
                ariaLabel="Card style"
                value={style}
                onChange={setStyle}
                options={[
                  { value: 'mixed', label: 'Both' },
                  { value: 'basic', label: 'Basic' },
                  { value: 'cloze', label: 'Cloze' },
                ]}
              />
              <Swap id={hasDrafts ? 'again' : 'none'} as="span" motion={() => RISE(200)} size="width">
                {hasDrafts ? (
                  <button type="button" className="t-btn" disabled={drafting || committing} onClick={() => void draftCards()}>
                    <Swap as="span" id={drafting ? 'drafting' : 'again'} motion={() => LABEL} size="width">
                      {drafting ? 'Drafting…' : 'Draft Again'}
                    </Swap>
                  </button>
                ) : null}
              </Swap>
            </div>
            {hasDrafts && (
              <div style={committing ? { pointerEvents: 'none' } : undefined}>
                <DraftList drafts={drafts} batch={batch} update={updateDraft} onError={onToast} listRef={listRef} />
              </div>
            )}
          </div>
        )}
      </Swap>

      <div className="ac-dock">
        <button type="button" className={`t-btn primary ac-main ${committing ? 'ac-held' : ''}`} disabled={dockDisabled} onClick={onDock}>
          <Swap as="span" id={dockLabel} motion={() => LABEL}>
            {dockLabel}
          </Swap>
        </button>
      </div>
    </section>
  );
}
