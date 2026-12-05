import { useEffect, useRef, useState } from 'react';
import { hasClozeBlanks, type CardType } from '@reverb/shared';
import { apiFetch, extractPastedImage, uploadMediaFile, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { ImageSlot } from '../components/ImageSlot';
import { CardPreview } from '../components/CardPreview';
import { useMediaQuery } from '../lib/useMediaQuery';
import { useSwap } from '../lib/presence';

const NEW_STACK_VALUE = '__new__';

interface CreateScreenProps {
  stacks: StackSummary[];
  initialStackId?: string | null;
  initialMode?: 'manual' | 'ai';
  aiEnabled: boolean;
  onBack: () => void;
  onCardAdded: () => Promise<void>;
  onToast: (msg: string) => void;
}

interface StagedCard {
  id: string;
  cardType: CardType;
  front: string;
  back: string;
  hint: string;
  imageQuery?: string;
  frontImageId?: string | null;
  kept: boolean;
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

export function CreateScreen({
  stacks,
  initialStackId,
  initialMode = 'manual',
  aiEnabled,
  onBack,
  onCardAdded,
  onToast,
}: CreateScreenProps) {
  const [mode, setMode] = useState<'manual' | 'ai'>(aiEnabled ? initialMode : 'manual');
  // Manual and AI Assist swap with an exit and an entry.
  const [shownMode, modeLeaving, modeChanged] = useSwap(mode, 140);
  const modeAnim = modeLeaving ? 'swap-out' : modeChanged ? 'panel-in' : '';
  // Wide screens show a live preview of the card beside the form.
  const wide = useMediaQuery('(min-width: 1024px)');
  const [previewSide, setPreviewSide] = useState<'front' | 'back'>('front');
  const [stackId, setStackId] = useState(
    initialStackId || defaultStackId(stacks) || (stacks.length === 0 ? NEW_STACK_VALUE : ''),
  );
  const [newStackName, setNewStackName] = useState('');
  const lastInitialStackRef = useRef<string | null | undefined>(initialStackId);
  // True once the stack comes from the user, the route or an AI suggestion. Until then, the picker
  // follows the stack list: on a fresh page load the list is empty at first, and "+ New Stack…"
  // must not stay selected when the stacks arrive.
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
    if (fallback && stackId !== fallback && !stacks.some((s) => s.id === stackId)) {
      setStackId(fallback);
    }
  }, [stackId, stacks]);
  const [front, setFront] = useState('');
  const [back, setBack] = useState('');
  const [hint, setHint] = useState('');
  const [frontImageId, setFrontImageId] = useState<string | null>(null);
  const [backImageId, setBackImageId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // AI Assist state
  const [notes, setNotes] = useState('');
  const [style, setStyle] = useState<'mixed' | 'basic' | 'cloze'>('mixed');
  const [drafting, setDrafting] = useState(false);
  const [staged, setStaged] = useState<StagedCard[]>([]);
  const [committing, setCommitting] = useState(false);

  const frontRef = useRef<HTMLTextAreaElement>(null);
  const modeRailRef = useRef<HTMLDivElement>(null);
  const modeThumbRef = useRef<HTMLDivElement>(null);
  const hasModePositionedRef = useRef(false);

  useEffect(() => {
    const position = () => {
      const rail = modeRailRef.current;
      const thumb = modeThumbRef.current;
      if (!rail || !thumb) return;
      const active = rail.querySelector<HTMLButtonElement>('.seg-tab.active');
      if (!active) return;
      if (!hasModePositionedRef.current) {
        thumb.style.transition = 'none';
      }
      thumb.style.width = `${active.offsetWidth}px`;
      thumb.style.transform = `translateX(${active.offsetLeft - 3}px)`;
      if (!hasModePositionedRef.current) {
        void thumb.offsetWidth;
        thumb.style.transition = '';
        hasModePositionedRef.current = true;
      }
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [mode, aiEnabled]);

  function wrapSelectionAsCloze() {
    const el = frontRef.current;
    if (!el) return;
    const start = el.selectionStart ?? front.length;
    const end = el.selectionEnd ?? front.length;
    if (start === end) {
      const insert = '{{word}}';
      const next = `${front.slice(0, start)}${insert}${front.slice(end)}`;
      setFront(next);
      playClick(460);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + 2, start + 6);
      });
      return;
    }
    const selected = front.slice(start, end);
    setFront(`${front.slice(0, start)}{{${selected}}}${front.slice(end)}`);
    playClick(460);
  }

  function chooseStack(id: string) {
    stackChosenRef.current = true;
    setStackId(id);
  }

  async function ensureTargetStack(): Promise<string> {
    if (stackId && stackId !== NEW_STACK_VALUE) {
      rememberStack(stackId);
      return stackId;
    }
    const name = newStackName.trim() || 'General';
    const created = await apiFetch<{ id: string }>('/api/stacks', {
      method: 'POST',
      body: JSON.stringify({ name, tabColor: 'accent' }),
    });
    chooseStack(created.id);
    setNewStackName('');
    rememberStack(created.id);
    return created.id;
  }

  async function saveCard(keepOpen: boolean) {
    if (!front.trim() && !frontImageId) {
      onToast('Enter the front of the card first');
      return;
    }
    if (stackId === NEW_STACK_VALUE && !newStackName.trim()) {
      onToast('Enter a name for the new stack');
      return;
    }
    setSaving(true);
    try {
      const targetStackId = await ensureTargetStack();
      await apiFetch('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          stackId: targetStackId,
          cardType: hasClozeBlanks(front) ? 'cloze' : 'basic',
          front: front.trim(),
          back: back.trim(),
          hint: hint.trim(),
          frontImageId,
          backImageId,
        }),
      });
      playClick(520);
      setFront('');
      setBack('');
      setHint('');
      setFrontImageId(null);
      setBackImageId(null);
      await onCardAdded();
      if (keepOpen) {
        onToast('Card added — ready for next');
        frontRef.current?.focus();
      } else {
        onToast('Card added');
        onBack();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save card');
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerateDrafts() {
    if (notes.trim().length < 3) {
      onToast('Paste some notes or a topic first');
      return;
    }
    setDrafting(true);
    try {
      const res = await apiFetch<{
        suggestedStackName: string | null;
        cards: Omit<StagedCard, 'id' | 'kept'>[];
      }>('/api/ai/draft', {
        method: 'POST',
        body: JSON.stringify({ notes: notes.trim(), style, count: 5 }),
      });
      playClick(520);
      setStaged(
        res.cards.map((c, i) => ({
          ...c,
          id: `stg_${Date.now()}_${i}`,
          kept: true,
        })),
      );

      // Smart case-insensitive stack matching or auto-creation prefill
      if (res.suggestedStackName) {
        const needle = res.suggestedStackName.trim().toLowerCase();
        const match = stacks.find((s) => s.name.trim().toLowerCase() === needle);
        if (match) {
          chooseStack(match.id);
          setNewStackName('');
        } else {
          chooseStack(NEW_STACK_VALUE);
          setNewStackName(res.suggestedStackName.trim());
        }
      }

      onToast(`Drafted ${res.cards.length} cards to staging queue`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Drafting failed');
    } finally {
      setDrafting(false);
    }
  }

  async function handleCommitDrafts() {
    const keptCards = staged.filter((c) => c.kept && c.front.trim());
    if (keptCards.length === 0) return;
    if (stackId === NEW_STACK_VALUE && !newStackName.trim()) {
      onToast('Enter a name for the new stack');
      return;
    }

    setCommitting(true);
    let savedCount = 0;
    try {
      const targetStackId = await ensureTargetStack();
      for (const c of keptCards) {
        await apiFetch('/api/cards', {
          method: 'POST',
          body: JSON.stringify({
            stackId: targetStackId,
            cardType: hasClozeBlanks(c.front) ? 'cloze' : c.cardType,
            front: c.front.trim(),
            back: c.back.trim(),
            hint: c.hint.trim(),
            frontImageId: c.frontImageId ?? null,
          }),
        });
        savedCount++;
        setStaged((prev) => prev.filter((item) => item.id !== c.id));
      }
      playClick(540);
      setStaged([]);
      await onCardAdded();
      onToast(`Saved ${savedCount} card${savedCount === 1 ? '' : 's'}`);
      onBack();
    } catch (err) {
      if (savedCount > 0) await onCardAdded().catch(() => {});
      onToast(err instanceof Error ? err.message : 'Could not save all drafted cards');
    } finally {
      setCommitting(false);
    }
  }

  const keptCount = staged.filter((c) => c.kept).length;

  function renderStackPicker() {
    return (
      <div className="flex items-center gap-2 flex-wrap min-w-0 max-w-full">
        <select
          className="t-select min-w-0 max-w-full sm:max-w-[16rem]"
          aria-label="Stack"
          value={stackId}
          onChange={(e) => chooseStack(e.target.value)}
        >
          {stacks.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          <option value={NEW_STACK_VALUE}>+ New Stack…</option>
        </select>

        {stackId === NEW_STACK_VALUE && (
          <input
            className="t-input w-44 max-w-full"
            aria-label="New stack name"
            value={newStackName}
            onChange={(e) => setNewStackName(e.target.value)}
            placeholder="New stack name…"
            autoFocus
          />
        )}
      </div>
    );
  }

  return (
    <section className="screen-in w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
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
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
          <h1 className="text-lg font-bold tracking-tight">Create Cards</h1>
        </div>

        {aiEnabled && (
          <div className="seg-rail" ref={modeRailRef}>
            <div className="seg-thumb" ref={modeThumbRef} />
            <button
              className={`seg-tab ${mode === 'manual' ? 'active' : ''}`}
              onClick={() => {
                if (mode === 'manual') return;
                playClick(340, 0.022);
                setMode('manual');
              }}
            >
              Manual
            </button>
            <button
              className={`seg-tab ${mode === 'ai' ? 'active' : ''}`}
              onClick={() => {
                if (mode === 'ai') return;
                playClick(340, 0.022);
                setMode('ai');
              }}
            >
              AI Assist
            </button>
          </div>
        )}
      </div>

      {shownMode === 'manual' || !aiEnabled ? (
        <div key="manual" className={`create-split ${modeAnim}`}>
        <div
          className="rounded-2xl p-5 flex flex-col gap-4"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="create-front" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Front
              </label>
              <div className="flex items-center gap-2">
                <ImageSlot imageId={frontImageId} label="Image" compact onChange={setFrontImageId} onError={onToast} />
                <button
                  type="button"
                  className="t-btn"
                  style={{ height: 28, fontSize: 12, padding: '0 9px' }}
                  onClick={wrapSelectionAsCloze}
                  title="Highlight text, then click Hide word to turn it into a fill-in-the-blank"
                >
                  Hide word
                </button>
              </div>
            </div>
            <textarea
              id="create-front"
              ref={frontRef}
              className="t-input w-full resize-none"
              style={{ height: 'auto', paddingTop: 10, paddingBottom: 10 }}
              rows={2}
              value={front}
              onFocus={() => setPreviewSide('front')}
              onChange={(e) => setFront(e.target.value)}
              onPaste={async (e) => {
                const img = extractPastedImage(e);
                if (!img) return;
                e.preventDefault();
                try {
                  const uploaded = await uploadMediaFile(img);
                  setFrontImageId(uploaded.id);
                  playClick(460);
                  onToast('Front image pasted');
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not paste image');
                }
              }}
              placeholder="Question, term, or sentence with {{hidden word}}…"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="create-back" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Back
              </label>
              <ImageSlot imageId={backImageId} label="Image" compact onChange={setBackImageId} onError={onToast} />
            </div>
            <textarea
              id="create-back"
              className="t-input w-full resize-none"
              style={{ height: 'auto', paddingTop: 10, paddingBottom: 10 }}
              rows={4}
              value={back}
              onFocus={() => setPreviewSide('back')}
              onChange={(e) => setBack(e.target.value)}
              onPaste={async (e) => {
                const img = extractPastedImage(e);
                if (!img) return;
                e.preventDefault();
                try {
                  const uploaded = await uploadMediaFile(img);
                  setBackImageId(uploaded.id);
                  playClick(460);
                  onToast('Back image pasted');
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not paste image');
                }
              }}
              placeholder="Answer, meaning, or explanation"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="create-hint" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Hint (optional)
            </label>
            <input
              id="create-hint"
              className="t-input w-full"
              value={hint}
              onChange={(e) => setHint(e.target.value)}
              placeholder="Optional clue shown on demand"
            />
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
            {renderStackPicker()}

            <div className="flex items-center gap-2">
              <button className="t-btn" disabled={saving} onClick={() => saveCard(true)}>
                Add &amp; New
              </button>
              <button className="t-btn primary" disabled={saving} onClick={() => saveCard(false)}>
                Add Card
              </button>
            </div>
          </div>
        </div>
        {wide && (
          <CardPreview
            card={{
              cardType: hasClozeBlanks(front) ? 'cloze' : 'basic',
              front,
              back,
              frontImageId,
              backImageId,
            }}
            side={previewSide}
            onSideChange={setPreviewSide}
          />
        )}
        </div>
      ) : (
        <div key="ai" className={`${modeAnim} flex flex-col gap-4`}>
          {/* Source Notes Panel */}
          <div
            className="rounded-2xl p-5 flex flex-col gap-4"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex flex-col gap-1">
              <label htmlFor="create-notes-or-topic" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Notes or Topic
              </label>
              <textarea
                id="create-notes-or-topic"
                className="w-full rounded-xl px-3 py-2.5 text-sm outline-none"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                rows={4}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Paste study notes, an article excerpt, or describe a topic…"
              />
            </div>

            <div className="flex items-center justify-between gap-2 flex-wrap">
              <select
                className="t-select"
                value={style}
                onChange={(e) => setStyle(e.target.value as 'mixed' | 'basic' | 'cloze')}
              >
                <option value="mixed">Basic &amp; Cloze</option>
                <option value="basic">Basic only</option>
                <option value="cloze">Cloze only</option>
              </select>

              <button className="t-btn primary" disabled={drafting} onClick={handleGenerateDrafts}>
                {drafting ? 'Drafting…' : 'Generate Drafts'}
              </button>
            </div>
          </div>

          {/* Full-Width Staging Review Queue */}
          <div
            className="rounded-2xl p-5 flex flex-col gap-3.5"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-sm font-bold">Staging Queue</div>
              {staged.length > 0 && (
                <div className="text-xs" style={{ color: 'var(--ink-3)' }}>
                  {keptCount} of {staged.length} kept
                </div>
              )}
            </div>

            {staged.length === 0 ? (
              <div className="text-xs py-5 text-center" style={{ color: 'var(--ink-3)' }}>
                No drafts yet.
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {staged.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl p-3.5 flex items-start justify-between gap-3"
                    style={{
                      background: 'var(--surface-2)',
                      border: '1px solid var(--line)',
                      opacity: item.kept ? 1 : 0.45,
                    }}
                  >
                    <div className="flex-1 flex flex-col gap-1.5 min-w-0">
                      <input
                        className="w-full bg-transparent text-sm font-semibold outline-none"
                        style={{ color: 'var(--ink)' }}
                        value={item.front}
                        onChange={(e) =>
                          setStaged((prev) =>
                            prev.map((s) => (s.id === item.id ? { ...s, front: e.target.value } : s)),
                          )
                        }
                      />
                      <input
                        className="w-full bg-transparent text-xs outline-none"
                        style={{ color: 'var(--ink-2)' }}
                        value={item.back}
                        onChange={(e) =>
                          setStaged((prev) =>
                            prev.map((s) => (s.id === item.id ? { ...s, back: e.target.value } : s)),
                          )
                        }
                      />
                      {(item.imageQuery || item.frontImageId) && (
                        <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                          {item.imageQuery && !item.frontImageId && (
                            <span
                              className="text-[11px] font-medium px-2 py-0.5 rounded-md"
                              style={{ background: 'var(--well)', color: 'var(--ink-2)' }}
                            >
                              Visual suggestion: {item.imageQuery}
                            </span>
                          )}
                          <ImageSlot
                            imageId={item.frontImageId ?? null}
                            label="Attach image"
                            compact
                            onChange={(id) =>
                              setStaged((prev) =>
                                prev.map((s) => (s.id === item.id ? { ...s, frontImageId: id } : s)),
                              )
                            }
                            onError={onToast}
                          />
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="t-btn icon-only"
                      style={{ height: 28, width: 28, minWidth: 28, fontSize: 12 }}
                      onClick={() => {
                        playClick(item.kept ? 260 : 480);
                        setStaged((prev) =>
                          prev.map((s) => (s.id === item.id ? { ...s, kept: !s.kept } : s)),
                        );
                      }}
                      title={item.kept ? 'Drop card' : 'Keep card'}
                    >
                      {item.kept ? '✓' : '+'}
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
              {renderStackPicker()}

              <button
                className="t-btn primary"
                disabled={keptCount === 0 || committing}
                onClick={handleCommitDrafts}
              >
                {committing ? 'Saving…' : `Keep ${keptCount} Card${keptCount === 1 ? '' : 's'}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
