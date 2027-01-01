import { useCallback, useEffect, useRef, useState } from 'react';
import { rememberPresets, settingsData } from '../lib/settingsData';
import { apiFetch, type StudyPreset } from '../lib/api';
import { canAutoFocus, useHeld } from '../lib/presence';
import { MenuButton } from './MenuButton';
import { NumberField } from './Field';
import { Select } from './Select';
import { SheetModal } from './ModalPortal';
import { Warning } from './Warning';

type NameMode = 'add' | 'clone' | 'rename' | null;

/** The title and the key of the name popup. */
function nameWords(mode: NameMode, preset: string) {
  if (mode === 'clone') return { title: `Copy “${preset}”`, action: 'Copy Preset' };
  if (mode === 'rename') return { title: 'Rename Preset', action: 'Rename' };
  return { title: 'New Preset', action: 'Add Preset' };
}

/**
 * Study options presets: each stack uses one preset, and a change
 * here changes every stack that uses it. The Default preset cannot be deleted.
 */
export function StudyPresetsSection({ onToast, stacksVersion, onOpenHelp }: { onToast: (msg: string) => void; stacksVersion?: unknown; onOpenHelp?: () => void }) {
  // Settings loads the presets before it opens (lib/settingsData), so the section shows at once.
  const [presets, setPresets] = useState<StudyPreset[]>(() => settingsData().presets ?? []);
  const [selectedId, setSelectedId] = useState(() => settingsData().presets?.[0]?.id ?? '');
  const [nameMode, setNameMode] = useState<NameMode>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The popup keeps its words while it closes, also when the list already shows another preset.
  const names = useHeld(nameWords(nameMode, presets.find((p) => p.id === selectedId)?.name ?? ''), nameMode !== null);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!nameMode || !canAutoFocus()) return;
    // After the popup has taken the focus.
    const raf = window.requestAnimationFrame(() => nameInput.current?.select());
    return () => window.cancelAnimationFrame(raf);
  }, [nameMode]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (select?: string) => {
    const res = await apiFetch<{ presets: StudyPreset[] }>('/api/presets');
    rememberPresets(res.presets);
    setPresets(res.presets);
    setSelectedId((current) => {
      const want = select ?? current;
      return res.presets.some((p) => p.id === want) ? want : (res.presets[0]?.id ?? '');
    });
  }, []);

  useEffect(() => {
    load().catch(() => onToast('Could not load study options'));
    // If Settings opened offline, load again when the connection comes back.
    const retry = () => load().catch(() => {});
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [load, onToast]);

  // Stack counts per preset change when stacks change.
  const firstStacks = useRef(stacksVersion);
  useEffect(() => {
    if (firstStacks.current === stacksVersion) return;
    firstStacks.current = stacksVersion;
    load().catch(() => {});
  }, [load, stacksVersion]);

  const selected = presets.find((p) => p.id === selectedId);
  if (!selected) return null;

  async function saveOption(patch: Partial<StudyPreset>) {
    if (!selected) return;
    setPresets((list) => list.map((p) => (p.id === selected.id ? { ...p, ...patch } : p)));
    try {
      await apiFetch(`/api/presets/${encodeURIComponent(selected.id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the preset');
      await load().catch(() => {});
    }
  }

  function startName(mode: Exclude<NameMode, null>) {
    if (!selected) return;
    setNameMode(mode);
    setNameDraft(mode === 'rename' ? selected.name : mode === 'clone' ? `${selected.name} copy` : '');
  }

  async function submitName(e: React.FormEvent) {
    e.preventDefault();
    const name = nameDraft.trim();
    if (!selected || !name || busy) return;
    setBusy(true);
    try {
      if (nameMode === 'rename') {
        await apiFetch(`/api/presets/${encodeURIComponent(selected.id)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
        await load();
        onToast('Preset renamed');
      } else {
        const res = await apiFetch<{ preset: StudyPreset }>('/api/presets', {
          method: 'POST',
          body: JSON.stringify(nameMode === 'clone' ? { name, cloneFrom: selected.id } : { name }),
        });
        await load(res.preset.id);
        onToast(nameMode === 'clone' ? 'Preset copied' : 'Preset added');
      }
      setNameMode(null);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the preset');
    } finally {
      setBusy(false);
    }
  }

  async function deleteSelected() {
    if (!selected || busy) return;
    setBusy(true);
    try {
      await apiFetch(`/api/presets/${encodeURIComponent(selected.id)}`, { method: 'DELETE' });
      setConfirmDelete(false);
      await load(presets.find((p) => p.isDefault)?.id);
      onToast(
        selected.stackCount > 0
          ? `Preset deleted. ${selected.stackCount} stack${selected.stackCount === 1 ? '' : 's'} now use Default.`
          : 'Preset deleted',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete the preset');
    } finally {
      setBusy(false);
    }
  }

  const retentionChoices = [...new Set([0.8, 0.85, 0.9, 0.95, selected.desiredRetention])].sort((a, b) => a - b);

  return (
    <div id="settings-study" className="settings-section">
      <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
        Study
      </div>
      <div
        className="rounded-2xl overflow-hidden"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
          <span className="text-sm font-semibold shrink-0">Preset</span>
          <div className="flex items-center gap-1.5 min-w-0">
            {/* The actions sit before the list: they act on the preset the list shows. */}
            <MenuButton
              label="Preset actions"
              className="icon-only"
              align="start"
              items={[
                { label: 'New Preset…', onSelect: () => startName('add') },
                { label: `Copy “${selected.name}”…`, onSelect: () => startName('clone') },
                { label: 'Rename…', onSelect: () => startName('rename') },
                ...(selected.isDefault
                  ? []
                  : [{ label: 'Delete…', onSelect: () => setConfirmDelete(true), danger: true }]),
              ]}
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.9" />
                <circle cx="12" cy="12" r="1.9" />
                <circle cx="19" cy="12" r="1.9" />
              </svg>
            </MenuButton>
            <Select
              id="preset-select"
              ariaLabel="Preset"
              value={selected.id}
              onChange={setSelectedId}
              options={presets.map((p) => ({
                value: p.id,
                label: p.name,
                detail: `${p.stackCount} stack${p.stackCount === 1 ? '' : 's'}`,
              }))}
            />
          </div>
        </div>

        <NumberSetting
          key={`${selected.id}-new`}
          label="New per Day"
          value={selected.newPerDay}
          min={0}
          max={9999}
          onSave={(v) => saveOption({ newPerDay: v })}
        />
        <NumberSetting
          key={`${selected.id}-reviews`}
          label="Daily Reviews"
          value={selected.reviewsPerDay}
          min={0}
          max={9999}
          onSave={(v) => saveOption({ reviewsPerDay: v })}
        />
        <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
          <span className="text-sm font-semibold">Retention</span>
          <Select
            id="preset-retention"
            ariaLabel="Retention"
            value={String(selected.desiredRetention)}
            onChange={(v) => saveOption({ desiredRetention: Number(v) })}
            options={retentionChoices.map((r) => ({
              value: String(r),
              label: `${Math.round(r * 100)}%`,
              detail: r === 0.9 ? 'default' : undefined,
            }))}
          />
        </div>
        <NumberSetting
          key={`${selected.id}-interval`}
          label="Max Interval"
          suffix="days"
          value={selected.maximumIntervalDays}
          min={1}
          max={36500}
          onSave={(v) => saveOption({ maximumIntervalDays: v })}
        />
        <p className="px-4 py-3 text-xs" style={{ color: 'var(--ink-3)' }}>
          Stacks with the same preset share these options.{' '}
          {onOpenHelp && (
            <button type="button" className="text-link" onClick={onOpenHelp}>
              How presets work
            </button>
          )}
        </p>
      </div>

      <SheetModal open={nameMode !== null} ariaLabel={names.title} onClose={() => !busy && setNameMode(null)} maxWidthClass="max-w-sm">
        <form className="flex flex-col gap-4" onSubmit={submitName}>
          <h2 className="text-base font-bold [overflow-wrap:anywhere]">{names.title}</h2>
          <div className="flex flex-col gap-1">
            <label htmlFor="preset-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Name
            </label>
            <input
              id="preset-name"
              ref={nameInput}
              className="t-input w-full"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              maxLength={40}
              autoComplete="off"
              placeholder="Slow, Exam Week…"
              required
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="t-btn" disabled={busy} onClick={() => setNameMode(null)}>
              Cancel
            </button>
            <button type="submit" className="t-btn primary" disabled={busy || !nameDraft.trim()}>
              {names.action}
            </button>
          </div>
        </form>
      </SheetModal>

      <SheetModal open={confirmDelete} ariaLabel="Delete Preset" noFields onClose={() => !busy && setConfirmDelete(false)} maxWidthClass="max-w-sm">
        <Warning
          title={`Delete “${selected.name}”?`}
          action={busy ? 'Deleting…' : 'Delete Preset'}
          busy={busy}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void deleteSelected()}
        >
          {selected.stackCount > 0 &&
            (selected.stackCount === 1 ? 'The stack that uses it will use Default. ' : `The ${selected.stackCount} stacks that use it will use Default. `)}
          <b style={{ color: 'var(--ink)' }}>You cannot undo this.</b>
        </Warning>
      </SheetModal>
    </div>
  );
}

export function NumberSetting({
  label,
  value,
  min,
  max,
  suffix,
  onSave,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  /** The unit, shown inside the field: "min", "days". */
  suffix?: string;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  // Save when the field loses focus, so typing "150" does not save 1 and 15 first.
  function commit() {
    const parsed = Math.round(Number(draft));
    if (!Number.isFinite(parsed) || draft.trim() === '') {
      setDraft(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    setDraft(String(clamped));
    if (clamped !== value) onSave(clamped);
  }

  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
      <span className="text-sm font-semibold">{label}</span>
      <NumberField
        ariaLabel={label}
        value={draft}
        min={min}
        max={max}
        suffix={suffix}
        digits={String(max).length}
        onChange={setDraft}
        onBlur={commit}
        onEnter={() => (document.activeElement as HTMLElement | null)?.blur()}
      />
    </div>
  );
}
