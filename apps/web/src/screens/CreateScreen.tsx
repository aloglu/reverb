import { useRef, useState } from 'react';
import { hasClozeBlanks } from '@reverb/shared';
import { apiFetch, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';

interface CreateScreenProps {
  stacks: StackSummary[];
  aiEnabled: boolean;
  onBack: () => void;
  onCardAdded: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function CreateScreen({ stacks, aiEnabled, onBack, onCardAdded, onToast }: CreateScreenProps) {
  const [mode, setMode] = useState<'manual' | 'ai'>('manual');
  const [stackId, setStackId] = useState(stacks[0]?.id ?? '');
  const [front, setFront] = useState('');
  const [back, setBack] = useState('');
  const [hint, setHint] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [saving, setSaving] = useState(false);

  const frontRef = useRef<HTMLInputElement>(null);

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

  async function saveCard(keepOpen: boolean) {
    if (!front.trim()) {
      onToast('Enter the front of the card first');
      return;
    }
    let targetStackId = stackId || stacks[0]?.id;
    if (!targetStackId) {
      const created = await apiFetch<{ id: string }>('/api/stacks', {
        method: 'POST',
        body: JSON.stringify({ name: 'General', tabColor: 'accent' }),
      });
      targetStackId = created.id;
      setStackId(created.id);
    }

    setSaving(true);
    try {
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
          tags,
        }),
      });
      playClick(520);
      setFront('');
      setBack('');
      setHint('');
      setTagsInput('');
      await onCardAdded();
      if (keepOpen) {
        onToast('Card added — ready for next');
        frontRef.current?.focus();
      } else {
        onToast('Card added');
        onBack();
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="w-full max-w-[760px] mx-auto px-4 sm:px-9 pt-2 pb-10 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
          <button className="t-btn" onClick={onBack}>
            ← Back
          </button>
          <h1 className="text-lg font-bold tracking-tight">Create Cards</h1>
        </div>

        {aiEnabled && (
          <div className="seg-rail">
            <button
              className={`seg-tab ${mode === 'manual' ? 'active' : ''}`}
              style={mode === 'manual' ? { background: 'var(--surface)' } : undefined}
              onClick={() => setMode('manual')}
            >
              Manual
            </button>
            <button
              className={`seg-tab ${mode === 'ai' ? 'active' : ''}`}
              style={mode === 'ai' ? { background: 'var(--surface)' } : undefined}
              onClick={() => setMode('ai')}
            >
              AI Assist
            </button>
          </div>
        )}
      </div>

      {mode === 'manual' ? (
        <div
          className="rounded-2xl p-5 flex flex-col gap-4"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Front (wrap {'{{words}}'} for Cloze)
              </label>
              <button
                type="button"
                className="text-xs font-semibold border-0 bg-transparent cursor-pointer"
                style={{ color: 'var(--accent)' }}
                onClick={wrapSelectionAsCloze}
              >
                Make blank
              </button>
            </div>
            <input
              ref={frontRef}
              className="w-full rounded-xl px-3 py-2.5 text-sm outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={front}
              onChange={(e) => setFront(e.target.value)}
              placeholder="We had to {{gloss over}} the details…"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Back
            </label>
            <textarea
              className="w-full rounded-xl px-3 py-2.5 text-sm outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              rows={3}
              value={back}
              onChange={(e) => setBack(e.target.value)}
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
            <select
              className="rounded-xl px-3 py-2 text-xs font-semibold outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={stackId || stacks[0]?.id || ''}
              onChange={(e) => setStackId(e.target.value)}
            >
              {stacks.length === 0 ? (
                <option value="">General (auto-created)</option>
              ) : (
                stacks.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))
              )}
            </select>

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
        <div
          className="rounded-2xl p-6 text-sm"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink-2)' }}
        >
          AI Assist drafting and staging queue will be wired in M5.
        </div>
      )}
    </section>
  );
}
