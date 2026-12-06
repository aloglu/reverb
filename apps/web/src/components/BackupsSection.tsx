import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api';
import { Reveal } from './Field';
import { Select } from './Select';
import { ItemList, ListIcons, ListItem } from './ItemList';

interface BackupInfo {
  name: string;
  kind: 'auto' | 'manual' | 'before-restore';
  bytes: number;
  createdAt: number;
}
interface BackupSettings {
  frequency: 'off' | 'daily' | 'weekly';
  keep: number;
}
interface BackupList {
  backups: BackupInfo[];
  settings: BackupSettings;
  keepChoices: number[];
}
interface Checked {
  id: string;
  fileName: string;
  createdAt: string;
  appVersion: string;
  counts: { members: number; stacks: number; cards: number; answers: number; images: number };
  missingImages: number;
}

const RED = {
  background: 'var(--c-again)',
  '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)',
} as React.CSSProperties;

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function formatWhen(ms: number, now = new Date()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const that = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day - that) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  const date = d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
  return `${date}, ${time}`;
}

const KIND: Record<BackupInfo['kind'], string> = { auto: 'Automatic', manual: 'Made by hand', 'before-restore': 'Before a restore' };
const KIND_ICON = { auto: ListIcons.clock, manual: ListIcons.box, 'before-restore': ListIcons.undo };

/** Backups the list shows before "Show all". */
const SHOWN = 5;
const n = (v: number) => v.toLocaleString();
const plural = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`;

/** Start a browser download of a saved backup. */
function download(name: string) {
  const a = document.createElement('a');
  a.href = `/api/backups/${encodeURIComponent(name)}`;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * Settings → Data for the admin: back up, automatic backups, restore.
 * The server does the work; see apps/server/src/services/backup.ts.
 */
export function BackupsSection({ onToast }: { onToast: (msg: string) => void }) {
  const [list, setList] = useState<BackupList | null>(null);
  const [making, setMaking] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = () =>
    apiFetch<BackupList>('/api/backups')
      .then(setList)
      .catch(() => undefined);
  useEffect(() => {
    void load();
  }, []);

  const makeBackup = async () => {
    setMaking(true);
    try {
      const made = await apiFetch<{ name: string }>('/api/backups', { method: 'POST' });
      download(made.name);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'The backup failed.');
    } finally {
      setMaking(false);
    }
  };

  const saveSettings = async (next: BackupSettings) => {
    if (!list) return;
    const before = list;
    setList({ ...list, settings: next });
    try {
      await apiFetch('/api/backups/settings', { method: 'PUT', body: JSON.stringify(next) });
    } catch (err) {
      setList(before);
      onToast(err instanceof Error ? err.message : 'The setting was not saved.');
    }
  };

  const checkFile = async (file: File) => {
    setChecking(true);
    try {
      const res = await fetch('/api/backups/inspect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/zip' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data?.error === 'string' ? data.error : 'The backup could not be checked.');
      setChecked({ ...(data as Omit<Checked, 'fileName'>), fileName: file.name });
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'The backup could not be checked.');
    } finally {
      setChecking(false);
    }
  };

  const cancel = () => {
    if (checked) void apiFetch(`/api/backups/inspect/${checked.id}`, { method: 'DELETE' }).catch(() => undefined);
    setChecked(null);
  };

  const restore = async () => {
    if (!checked) return;
    setRestoring(true);
    try {
      await apiFetch(`/api/backups/restore/${checked.id}`, { method: 'POST' });
      // Everyone is signed out now: start again at the sign-in page.
      window.location.assign('/');
    } catch (err) {
      setRestoring(false);
      onToast(err instanceof Error ? err.message : 'The restore failed.');
    }
  };

  const settings = list?.settings;
  const c = checked?.counts;

  return (
    <>
      <div className="border-b" style={{ borderColor: 'var(--line)' }}>
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="text-sm font-semibold">
            Backups
            {list && list.backups.length > 0 && <span className="row-count tabular-nums">{list.backups.length}</span>}
          </div>
          <button className="t-btn shrink-0" onClick={makeBackup} disabled={making}>
            {making ? 'Preparing…' : 'Export Backup'}
          </button>
        </div>
        {list && list.backups.length > 0 && (
          <>
            <ItemList label="Saved backups">
              {list.backups.slice(0, showAll ? undefined : SHOWN).map((b) => (
                <ListItem
                  key={b.name}
                  icon={KIND_ICON[b.kind]}
                  title={<span className="tabular-nums">{formatWhen(b.createdAt)}</span>}
                  detail={`${KIND[b.kind]} · ${formatSize(b.bytes)}`}
                  titleAttr={b.name}
                  actions={
                    <button className="t-btn icon-only" onClick={() => download(b.name)} aria-label={`Download ${b.name}`} title="Download">
                      {ListIcons.download}
                    </button>
                  }
                />
              ))}
            </ItemList>
            {list.backups.length > SHOWN && (
              <button className="text-link text-xs item-list-more" onClick={() => setShowAll(!showAll)}>
                {showAll ? 'Show fewer' : `Show all ${list.backups.length}`}
              </button>
            )}
          </>
        )}
      </div>

      <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
        <div className="min-w-0">
          <div className="text-sm font-semibold">Automatic Backups</div>
          {/* Even pace: only the top of this line's room moves the rows below (the dropdown holds the
              row's height), and a spring would make that part one frame. */}
          <Reveal open={settings?.frequency !== 'off'} className="reveal-even">
            <div className="text-xs pt-0.5" style={{ color: 'var(--ink-3)' }}>
              Saved on this server at 3&nbsp;AM.
            </div>
          </Reveal>
        </div>
        <Select
          ariaLabel="Automatic Backups"
          value={settings?.frequency ?? 'daily'}
          disabled={!settings}
          onChange={(v) => settings && saveSettings({ ...settings, frequency: v as BackupSettings['frequency'] })}
          options={[
            { value: 'daily', label: 'Daily' },
            { value: 'weekly', label: 'Weekly' },
            { value: 'off', label: 'Off' },
          ]}
        />
      </div>
      <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
        <div className="text-sm font-semibold">Keep</div>
        <Select
          ariaLabel="Keep"
          value={String(settings?.keep ?? 7)}
          disabled={!settings}
          onChange={(v) => settings && saveSettings({ ...settings, keep: Number(v) })}
          options={(list?.keepChoices ?? [7]).map((k) => ({ value: String(k), label: `${k} newest` }))}
        />
      </div>

      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="text-sm font-semibold">Restore</div>
        <input
          ref={fileInput}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void checkFile(file);
          }}
        />
        <button className="t-btn shrink-0" disabled={checking || restoring} onClick={() => fileInput.current?.click()}>
          {checking ? 'Checking…' : 'Choose Backup…'}
        </button>
      </div>
      <Reveal open={!!checked}>
        <div className="flex flex-col gap-2 px-4 pt-3 pb-3.5 border-t" style={{ background: 'var(--surface-2)', borderColor: 'var(--line)' }}>
          {checked && c && (
            <>
              <span className="text-[13px] font-bold" style={{ color: 'var(--c-good)' }}>
                ✓ This is a complete reverb backup
              </span>
              <span className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
                {checked.fileName} · made {formatWhen(Date.parse(checked.createdAt))} · reverb {checked.appVersion}
                <br />
                {plural(c.members, 'member')} · {plural(c.stacks, 'stack')} · {plural(c.cards, 'card')} ·{' '}
                {plural(c.answers, 'answer')} · {plural(c.images, 'image')}
                {checked.missingImages > 0 && ` (${n(checked.missingImages)} missing)`}
              </span>
              <span className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
                <b style={{ color: 'var(--ink)' }}>This replaces all data on this server.</b> reverb first saves a backup
                of the current data, so you can undo this. Everyone must sign in again.
              </span>
              <div className="flex justify-end gap-1.5 pt-1">
                <button className="t-btn" onClick={cancel} disabled={restoring}>
                  Cancel
                </button>
                <button className="t-btn primary" style={RED} onClick={restore} disabled={restoring}>
                  {restoring ? 'Restoring…' : 'Restore This Backup'}
                </button>
              </div>
            </>
          )}
        </div>
      </Reveal>
    </>
  );
}
