import { useEffect, useRef, useState } from 'react';
import { apiFetch, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { SheetModal } from '../components/ModalPortal';
import {
  isHexColor,
  resolveTagBackground,
  resolveTagInk,
  TAG_COLOR_PRESETS,
} from '../lib/tagColors';

interface BoxScreenProps {
  stacks: StackSummary[];
  /** Cards due now in all stacks. */
  totalDue: number;
  onReviewAll: () => void;
  onStudyStack: (stackId: string) => void;
  onOpenIndex: (stack: StackSummary) => void;
  onOpenHelp: () => void;
  onStacksChanged: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function BoxScreen({ stacks, totalDue, onReviewAll, onStudyStack, onOpenIndex, onOpenHelp, onStacksChanged, onToast }: BoxScreenProps) {
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState('accent');
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!creating) return;
    if (window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) {
      const raf = window.requestAnimationFrame(() => nameInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [creating]);

  async function handleCreateStack(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch('/api/stacks', {
        method: 'POST',
        body: JSON.stringify({ name: newName.trim(), tabColor: newColor }),
      });
      playClick(500);
      setNewName('');
      setCreating(false);
      await onStacksChanged();
      onToast('Stack created');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create stack');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="screen-in w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-10 flex flex-col gap-5">
      {/* Phones have no header: the screen names itself. */}
      <h1 className="sm:hidden text-[26px] font-bold tracking-tight leading-none pt-1">Stacks</h1>

      {/* The main thing to do here: review what is due. */}
      {totalDue > 0 && (
        <button type="button" className="review-key" onClick={onReviewAll}>
          <span>Review</span>
          <span className="review-key-count tabular-nums">{totalDue} due</span>
        </button>
      )}
      {stacks.length === 0 ? (
        <div
          className="rounded-3xl p-8 text-center flex flex-col items-center gap-4"
          style={{ background: 'var(--well)', border: '1px solid var(--line)', boxShadow: 'var(--well-shadow)' }}
        >
          <div className="text-base font-bold">No stacks yet</div>
          <div className="flex items-center gap-2">
            <button className="t-btn primary" onClick={() => setCreating(true)}>
              + New Stack
            </button>
            <button className="t-btn" onClick={onOpenHelp}>
              How it works
            </button>
          </div>
        </div>
      ) : (
        <div className="box-tray">
          {stacks.map((stack) => {
            const tabBg = resolveTagBackground(stack.tabColor, stack.dueCount);
            const tabInk = resolveTagInk(stack.tabColor, stack.dueCount);
            return (
              <div
                key={stack.id}
                className="folder"
                onClick={() => {
                  playClick(340);
                  onStudyStack(stack.id);
                }}
              >
                <div className="folder-sheet-2">
                  <div className="folder-tab" style={{ background: tabBg, color: tabInk }}>
                    {stack.totalCards === 0 ? 'empty' : stack.dueCount > 0 ? `${stack.dueCount} due` : 'clear'}
                  </div>
                </div>
                <div className="folder-sheet" />
                <div className="folder-front">
                  <div className="flex flex-col gap-1 min-w-0">
                    {/* Long names without spaces wrap instead of making the page wider. */}
                    <div className="text-[19px] font-bold tracking-tight leading-snug [overflow-wrap:anywhere]">{stack.name}</div>
                    <div className="text-xs font-medium tabular-nums" style={{ color: 'var(--ink-3)' }}>
                      {stack.totalCards} {stack.totalCards === 1 ? 'card' : 'cards'}
                    </div>
                  </div>
                  <div
                    className="flex items-center justify-between pt-3 border-t"
                    style={{ borderColor: 'var(--line)' }}
                  >
                    {stack.totalCards > 0 ? (
                      <div
                        className="flex items-center gap-2 min-w-0"
                        title="Mature: the next review is 21 days or more away"
                      >
                        <span className="mature-meter" aria-hidden="true">
                          <span style={{ width: `${(stack.matureCount / stack.totalCards) * 100}%` }} />
                        </span>
                        <span className="text-xs font-medium tabular-nums whitespace-nowrap" style={{ color: 'var(--ink-3)' }}>
                          {stack.matureCount} mature
                        </span>
                      </div>
                    ) : (
                      <span />
                    )}
                    <button
                      className="index-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        playClick(360);
                        onOpenIndex(stack);
                      }}
                    >
                      Edit
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {stacks.length > 0 && (
        <div className="flex justify-end">
          <button className="t-btn" onClick={() => setCreating(true)}>
            + New Stack
          </button>
        </div>
      )}

      <SheetModal open={creating} ariaLabel="New Stack" onClose={() => setCreating(false)} maxWidthClass="max-w-sm">
        <form className="flex flex-col gap-4" onSubmit={handleCreateStack}>
          <div className="text-base font-bold">New Stack</div>
          <div className="flex flex-col gap-1">
            <label htmlFor="new-stack-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Name
            </label>
            <input
              id="new-stack-name"
              ref={nameInputRef}
              className="w-full rounded-xl px-3 py-2 text-sm outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Phrasal Verbs, Networking, History…"
              required
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="new-stack-tag-color" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Tag Color
            </span>
            <div className="flex items-center gap-2 flex-wrap" role="group" aria-labelledby="new-stack-tag-color">
              {TAG_COLOR_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="w-7 h-7 rounded-full cursor-pointer border-0"
                  style={{
                    background: preset.css,
                    outline: newColor === preset.key ? '2px solid var(--ink)' : 'none',
                    outlineOffset: 2,
                  }}
                  onClick={() => setNewColor(preset.key)}
                  title={preset.label}
                  aria-label={`Tag color ${preset.label}`}
                  aria-pressed={newColor === preset.key}
                />
              ))}
              <label
                className="w-7 h-7 rounded-full cursor-pointer inline-flex items-center justify-center text-xs font-bold overflow-hidden"
                style={{
                  background: isHexColor(newColor) ? newColor : 'var(--well)',
                  color: isHexColor(newColor) ? resolveTagInk(newColor, 1) : 'var(--ink-2)',
                  border: '1px dashed var(--line-strong)',
                  outline: isHexColor(newColor) ? '2px solid var(--ink)' : 'none',
                  outlineOffset: 2,
                }}
                title="Custom color"
              >
                {!isHexColor(newColor) && '+'}
                <input
                  type="color"
                  className="sr-only"
                  value={isHexColor(newColor) ? newColor : '#C4512C'}
                  onChange={(e) => setNewColor(e.target.value)}
                  aria-label="Custom tag color"
                />
              </label>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="t-btn" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button type="submit" className="t-btn primary" disabled={submitting}>
              {submitting ? 'Creating…' : 'Create Stack'}
            </button>
          </div>
        </form>
      </SheetModal>
    </section>
  );
}
