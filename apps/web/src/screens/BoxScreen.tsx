import { useState } from 'react';
import { apiFetch, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { ModalPortal } from '../components/ModalPortal';

interface BoxScreenProps {
  stacks: StackSummary[];
  onStudyStack: (stackId: string) => void;
  onOpenIndex: (stack: StackSummary) => void;
  onOpenHelp: () => void;
  onStacksChanged: () => Promise<void>;
  onToast: (msg: string) => void;
}

const TAB_COLORS: Record<string, string> = {
  accent: 'var(--accent)',
  easy: 'var(--c-easy)',
  good: 'var(--c-good)',
  hard: 'var(--c-hard)',
};

export function BoxScreen({ stacks, onStudyStack, onOpenIndex, onOpenHelp, onStacksChanged, onToast }: BoxScreenProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState('accent');

  async function handleCreateStack(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    await apiFetch('/api/stacks', {
      method: 'POST',
      body: JSON.stringify({ name: newName.trim(), tabColor: newColor }),
    });
    playClick(500);
    setNewName('');
    setCreating(false);
    await onStacksChanged();
    onToast('Stack created');
  }

  return (
    <section className="screen-in w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-10 flex flex-col gap-5">
      {stacks.length === 0 ? (
        <div
          className="rounded-3xl p-8 text-center flex flex-col items-center gap-4"
          style={{ background: 'var(--well)', border: '1px solid var(--line)', boxShadow: 'var(--well-shadow)' }}
        >
          <div className="text-base font-bold">Your card box is empty</div>
          <p className="text-sm max-w-xs" style={{ color: 'var(--ink-2)' }}>
            Create your first stack to start adding flashcards and daily reviews.
          </p>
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
            const tabBg = stack.dueCount === 0 ? 'var(--c-good)' : (TAB_COLORS[stack.tabColor] ?? 'var(--accent)');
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
                  <div className="folder-tab" style={{ background: tabBg }}>
                    {stack.dueCount > 0 ? `${stack.dueCount} due` : 'clear'}
                  </div>
                </div>
                <div className="folder-sheet" />
                <div className="folder-front">
                  <div className="flex flex-col gap-1">
                    <div className="text-[19px] font-bold tracking-tight leading-snug">{stack.name}</div>
                    <div className="text-xs font-medium tabular-nums" style={{ color: 'var(--ink-3)' }}>
                      {stack.totalCards} {stack.totalCards === 1 ? 'card' : 'cards'}
                    </div>
                  </div>
                  <div
                    className="flex items-center justify-between pt-3 border-t"
                    style={{ borderColor: 'var(--line)' }}
                  >
                    <div className="flex gap-[3px]" title="Card maturity">
                      {Array.from({ length: 7 }).map((_, i) => (
                        <span
                          key={i}
                          className="w-[5px] h-[10px] rounded-[2px]"
                          style={{ background: i < stack.ticks ? 'var(--c-good)' : 'var(--line-strong)' }}
                        />
                      ))}
                    </div>
                    <button
                      className="index-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        playClick(360);
                        onOpenIndex(stack);
                      }}
                    >
                      Index
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {stacks.length > 0 && !creating && (
        <div className="flex justify-end">
          <button className="t-btn" onClick={() => setCreating(true)}>
            + New Stack
          </button>
        </div>
      )}

      {creating && (
        <ModalPortal>
          <div
            className="sheet-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4"
            style={{ background: 'rgba(0, 0, 0, 0.35)' }}
            onClick={() => setCreating(false)}
          >
            <form
              className="sheet-panel w-full max-w-sm rounded-2xl p-5 flex flex-col gap-4"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleCreateStack}
            >
              <div className="text-base font-bold">New Stack</div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                  Name
                </label>
                <input
                  className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Phrasal Verbs, Networking, History…"
                  autoFocus
                  required
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                  Tag Color
                </label>
                <div className="flex items-center gap-2.5">
                  {Object.entries(TAB_COLORS).map(([key, color]) => (
                    <button
                      key={key}
                      type="button"
                      className="w-7 h-7 rounded-full cursor-pointer border-0"
                      style={{
                        background: color,
                        outline: newColor === key ? '2px solid var(--ink)' : 'none',
                        outlineOffset: 2,
                      }}
                      onClick={() => setNewColor(key)}
                      aria-label={`Tag color ${key}`}
                    />
                  ))}
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" className="t-btn" onClick={() => setCreating(false)}>
                  Cancel
                </button>
                <button type="submit" className="t-btn primary">
                  Create Stack
                </button>
              </div>
            </form>
          </div>
        </ModalPortal>
      )}
    </section>
  );
}
