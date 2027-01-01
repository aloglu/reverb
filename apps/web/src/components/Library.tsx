import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { searchKey } from '@reverb/shared';
import { ApiError, apiFetch, type StackSummary } from '../lib/api';
import { currentBoard, draftsChanged, refreshBoard, resetBatch, hasDraftEdits } from '../lib/draftBoard';
import { transitionsEnd } from '../lib/motion';
import { playClick } from '../lib/sound';
import { SheetModal } from './ModalPortal';
import { useScreenReady } from './ScreenStage';
import { ListItem, ItemLines } from './ItemList';
import { NumberSetting } from './StudyPresetsSection';
import { settingsData, rememberLibrary, type LibraryLimits } from '../lib/settingsData';
import { HistoryRow } from './History';
import { Select } from './Select';
import { Swap, SIDE } from './Swap';
import { Reveal } from './Field';
import { Icon } from '../screens/create/icons';

type Batch = {
  id: string;
  revision: number;
  title: string;
  count: number;
  source: string;
  label: string;
  stackId: string | null;
  newStackName: string | null;
  updatedAt: number;
  unfinished?: string;
};
type EventRow = {
  id: string;
  missingPreset?: boolean;
  kind: string;
  label: string;
  count: number;
  actor: string;
  expiresAt: number;
  items?: { id: string; front: string; stackId: string }[];
};
const base = '/api/library';
export const fetchDrafts = () => apiFetch<{ batches: Batch[]; libraryRevision: string | null }>(base + '/drafts');
export function useBatches(userId: string | undefined, syncLibrary: (revision: string | null) => Promise<void>) {
  const [state, set] = useState<{ owner?: string; batches: Batch[]; error?: string }>({ batches: [] });
  const sync = useEffectEvent(syncLibrary);
  useEffect(() => {
    if (!userId) {
      set({ batches: [] });
      return;
    }
    let last = 0;
    const load = () => {
      if (document.hidden) return;
      const n = ++last;
      void fetchDrafts()
        .then(async ({ batches, libraryRevision }) => {
          if (n !== last) return;
          await sync(libraryRevision).catch(() => {}); // Retry on the next poll.
          if (n !== last) return;
          set({ owner: userId, batches });
          // The open batch changed somewhere else, for example an assistant put images on it.
          const open = currentBoard();
          if (batches.some((b) => b.id === open.batchId && b.revision > (open.revision ?? 0))) void refreshBoard().catch(() => {});
        })
        .catch((e) => {
          if (n === last)
            set((old) => ({ owner: userId, batches: old.owner === userId ? old.batches : [], error: e.message }));
        });
    };
    load();
    const timer = setInterval(load, 30000);
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', load);
    window.addEventListener('drafts-changed', load);
    window.addEventListener('online', load);
    return () => {
      last++;
      clearInterval(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', load);
      window.removeEventListener('drafts-changed', load);
      window.removeEventListener('online', load);
    };
  }, [userId]);
  return { batches: state.owner === userId ? state.batches : [], ready: state.owner === userId, error: state.error };
}
function timeLeft(expiresAt: number) {
  const days = Math.max(1, Math.ceil((expiresAt - Date.now()) / 86400000));
  return days === 1 ? '1 day left' : days + ' days left';
}
function age(time: number) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  return minutes < 1
    ? 'Just now'
    : minutes < 60
      ? minutes + 'm ago'
      : minutes < 1440
        ? Math.floor(minutes / 60) + 'h ago'
        : new Date(time).toLocaleDateString();
}

type Common = { stacks: StackSummary[]; toast: (message: string) => void };
const cardCount = (n: number) => (n === 1 ? '1 card' : n + ' cards');
function matches(query: string, ...values: string[]) {
  return searchKey(values.join(' ')).includes(searchKey(query.trim()));
}

export function DraftsScreen({
  stacks,
  toast,
  onOpen,
  batches,
  error,
  ready,
}: Common & ReturnType<typeof useBatches> & { onOpen: (id: string) => void }) {
  const [query, filter] = useState('');
  const [edit, rename] = useState<Batch | null>(null);
  const [name, title] = useState('');
  const [pending, setPending] = useState<Batch | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, block] = useState(false);
  const [gone, leave] = useState('');
  const list = useRef<HTMLDivElement>(null);
  useScreenReady(ready);
  useEffect(() => {
    draftsChanged();
  }, []);
  const target = (b: Batch) => stacks.find((s) => s.id === b.stackId)?.name || b.newStackName || '';
  const shown = batches.filter((b) => matches(query, b.title, b.label, target(b)));
  function reset() {
    rename(null);
    setConfirming(false);
  }
  async function change(b: Batch, discard: boolean) {
    if (busy) return;
    if (hasDraftEdits() && currentBoard().batchId === b.id)
      return toast('Reopen this batch and save your changes first.');
    block(true);
    try {
      const path = base + '/drafts/' + encodeURIComponent(b.id);
      if (discard) {
        await apiFetch(path, { method: 'DELETE', headers: { 'X-Batch-Revision': String(b.revision) } });
        const el = list.current?.querySelector<HTMLElement>('[data-confirming="true"]');
        if (el) {
          el.classList.add('gone');
          await transitionsEnd(el);
        }
        if (currentBoard().batchId === b.id) resetBatch();
        leave(b.id);
        toast('Moved to Trash');
      } else {
        const save = (revision: number) =>
          apiFetch(path, { method: 'PATCH', body: JSON.stringify({ title: name.trim(), revision }) });
        await save(b.revision).catch(async (err) => {
          if (!(err instanceof ApiError) || err.status !== 409) throw err;
          const current = (await fetchDrafts()).batches.find((batch) => batch.id === b.id);
          if (!current || current.title !== b.title) throw err;
          await save(current.revision);
        });
      }
      reset();
      playClick(400);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      block(false);
      draftsChanged();
    }
  }
  return (
    <section className="w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-10">
      <h1 className="page-title">Drafts</h1>
      {(batches.length > 6 || query) && (
        <input
          className="t-input w-full mt-4"
          type="search"
          aria-label="Search drafts"
          placeholder="Search drafts"
          value={query}
          onChange={(e) => {
            reset();
            filter(e.target.value);
          }}
        />
      )}
      {error && (
        <div className="lib-actions">
          <b role="alert">{error}</b>
          <button className="t-btn" onClick={draftsChanged}>
            Retry
          </button>
        </div>
      )}
      <div ref={list} className="draft-inbox lib-settings mt-5">
        {shown.some((b) => b.id !== gone)
          ? shown
              .filter((b) => b.id !== gone)
              .map((b) => {
                const editing = edit?.id === b.id;
                const source =
                  b.label || (b.source === 'ai' ? 'AI Assist' : b.source === 'manual' ? 'Manual' : 'Assistant');
                return (
                  <div key={b.id} className="ix-rw" data-confirming={confirming && b.id === pending?.id}>
                    <div>
                      <ul>
                        <ListItem
                          icon={
                            <span className="stack-pile">
                              <i />
                              <i />
                              <i />
                            </span>
                          }
                          main={
                            <Swap id={editing ? 'edit' : 'view'}>
                              {editing ? (
                                <label className="item-field-hit w-full">
                                  <input
                                    className="t-input item-field w-full"
                                    aria-label="Batch title"
                                    autoFocus
                                    maxLength={80}
                                    onFocus={(e) => e.currentTarget.select()}
                                    value={name}
                                    onChange={(e) => title(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Escape') reset();
                                      if (e.key === 'Enter' && name.trim()) void change(edit, false);
                                    }}
                                  />
                                </label>
                              ) : (
                                <button
                                  className="batch-title"
                                  disabled={busy}
                                  onClick={() => {
                                    playClick(400);
                                    onOpen(b.id);
                                  }}
                                >
                                  <ItemLines
                                    title={b.title}
                                    detail={
                                      <>
                                        {[b.count ? cardCount(b.count) : 'Notes', target(b), source]
                                          .filter(Boolean)
                                          .join(' · ')}
                                        <span className="hidden sm:inline"> · {age(b.updatedAt)}</span>
                                      </>
                                    }
                                  />
                                </button>
                              )}
                            </Swap>
                          }
                          actions={
                            <Swap id={editing ? 'edit' : 'view'}>
                              <div className="flex items-center gap-2.5">
                                {editing ? (
                                  <>
                                    <button className="t-btn icon-only" aria-label="Cancel rename" onClick={reset}>
                                      <Icon name="x" />
                                    </button>
                                    <button
                                      className="t-btn icon-only primary"
                                      aria-label="Confirm rename"
                                      disabled={busy || !name.trim()}
                                      onClick={() => void change(edit, false)}
                                    >
                                      <Icon name="check" />
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      className="t-btn"
                                      aria-label={'Edit ' + b.title}
                                      disabled={busy}
                                      onClick={() => {
                                        rename(b);
                                        title(b.title);
                                      }}
                                    >
                                      Edit
                                    </button>
                                    <button
                                      className="t-btn icon-only ix-del"
                                      aria-label={'Discard ' + b.title}
                                      disabled={busy}
                                      onClick={() => {
                                        rename(null);
                                        setPending(b);
                                        setConfirming(true);
                                      }}
                                    >
                                      <Icon name="trash" />
                                    </button>
                                  </>
                                )}
                              </div>
                            </Swap>
                          }
                        />
                      </ul>
                    </div>
                  </div>
                );
              })
          : !error && (
              <div className="text-center py-9 px-3">
                <h2 className="font-bold">{!ready ? 'Loading…' : query ? 'No matches' : 'No drafts waiting'}</h2>
                {ready && !query && <p className="draft-status mt-1">Cards sent for review will appear here.</p>}
              </div>
            )}
      </div>
      <SheetModal
        open={confirming}
        ariaLabel="Move to Trash?"
        onClose={() => !busy && reset()}
        maxWidthClass="max-w-sm"
      >
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold [overflow-wrap:anywhere]">Move “{pending?.title}” to Trash?</div>
          <div className="flex justify-end gap-2">
            <button className="t-btn" disabled={busy} onClick={reset}>
              Cancel
            </button>
            <button
              className="t-btn primary danger-fill"
              disabled={busy || !pending}
              onClick={() => pending && void change(pending, true)}
            >
              Discard
            </button>
          </div>
        </div>
      </SheetModal>
    </section>
  );
}
export function TrashSection({ stacks, toast, onChange }: Common & { onChange: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const title = 'Trash';
  const [query, filter] = useState('');
  const [events, setEvents] = useState<EventRow[]>([]);
  const [item, show] = useState<EventRow | null>(null);
  const [ids, choose] = useState<string[]>([]);
  const [target, setTarget] = useState('');
  const [removal, confirm] = useState<EventRow | 'all' | null>(null);
  const view = removal ? 'delete' : item ? 'restore' : 'list';
  const [busy, working] = useState(false);
  const [error, warn] = useState('');

  // Swapping the list and details removes the focused button. Move focus
  // to the panel so Tab stays inside Trash and the next view starts at the top.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!open) return;
    const panel = heading.current?.closest<HTMLElement>('[role="dialog"]');
    if (!panel) return;
    panel.scrollTop = 0;
    panel.focus({ preventScroll: true });
  }, [open, view]);
  async function load() {
    setEvents((await apiFetch<{ events: EventRow[] }>(base + '/trash')).events);
  }
  function reset() {
    show(null);
    choose([]);
    confirm(null);
    setTarget('');
    warn('');
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    warn('');
    working(true);
    try {
      await fn();
    } catch (err) {
      warn((err as Error).message);
    } finally {
      working(false);
    }
  }

  // Open at the list's actual height. Only list/detail changes need a Swap.
  async function openTrash() {
    if (loading) return;
    setLoading(true);
    try {
      await load();
      reset();
      filter('');
      setOpen(true);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  function onClose() {
    setOpen(false);
  }
  function inspect(e: EventRow) {
    void run(async () => {
      const full = await apiFetch<EventRow>(base + '/trash/' + e.id);
      reset();
      show(full);
    });
  }
  function discard(id: string) {
    void run(async () => {
      await apiFetch(base + '/trash/' + id, {
        method: 'DELETE',
        headers: { 'X-Confirm-Delete': id },
        body: item && ids.length ? JSON.stringify({ ids }) : undefined,
      });
      await load();
      reset();
      draftsChanged();
      toast('Permanently deleted');
    });
  }
  function restore(e: EventRow) {
    void run(async () => {
      await apiFetch(base + '/trash/' + e.id + '/restore', {
        method: 'POST',
        body: JSON.stringify({
          ids: ids.length ? ids : undefined,
          stackId: target || undefined,
        }),
      });
      await load();
      reset();
      await onChange();
      draftsChanged();
      toast('Restored');
      playClick(480);
    });
  }
  return (
    <section id="settings-trash" className="settings-section">
      <h2 className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
        History and Trash
      </h2>
      <div className="lib-settings">
        <HistoryRow toast={toast} onChange={onChange} />
        <div className="notification-row">
          <span>Deleted items</span>
          <button className="t-btn" aria-haspopup="dialog" aria-busy={loading} onClick={openTrash}>
            Open Trash
          </button>
        </div>
      </div>
      <SheetModal open={open} ariaLabel={title} onClose={onClose} maxWidthClass="max-w-lg">
        <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
          <h2 ref={heading} className="text-lg font-bold">
            {title}
          </h2>
          <button className="t-btn icon-only" aria-label="Close" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
        <div className="lib-content">
          <Swap id={view} motion={(from, to) => SIDE(to === 'list' || from === 'delete' ? -1 : 1)}>
            {removal ? (
              <div className="grid grid-cols-1 gap-3 pt-4">
                {removal !== 'all' && <b className="[overflow-wrap:anywhere]">{removal.label}</b>}
                <b className="text-sm">
                  {removal === 'all'
                    ? 'Empty Trash permanently?'
                    : ids.length
                      ? 'Permanently delete ' + ids.length + ' selected?'
                      : 'Delete permanently?'}
                </b>
                <div className="lib-actions">
                  <button
                    className="t-btn"
                    disabled={busy}
                    onClick={() => {
                      warn('');
                      confirm(null);
                    }}
                  >
                    Back
                  </button>
                  <button
                    className="t-btn danger-fill primary"
                    disabled={busy}
                    onClick={() => discard(removal === 'all' ? 'all' : removal.id)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ) : item ? (
              <div className="grid grid-cols-1 gap-3 pt-4">
                <div className="min-w-0">
                  <b className="[overflow-wrap:anywhere]">{item.label}</b>
                  <p className="draft-status">
                    {cardCount(item.count)} · {item.actor} · {timeLeft(item.expiresAt)}
                  </p>
                </div>
                {item.missingPreset && !ids.length && (
                  <p className="lib-note">The previous preset is gone. This stack will use Default.</p>
                )}
                {item.items?.map((i) => (
                  <label key={i.id} className="lib-line">
                    <input
                      className="t-check"
                      type="checkbox"
                      checked={ids.includes(i.id)}
                      onChange={() => {
                        choose((prev) => (prev.includes(i.id) ? prev.filter((id) => id !== i.id) : [...prev, i.id]));
                      }}
                    />
                    <span className="truncate">{i.front || 'Picture card'}</span>
                  </label>
                ))}
                {(item.kind === 'cards' || ids.length > 0) && (
                  <Select
                    ariaLabel="Restore to"
                    kind="field"
                    options={[
                      { value: '', label: 'Original stack' },
                      ...stacks.map((s) => ({ value: s.id, label: s.name })),
                    ]}
                    value={target}
                    onChange={setTarget}
                  />
                )}
                {!!ids.length && (
                  <button className="text-link danger min-h-11" disabled={busy} onClick={() => confirm(item)}>
                    Delete selected permanently
                  </button>
                )}
                <div className="lib-actions">
                  <button className="t-btn" disabled={busy} onClick={reset}>
                    Back
                  </button>
                  <button className="t-btn primary" disabled={busy} onClick={() => restore(item)}>
                    {item.count > 1 ? 'Restore ' + (ids.length || 'all') : 'Restore'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="trash-rows">
                {(events.length > 6 || query) && (
                  <input
                    type="search"
                    className="t-input w-full my-3"
                    aria-label="Search Trash"
                    placeholder="Search Trash"
                    value={query}
                    onChange={(e) => {
                      filter(e.target.value);
                    }}
                  />
                )}
                {!events.length && <p className="lib-note">Trash is empty.</p>}
                {query && !events.some((e) => matches(query, e.label, e.actor, e.kind)) && (
                  <p className="lib-note">No matches</p>
                )}
                {events
                  .filter((e) => matches(query, e.label, e.actor, e.kind))
                  .map((e) => (
                    <div key={e.id} className="lib-line">
                      <button className="lib-row" onClick={() => inspect(e)} disabled={busy}>
                        <b>{e.label}</b>
                        <span>
                          {e.kind === 'drafts' ? 'Drafts' : e.kind === 'stack' ? 'Stack' : cardCount(e.count)} ·{' '}
                          {timeLeft(e.expiresAt)}
                        </span>
                      </button>
                      <button
                        className="t-btn"
                        disabled={busy}
                        aria-label={'Restore ' + e.label}
                        onClick={() => inspect(e)}
                      >
                        Restore…
                      </button>
                      <button
                        className="t-btn icon-only ix-del"
                        disabled={busy}
                        aria-label={'Permanently delete ' + e.label}
                        onClick={() => confirm(e)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  ))}
                {!!events.length && !query && (
                  <div className="lib-actions">
                    <button className="t-btn ix-del" disabled={busy} onClick={() => confirm('all')}>
                      Empty Trash
                    </button>
                  </div>
                )}
              </div>
            )}
          </Swap>
          <Reveal open={!!error}>
            <p className="lib-note" role="alert">
              {error}
            </p>
          </Reveal>
        </div>
      </SheetModal>
    </section>
  );
}

export function LibrarySettings({ toast }: { toast: (s: string) => void }) {
  const [limits, setLimits] = useState(settingsData().library);
  const saved = useRef(limits);
  const queue = useRef(Promise.resolve());
  const edited = useRef(false);
  useEffect(() => {
    let live = true;
    apiFetch<LibraryLimits>(base + '/settings')
      .then((r) => {
        if (!live || edited.current) return;
        saved.current = r;
        setLimits(r);
        rememberLibrary(r);
      })
      .catch((e) => {
        if (live) toast(e.message);
      });
    return () => {
      live = false;
    };
  }, []);
  function save(field: keyof LibraryLimits, value: number) {
    edited.current = true;
    setLimits((prev) => prev && { ...prev, [field]: value });
    // The endpoint takes both values. Keep fast, consecutive edits in order.
    queue.current = queue.current.then(async () => {
      try {
        const { maxBatches, retention } = saved.current!;
        const updated = await apiFetch<LibraryLimits>(base + '/settings', {
          method: 'PATCH',
          body: JSON.stringify({ maxBatches, retention, [field]: value }),
        });
        saved.current = updated;
        rememberLibrary(updated);
      } catch (e) {
        setLimits((prev) => (prev && prev[field] === value ? { ...prev, [field]: saved.current![field] } : prev));
        toast((e as Error).message);
      }
    });
  }
  return (
    <div id="settings-library" className="settings-section">
      <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
        Drafts and Trash
      </div>
      <div className="lib-settings overflow-hidden [&>div:last-child]:border-b-0">
        {limits ? (
          <>
            <NumberSetting
              label="Batch limit"
              suffix="per user"
              min={1}
              max={500}
              value={limits.maxBatches}
              onSave={(n) => save('maxBatches', n)}
            />
            <NumberSetting
              label="Keep in Trash"
              suffix="days"
              min={1}
              max={365}
              value={limits.retention}
              onSave={(n) => save('retention', n)}
            />
          </>
        ) : (
          <p className="lib-note px-4">Could not load settings.</p>
        )}
      </div>
    </div>
  );
}
