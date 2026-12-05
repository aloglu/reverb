import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api';
import { playClick } from '../lib/sound';
import { SheetModal } from './ModalPortal';
import { isHexColor, resolveTagInk, TAG_COLOR_PRESETS } from '../lib/tagColors';

interface NewStackSheetProps {
  open: boolean;
  onClose: () => void;
  onCreated: () => Promise<void>;
  onToast: (msg: string) => void;
}

/** The New Stack sheet. The Add key opens it from any screen. */
export function NewStackSheet({ open, onClose, onCreated, onToast }: NewStackSheetProps) {
  const [submitting, setSubmitting] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState('accent');
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    // Each open starts empty: a name or colour from a closed, unsaved sheet does not stay.
    // (The reset is on open, not on close, so the closing sheet keeps its content during its exit.)
    setNewName('');
    setNewColor('accent');
    if (window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) {
      const raf = window.requestAnimationFrame(() => nameInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [open]);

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
      onClose();
      await onCreated();
      onToast('Stack created');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create stack');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SheetModal open={open} ariaLabel="New Stack" onClose={onClose} maxWidthClass="max-w-sm">
      <form className="flex flex-col gap-4" onSubmit={handleCreateStack}>
        <div className="text-base font-bold">New Stack</div>
        <div className="flex flex-col gap-1">
          <label htmlFor="new-stack-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
            Name
          </label>
          <input
            id="new-stack-name"
            ref={nameInputRef}
            className="t-input w-full"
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
          <button type="button" className="t-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="t-btn primary" disabled={submitting}>
            {submitting ? 'Creating…' : 'Create Stack'}
          </button>
        </div>
      </form>
    </SheetModal>
  );
}
