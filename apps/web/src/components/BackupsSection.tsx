import { useEffect, useRef, useState } from 'react';
import { apiFetch, downloadBackupFile } from '../lib/api';
import { rememberBackups, settingsData } from '../lib/settingsData';
import { Reveal } from './Field';
import { Select } from './Select';
import { ItemList, ListIcons, ListItem } from './ItemList';
import { SheetModal } from './ModalPortal';
import { Icon } from '../screens/create/icons';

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
  /** The last automatic backup failed. Null when it worked. */
  failure: { at: number; reason: string } | null;
}
interface Checked {
  id: string;
  fileName: string;
  createdAt: string;
  appVersion: string;
  counts: { members: number; stacks: number; cards: number; answers: number; images: number; drafts: number; trashEvents: number };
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

const n = (v: number) => v.toLocaleString();
const plural = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`;

/**
 * Settings → Data for the admin: back up, automatic backups, restore.
 * The server does the work; see apps/server/src/services/backup.ts.
 */
export function BackupsSection({ onToast }: { onToast: (msg: string) => void }) {
  const [list, setList] = useState<BackupList | null>(() => settingsData().backups as BackupList | null);
  const [saving, setSaving] = useState(false);
  const listRequest = useRef(0);
  const [making, setMaking] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [backupsError, setBackupsError] = useState('');
  const backupsHeading = useRef<HTMLHeadingElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!backupsError) return;
    const panel = backupsHeading.current?.closest<HTMLElement>('[role="dialog"]');
    if (panel) panel.scrollTop = 0;
  }, [backupsError]);

  const load = async () => {
    const id = ++listRequest.current;
    const cache = settingsData();
    const next = await apiFetch<BackupList>('/api/backups').catch(() => null);
    if (!next || id !== listRequest.current || cache !== settingsData()) return;
    rememberBackups(next);
    setList(next);
  };
  useEffect(() => {
    void load();
  }, []);

  const downloadBackup = async (name: string, createdNow = false) => {
    setDownloading(name);
    if (!createdNow) setBackupsError('');
    try {
      const outcome = await downloadBackupFile(name);
      if (outcome === 'gesture-expired') {
        if (createdNow) {
          onToast('Backup saved. Open Saved Backups to share it.');
        } else {
          setBackupsError('Tap Download again to open the share sheet.');
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'The backup download failed.';
      if (createdNow) onToast(msg);
      else setBackupsError(msg);
    } finally {
      setDownloading((cur) => (cur === name ? null : cur));
    }
  };

  const makeBackup = async () => {
    setMaking(true);
    try {
      const made = await apiFetch<{ name: string }>('/api/backups', { method: 'POST' });
      await load();
      await downloadBackup(made.name, true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'The backup failed.');
    } finally {
      setMaking(false);
    }
  };

  const saveSettings = async (next: BackupSettings) => {
    if (!list || saving) return;
    listRequest.current++;
    setSaving(true);
    const before = list;
    setList({ ...list, settings: next });
    try {
      await apiFetch('/api/backups/settings', { method: 'PUT', body: JSON.stringify(next) });
      await load();
    } catch (err) {
      setList(before);
      onToast(err instanceof Error ? err.message : 'The setting was not saved.');
    } finally {
      setSaving(false);
    }
  };

  const checkFile = async (file: File) => {
    const previousId = checked?.id ?? null;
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
      setChecked(null);
      onToast(err instanceof Error ? err.message : 'The backup could not be checked.');
    } finally {
      if (previousId) void apiFetch(`/api/backups/inspect/${previousId}`, { method: 'DELETE' }).catch(() => undefined);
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
    let res: Response | null = null;
    try {
      res = await fetch(`/api/backups/restore/${checked.id}`, { method: 'POST', credentials: 'same-origin' });
    } catch {
      // No answer: the connection closed (a proxy time limit, a lost signal).
    }
    const data = res ? await res.json().catch(() => null) : null;
    // A clear answer from reverb: done, or a reason why not.
    if (res?.ok) return window.location.assign('/'); // Everyone is signed out: start again at sign-in.
    // A refusal (a bad file, busy, or the session ended): the restore did not start.
    if (res && [400, 401, 403, 409].includes(res.status)) {
      setRestoring(false);
      return onToast(typeof data?.error === 'string' && res.status !== 401 ? data.error : 'Sign in again, then restore the backup.');
    }
    // No clear answer: the restore may still run. Ask until it ends. The
    // server is in restore mode for all of a restore, so:
    // 503: still restoring. 401: done, everyone signed out. 200: no change.
    let unchanged = false;
    for (let i = 0; i < 900; i++) {
      await new Promise((r) => window.setTimeout(r, 2000));
      if (!mounted.current) return; // The page closed: nobody waits for the answer.
      const now = await fetch('/api/backups', { credentials: 'same-origin' }).catch(() => null);
      // 502, 503, 504 and 52x come from a proxy (or reverb's restore mode): ask again.
      if (!now || [502, 503, 504].includes(now.status) || (now.status >= 520 && now.status <= 529)) continue;
      if (now.status === 401) return window.location.assign('/');
      unchanged = now.ok;
      break;
    }
    setRestoring(false);
    onToast(unchanged ? 'The restore failed. Your data did not change.' : 'The restore failed. Check the server log.');
  };

  const settings = list?.settings;
  const c = checked?.counts;

  return (
    <>
      <div className="border-b" style={{ borderColor: 'var(--line)' }}>
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold">Auto Backups</div>
            {/* Even pace: only the top of this line's room moves the rows below (the dropdown holds the
                row's height), and a spring would make that part one frame. */}
            <Reveal open={settings?.frequency !== 'off'} className="reveal-even">
              <div className="text-xs pt-0.5" style={{ color: 'var(--ink-3)' }}>
                Saved at 3&nbsp;AM.
              </div>
            </Reveal>
          </div>
          <Select
            ariaLabel="Auto Backups"
            value={settings?.frequency ?? 'daily'}
            disabled={!settings || saving || making}
            onChange={(v) => settings && saveSettings({ ...settings, frequency: v as BackupSettings['frequency'] })}
            options={[
              { value: 'daily', label: 'Daily' },
              { value: 'weekly', label: 'Weekly' },
              { value: 'off', label: 'Off' },
            ]}
          />
        </div>
        {list?.failure && (
          <p role="status" className="px-4 pb-3 text-xs font-semibold leading-relaxed" style={{ color: 'var(--c-again)' }}>
            The automatic backup failed ({formatWhen(list.failure.at)}). {list.failure.reason}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
        <div className="text-sm font-semibold">Keep</div>
        <Select
          ariaLabel="Keep"
          value={String(settings?.keep ?? 7)}
          disabled={!settings || saving || making}
          onChange={(v) => settings && saveSettings({ ...settings, keep: Number(v) })}
          options={(list?.keepChoices ?? [7]).map((k) => ({ value: String(k), label: `${k} newest` }))}
        />
      </div>

      {list && list.backups.length > 0 && (
        <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
          <div className="text-sm font-semibold">
            Saved Backups
            <span className="row-count tabular-nums">{list.backups.length}</span>
          </div>
          <button
            type="button"
            className="t-btn shrink-0"
            aria-haspopup="dialog"
            onClick={() => {
              setBackupsError('');
              setBackupsOpen(true);
            }}
          >
            Open
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
        <div className="text-sm font-semibold">Export</div>
        <button type="button" className="t-btn shrink-0" onClick={makeBackup} disabled={making || saving}>
          {making ? 'Preparing…' : 'Export Backup'}
        </button>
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
        <button type="button" className="t-btn shrink-0" disabled={checking || restoring} onClick={() => fileInput.current?.click()}>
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
                {c.drafts > 0 && <> · {plural(c.drafts, 'draft')}</>}
                {c.trashEvents > 0 && <> · {plural(c.trashEvents, 'group')} in Trash</>}
                {checked.missingImages > 0 && ` (${n(checked.missingImages)} missing)`}
              </span>
              <span className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
                <b style={{ color: 'var(--ink)' }}>This replaces all data on this server.</b> reverb first saves a backup
                of the current data, so you can undo this. Everyone must sign in again.
              </span>
              <div className="flex justify-end gap-1.5 pt-1">
                <button type="button" className="t-btn" onClick={cancel} disabled={checking || restoring}>
                  Cancel
                </button>
                <button type="button" className="t-btn primary" style={RED} onClick={restore} disabled={checking || restoring}>
                  {restoring ? 'Restoring…' : 'Restore This Backup'}
                </button>
              </div>
            </>
          )}
        </div>
      </Reveal>

      <SheetModal
        open={backupsOpen}
        ariaLabel="Saved Backups"
        onClose={() => {
          setBackupsOpen(false);
          setBackupsError('');
        }}
        maxWidthClass="max-w-lg"
      >
        <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
          <h2 ref={backupsHeading} className="text-lg font-bold">
            Saved Backups
          </h2>
          <button
            type="button"
            className="t-btn icon-only"
            aria-label="Close"
            onClick={() => {
              setBackupsOpen(false);
              setBackupsError('');
            }}
          >
            <Icon name="x" />
          </button>
        </div>
        <Reveal open={!!backupsError}>
          <p className="lib-note" role="alert">
            {backupsError}
          </p>
        </Reveal>
        {list && list.backups.length > 0 && (
          <div className="pop-list">
            <ItemList label="Saved backups">
              {list.backups.map((b) => (
                <ListItem
                  key={b.name}
                  icon={KIND_ICON[b.kind]}
                  title={<span className="tabular-nums">{formatWhen(b.createdAt)}</span>}
                  detail={`${KIND[b.kind]} · ${formatSize(b.bytes)}`}
                  titleAttr={b.name}
                  actions={
                    <button
                      type="button"
                      className="t-btn icon-only"
                      disabled={downloading === b.name}
                      onClick={() => void downloadBackup(b.name)}
                      aria-label={`Download ${b.name}`}
                      title="Download"
                    >
                      {ListIcons.download}
                    </button>
                  }
                />
              ))}
            </ItemList>
          </div>
        )}
      </SheetModal>
    </>
  );
}
