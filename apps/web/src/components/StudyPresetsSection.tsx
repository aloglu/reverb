import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, type StudyPreset } from '../lib/api';

type NameMode = 'add' | 'clone' | 'rename' | null;

/**
 * Study options presets, as in Anki: each stack uses one preset, and a change
 * here changes every stack that uses it. The Default preset cannot be deleted.
 */
export function StudyPresetsSection({ onToast, stacksVersion }: { onToast: (msg: string) => void; stacksVersion?: unknown }) {
  const [presets, setPresets] = useState<StudyPreset[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [nameMode, setNameMode] = useState<NameMode>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (select?: string) => {
    const res = await apiFetch<{ presets: StudyPreset[] }>('/api/presets');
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

  // Stack counts per preset change when stacks change; an Anki import also adds presets.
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
        onToast(nameMode === 'clone' ? 'Preset cloned' : 'Preset added');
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

  async function resetFsrsSettings() {
    if (!selected || busy) return;
    setBusy(true);
    try {
      await apiFetch(`/api/presets/${encodeURIComponent(selected.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ fsrsWeights: null }),
      });
      setPresets((list) => list.map((p) => (p.id === selected.id ? { ...p, customFsrs: false } : p)));
      onToast('The preset now uses the default FSRS settings');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the preset');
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
        <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
          <label className="text-sm font-semibold" htmlFor="preset-select">
            Preset
          </label>
          <select
            id="preset-select"
            className="t-select setting-select"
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

        <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
          {nameMode ? (
            <form className="flex items-center gap-2" onSubmit={submitName}>
              <input
                className="t-input flex-1 min-w-0"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                maxLength={40}
                placeholder="Preset name"
                aria-label="Preset name"
                autoFocus
                required
              />
              <button type="button" className="t-btn" onClick={() => setNameMode(null)}>
                Cancel
              </button>
              <button type="submit" className="t-btn primary" disabled={busy || !nameDraft.trim()}>
                {nameMode === 'rename' ? 'Rename' : nameMode === 'clone' ? 'Clone' : 'Add'}
              </button>
            </form>
          ) : confirmDelete ? (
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
          ) : (
            <div className="flex items-center justify-end gap-1.5 flex-wrap">
              <button type="button" className="t-btn" onClick={() => startName('add')}>
                Add
              </button>
              <button type="button" className="t-btn" onClick={() => startName('clone')}>
                Clone
              </button>
              <button type="button" className="t-btn" onClick={() => startName('rename')}>
                Rename
              </button>
              {!selected.isDefault && (
                <button type="button" className="t-btn" onClick={() => setConfirmDelete(true)}>
                  Delete
                </button>
              )}
            </div>
          )}
        </div>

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
          label="Maximum Reviews per Day"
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
          label="Maximum Interval (days)"
          value={selected.maximumIntervalDays}
          min={1}
          max={36500}
          onSave={(v) => saveOption({ maximumIntervalDays: v })}
        />
        {selected.customFsrs && (
          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="min-w-0">
              <div className="text-sm font-semibold">FSRS Settings</div>
              <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
                From Anki. They keep your imported intervals as Anki had them.
              </div>
            </div>
            <button type="button" className="t-btn shrink-0" disabled={busy} onClick={resetFsrsSettings}>
              Use Defaults
            </button>
          </div>
        )}
        <p className="px-4 py-3 text-xs" style={{ color: 'var(--ink-3)' }}>
          Every stack that uses this preset gets these options. Choose a stack&rsquo;s preset, or set limits for one
          stack, in Edit Stack. New cards also count toward the review limit. Study All uses the Default limits for
          its total. A new day starts at 4 AM.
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
  onSave,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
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
    <label className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
      <span className="text-sm font-semibold">{label}</span>
      <input
        className="t-input no-spinner w-24 font-semibold tabular-nums text-right"
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
    </label>
  );
}
