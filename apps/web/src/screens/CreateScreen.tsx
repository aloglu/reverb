import { useEffect, useRef, useState } from 'react';
import { hasClozeBlanks, type CardType } from '@reverb/shared';
import { apiFetch, extractPastedImage, uploadMediaFile, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { ImageSlot } from '../components/ImageSlot';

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
  tags: string[];
  imageQuery?: string;
  frontImageId?: string | null;
  kept: boolean;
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
  const [stackId, setStackId] = useState(initialStackId || stacks[0]?.id || (stacks.length === 0 ? NEW_STACK_VALUE : ''));
  const [newStackName, setNewStackName] = useState('');
  const lastInitialStackRef = useRef<string | null | undefined>(initialStackId);

  useEffect(() => {
    if (initialStackId && initialStackId !== lastInitialStackRef.current) {
      setStackId(initialStackId);
      lastInitialStackRef.current = initialStackId;
    }
  }, [initialStackId]);

  useEffect(() => {
    if (!stackId && stacks[0]?.id) {
      setStackId(stacks[0].id);
    }
  }, [stackId, stacks]);
  const [front, setFront] = useState('');
  const [back, setBack] = useState('');
  const [hint, setHint] = useState('');
  const [frontImageId, setFrontImageId] = useState<string | null>(null);
  const [backImageId, setBackImageId] = useState<string | null>(null);
  const [tagsInput, setTagsInput] = useState('');
  const [saving, setSaving] = useState(false);

  // AI Assist state
  const [notes, setNotes] = useState('');
  const [style, setStyle] = useState<'mixed' | 'basic' | 'cloze'>('mixed');
  const [drafting, setDrafting] = useState(false);
  const [staged, setStaged] = useState<StagedCard[]>([]);
  const [committing, setCommitting] = useState(false);

  const frontRef = useRef<HTMLInputElement>(null);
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
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (start === end) {
      setFront((f) => `${f}{{blank}}`);
      return;
    }
    const selected = front.slice(start, end);
    setFront(`${front.slice(0, start)}{{${selected}}}${front.slice(end)}`);
    playClick(460);
  }

  async function ensureTargetStack(): Promise<string> {
    if (stackId && stackId !== NEW_STACK_VALUE) return stackId;
    const name = newStackName.trim() || 'General';
    const created = await apiFetch<{ id: string }>('/api/stacks', {
      method: 'POST',
      body: JSON.stringify({ name, tabColor: 'accent' }),
    });
    setStackId(created.id);
    setNewStackName('');
    return created.id;
  }

  async function saveCard(keepOpen: boolean) {
    if (!front.trim()) {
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
      const tags = tagsInput
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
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
          tags,
        }),
      });
      playClick(520);
      setFront('');
      setBack('');
      setHint('');
      setFrontImageId(null);
      setBackImageId(null);
      setTagsInput('');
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
          setStackId(match.id);
          setNewStackName('');
        } else {
          setStackId(NEW_STACK_VALUE);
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
            tags: c.tags,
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
      <div className="flex items-center gap-2 flex-wrap">
        <select
          className="t-select"
          value={stackId}
          onChange={(e) => setStackId(e.target.value)}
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
            className="t-input w-44"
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
    <section className="screen-in w-full max-w-[680px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-lg font-bold tracking-tight">Create Cards</h1>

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

      {mode === 'manual' || !aiEnabled ? (
        <div
          key="manual"
          className="panel-in rounded-2xl p-5 flex flex-col gap-4"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Front (wrap {'{{words}}'} for Cloze)
              </label>
              <div className="flex items-center gap-3">
                <ImageSlot imageId={frontImageId} label="Image" compact onChange={setFrontImageId} onError={onToast} />
                <button
                  type="button"
                  className="text-xs font-semibold border-0 bg-transparent cursor-pointer"
                  style={{ color: 'var(--accent)' }}
                  onClick={wrapSelectionAsCloze}
                >
                  Make blank
                </button>
              </div>
            </div>
            <input
              ref={frontRef}
              className="w-full rounded-xl px-3 py-2.5 text-sm outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={front}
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
              placeholder="We had to {{gloss over}} the details…"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Back
              </label>
              <ImageSlot imageId={backImageId} label="Image" compact onChange={setBackImageId} onError={onToast} />
            </div>
            <textarea
              className="w-full rounded-xl px-3 py-2.5 text-sm outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              rows={3}
              value={back}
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
              placeholder="Meaning, answer, or example"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Hint (optional)
              </label>
              <input
                className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                value={hint}
                onChange={(e) => setHint(e.target.value)}
                placeholder="Shown quietly below the card"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Tags (comma separated)
              </label>
              <input
                className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="english, verbs"
              />
            </div>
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
      ) : (
        <div key="ai" className="panel-in flex flex-col gap-4">
          {/* Source Notes Panel */}
          <div
            className="rounded-2xl p-5 flex flex-col gap-4"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Notes or Topic
              </label>
              <textarea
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
