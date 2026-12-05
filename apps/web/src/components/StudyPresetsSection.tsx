import { useCallback, useEffect, useRef, useState } from 'react';
import { rememberPresets, settingsData } from '../lib/settingsData';
import { apiFetch, type StudyPreset } from '../lib/api';
import { MenuButton } from './MenuButton';
import { NumberField, Reveal } from './Field';

type NameMode = 'add' | 'clone' | 'rename' | null;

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
  // The panel below the preset row keeps its last content while it closes.
  const lastMode = useRef<NameMode>(null);
  if (nameMode) lastMode.current = nameMode;
  const shownMode = confirmDelete ? null : (nameMode ?? lastMode.current);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (nameMode) nameInput.current?.focus({ preventScroll: true });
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
    setConfirmDelete(false);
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
          <label className="text-sm font-semibold shrink-0" htmlFor="preset-select">
            Preset
          </label>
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
                  : [{ label: 'Delete…', onSelect: () => { setNameMode(null); setConfirmDelete(true); }, danger: true }]),
              ]}
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.9" />
                <circle cx="12" cy="12" r="1.9" />
                <circle cx="19" cy="12" r="1.9" />
              </svg>
            </MenuButton>
            <select
              id="preset-select"
              className="t-select setting-select preset-select"
              value={selected.id}
              onChange={(e) => {
                setSelectedId(e.target.value);
                setNameMode(null);
                setConfirmDelete(false);
              }}
            >
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.stackCount} stack{p.stackCount === 1 ? '' : 's'})
                </option>
              ))}
            </select>
          </div>
        </div>

        <Reveal open={!!nameMode || confirmDelete}>
        <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--line)', background: 'var(--well)' }}>
          {shownMode ? (
            <form className="flex items-center gap-2" onSubmit={submitName}>
              <input
                className="t-input flex-1 min-w-0"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                maxLength={40}
                ref={nameInput}
                placeholder={shownMode === 'add' ? 'Name of the new preset' : 'Preset name'}
                aria-label={shownMode === 'add' ? 'Name of the new preset' : shownMode === 'clone' ? 'Name of the copy' : 'New name'}
                required
              />
              <button type="button" className="t-btn" onClick={() => setNameMode(null)}>
                Cancel
              </button>
              <button type="submit" className="t-btn primary" disabled={busy || !nameDraft.trim()}>
                {shownMode === 'rename' ? 'Rename' : shownMode === 'clone' ? 'Copy' : 'Add Preset'}
              </button>
            </form>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm min-w-0">
                Delete {selected.name}?
                {selected.stackCount > 0 && (
                  <span style={{ color: 'var(--ink-2)' }}> Its stacks will use Default.</span>
                )}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button type="button" className="t-btn" onClick={() => setConfirmDelete(false)}>
                  Keep
                </button>
                <button
                  type="button"
                  className="t-btn primary"
                  disabled={busy}
                  style={
                    {
                      background: 'var(--c-again)',
                      '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)',
                    } as React.CSSProperties
                  }
                  onClick={deleteSelected}
                >
                  Delete
                </button>
              </div>
            </div>
          )}
        </div>
        </Reveal>

        <NumberSetting
          key={`${selected.id}-new`}
          label="New Cards per Day"
          value={selected.newPerDay}
          min={0}
          max={9999}
          onSave={(v) => saveOption({ newPerDay: v })}
        />
        <NumberSetting
          key={`${selected.id}-reviews`}
          label="Reviews per Day"
          value={selected.reviewsPerDay}
          min={0}
          max={9999}
          onSave={(v) => saveOption({ reviewsPerDay: v })}
        />
        <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
          <label className="text-sm font-semibold" htmlFor="preset-retention">
            Desired Retention
          </label>
          <select
            id="preset-retention"
            className="t-select setting-select"
            value={String(selected.desiredRetention)}
            onChange={(e) => saveOption({ desiredRetention: Number(e.target.value) })}
          >
            {retentionChoices.map((r) => (
              <option key={r} value={String(r)}>
                {Math.round(r * 100)}%{r === 0.9 ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </div>
        <NumberSetting
          key={`${selected.id}-interval`}
          label="Maximum Interval"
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
        onChange={setDraft}
        onBlur={commit}
        onEnter={() => (document.activeElement as HTMLElement | null)?.blur()}
      />
    </div>
  );
}
