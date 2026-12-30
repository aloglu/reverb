import { useEffect, useRef, useState } from 'react';
import { apiFetch, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { canAutoFocus } from '../lib/presence';
import type { ShowToast } from '../lib/toast';
import { Icon } from '../screens/create/icons';
import { ItemList, ListItem } from './ItemList';
import { SheetModal } from './ModalPortal';
import { Segmented } from './Segmented';
import { Swap } from './Swap';
import { Reveal } from './Field';
import { Warning } from './Warning';

export interface ReadOnlyLink {
  id: string;
  name: string;
  on: boolean;
  /** Every stack, with the ones made later. `stackIds` is empty then. */
  all: boolean;
  stackIds: string[];
  lastUsedAt: number | null;
  /** Null when the server cannot read its address: REVERB_SECRET changed. */
  url: string | null;
}
type Scope = 'all' | 'choose';

const base = '/api/links';
const scopes: { value: Scope; label: string }[] = [
  { value: 'all', label: 'All Stacks' },
  { value: 'choose', label: 'Choose' },
];
const soft = { color: 'var(--ink-2)' };

const linkIcon = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4">
    <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
    <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
  </svg>
);

function usedLabel(time: number | null): string {
  if (time === null) return 'Not used yet';
  const min = Math.floor((Date.now() - time) / 60_000);
  if (min < 1) return 'Used just now';
  if (min < 60) return `Used ${min} min ago`;
  if (min < 24 * 60) return `Used ${Math.floor(min / 60)} h ago`;
  return `Used ${new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}

function detail(link: ReadOnlyLink): string {
  const n = link.stackIds.length;
  const scope = link.all ? 'All stacks' : n === 0 ? 'No stacks' : `${n} ${n === 1 ? 'stack' : 'stacks'}`;
  return link.on ? `${scope} · ${usedLabel(link.lastUsedAt)}` : `Off · ${scope}`;
}

export function ReadOnlyLinks({ stacks, toast }: { stacks: StackSummary[]; toast: ShowToast }) {
  const [links, setLinks] = useState<ReadOnlyLink[]>([]);
  const [open, setOpen] = useState(false);
  /** 'list', 'new', or the id of the link that Edit opened. */
  const [view, setView] = useState('list');
  const [ask, setAsk] = useState<'delete' | 'replace' | null>(null);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<Scope>('choose');
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const copyTimer = useRef(0);

  const load = () => apiFetch<{ links: ReadOnlyLink[] }>(base).then((r) => setLinks(r.links));
  useEffect(() => {
    void load().catch(() => {});
    return () => window.clearTimeout(copyTimer.current);
  }, []);

  // Keep focus in the sheet when the key that was pressed leaves with its view.
  useEffect(() => {
    if (open) heading.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [open, view, ask]);

  const link = links.find((l) => l.id === view);
  const ids = scope === 'all' ? [] : chosen.filter((id) => stacks.some((s) => s.id === id));
  const changed =
    !link ||
    name.trim() !== link.name ||
    (scope === 'all') !== link.all ||
    [...ids].sort().join() !== [...link.stackIds].sort().join();
  // A link whose stacks are all in Trash has none here, and can still get another name.
  const waiting = !!link && !link.all && link.stackIds.length === 0;
  const valid = name.trim() !== '' && (scope === 'all' || ids.length > 0 || waiting);

  function show(next: string, from?: ReadOnlyLink) {
    playClick(320);
    setError('');
    setAsk(null);
    setCopied(false);
    if (next !== 'list') {
      setName(from?.name ?? '');
      setScope(from?.all ? 'all' : 'choose');
      setChosen(from?.stackIds ?? []);
    }
    setView(next);
  }

  function close() {
    setOpen(false);
    setError('');
    setAsk(null);
  }

  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
      playClick(420);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const put = (next: ReadOnlyLink) => setLinks((all) => all.map((l) => (l.id === next.id ? next : l)));

  const contents = { name: name.trim(), all: scope === 'all', stackIds: ids };
  const save = () =>
    run(async () => {
      const body = JSON.stringify(contents);
      if (link) {
        put(await apiFetch<ReadOnlyLink>(`${base}/${link.id}`, { method: 'PATCH', body }));
        setView('list');
        toast('Link saved');
      } else {
        const made = await apiFetch<ReadOnlyLink>(base, { method: 'POST', body });
        setLinks((all) => [...all, made]);
        setView(made.id);
      }
    });

  // Switch off even with unfinished edits. Switch on only for the stacks shown here.
  const toggle = (l: ReadOnlyLink) =>
    run(async () => {
      const body = JSON.stringify(l.on ? { on: false } : { ...contents, on: true });
      put(await apiFetch<ReadOnlyLink>(`${base}/${l.id}`, { method: 'PATCH', body }));
    });

  const replace = (l: ReadOnlyLink) =>
    run(async () => {
      put(await apiFetch<ReadOnlyLink>(`${base}/${l.id}/address`, { method: 'POST' }));
      setAsk(null);
      setCopied(false);
    });

  const remove = (l: ReadOnlyLink) =>
    run(async () => {
      await apiFetch(`${base}/${l.id}`, { method: 'DELETE' });
      setLinks((all) => all.filter((x) => x.id !== l.id));
      setAsk(null);
      setView('list');
      toast('Link deleted');
    });

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      playClick(460);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Could not copy. Select the address and copy it.');
    }
  }

  const errorLine = (
    <Reveal open={!!error}>
      <p className="draft-status pt-3" role="alert">
        {error}
      </p>
    </Reveal>
  );
  const head = (title: string, back?: () => void, note?: string) => (
    <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-3">
      {back && (
        <button type="button" className="t-btn icon-only" aria-label="Back to Read-only Links" title="Back" onClick={back}>
          <Icon name="back" />
        </button>
      )}
      <div className="min-w-0 flex-1">
        <h2 ref={heading} className="text-lg font-bold">
          {title}
        </h2>
        {note && (
          <div className="mt-0.5 text-xs" style={{ color: 'var(--ink-3)' }}>
            {note}
          </div>
        )}
      </div>
      <button type="button" className="t-btn icon-only" aria-label="Close" onClick={close}>
        <Icon name="x" />
      </button>
    </div>
  );

  const list = (
    <>
      {head('Read-only Links')}
      {links.length > 0 ? (
        <div className="pop-list">
          <ItemList label="Your read-only links">
            {links.map((l) => (
              <ListItem
                key={l.id}
                accent={l.on}
                icon={linkIcon}
                title={l.name}
                detail={detail(l)}
                actions={
                  <button type="button" className="t-btn small-key" aria-label={`Edit ${l.name}`} onClick={() => show(l.id, l)}>
                    Edit
                  </button>
                }
              />
            ))}
          </ItemList>
        </div>
      ) : (
        <p className="lib-note">A link lets a device, website or script read your cards. It cannot change them.</p>
      )}
      {errorLine}
      <div className="pop-foot">
        <button type="button" className="t-btn primary" onClick={() => show('new')}>
          + New Link
        </button>
      </div>
    </>
  );

  const confirmDelete = link && (
    <Warning
      heading={heading}
      title={`Delete “${link.name}”?`}
      action="Delete Link"
      busy={busy}
      error={error}
      onCancel={() => {
        setError('');
        setAsk(null);
      }}
      onConfirm={() => void remove(link)}
    >
      Everything that uses this link stops getting cards. Your cards stay.{' '}
      <b style={{ color: 'var(--ink)' }}>You cannot undo this.</b>
    </Warning>
  );

  const address = link && (
    <div className="flex flex-col gap-1.5 pb-4">
      <span id="link-address" className="text-xs font-semibold" style={soft}>
        Address
      </span>
      {/* The whole address shows: some devices have no paste. The part to type with care stays on one line. */}
      {link.url ? (
        <div className="link-address" role="group" aria-labelledby="link-address">
          {link.url.slice(0, link.url.lastIndexOf('/') + 1)}
          <wbr />
          <b>{link.url.slice(link.url.lastIndexOf('/') + 1)}</b>
        </div>
      ) : (
        <p className="text-[13px] leading-relaxed" style={soft}>
          The old address no longer works, because the secret key of this server changed.
        </p>
      )}
      <Reveal open={ask === 'replace'}>
        <p className="pt-1 text-[13px]" style={soft}>
          The old address stops working at once.
        </p>
      </Reveal>
      <Swap id={ask === 'replace' ? 'ask' : 'idle'}>
        {ask === 'replace' ? (
          <div className="link-keys">
            <button type="button" className="t-btn" onClick={() => setAsk(null)}>
              Cancel
            </button>
            <button type="button" className="t-btn primary danger-fill" disabled={busy} onClick={() => void replace(link)}>
              Replace
            </button>
          </div>
        ) : link.url ? (
          <div className="link-keys">
            <button type="button" className="t-btn" onClick={() => void copy(link.url!)}>
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button type="button" className="t-btn" onClick={() => setAsk('replace')}>
              Replace…
            </button>
          </div>
        ) : (
          <button type="button" className="t-btn mt-1 w-full justify-center" disabled={busy} onClick={() => void replace(link)}>
            Make New Address
          </button>
        )}
      </Swap>
    </div>
  );

  const chooser = (
    <Swap id={scope}>
      {scope === 'all' ? (
        <p className="text-[13px]" style={soft}>
          Includes stacks you add later.
        </p>
      ) : stacks.length === 0 ? (
        <p className="text-[13px]" style={soft}>
          You have no stacks yet.
        </p>
      ) : (
        <div className="rounded-xl px-3" style={{ border: '1px solid var(--line)' }}>
          {stacks.map((s, i) => (
            <label
              key={s.id}
              className="flex min-h-11 cursor-pointer items-center gap-3 text-sm"
              style={i > 0 ? { borderTop: '1px solid var(--line)' } : undefined}
            >
              <input
                type="checkbox"
                className="t-check"
                checked={chosen.includes(s.id)}
                onChange={(e) => {
                  const on = e.target.checked;
                  playClick(420);
                  setChosen((c) => (on ? [...c, s.id] : c.filter((id) => id !== s.id)));
                }}
              />
              <span className="min-w-0 flex-1 truncate font-semibold">{s.name}</span>
              <span className="tabular-nums" style={{ color: 'var(--ink-3)' }}>
                {s.totalCards}
              </span>
            </label>
          ))}
        </div>
      )}
    </Swap>
  );

  const form = (
    <form
      className="flex flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && changed) void save();
      }}
    >
      {head(link ? 'Edit Link' : 'New Link', () => show('list'), link && usedLabel(link.lastUsedAt))}
      <div className="flex flex-col gap-1.5 pb-4 pt-4">
        <label htmlFor="link-name" className="text-xs font-semibold" style={soft}>
          Name
        </label>
        <input
          id="link-name"
          className="t-input w-full"
          maxLength={40}
          autoComplete="off"
          autoFocus={!link && canAutoFocus()}
          placeholder="Where you will use it"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      {address}
      {link && (
        <div className="member-row">
          <span className="text-sm font-semibold">Access</span>
          <button
            type="button"
            className={link.on ? 'switch on' : 'switch'}
            role="switch"
            aria-checked={link.on}
            aria-label="Access"
            disabled={busy || (!link.on && (!valid || (scope !== 'all' && !ids.length)))}
            onClick={() => void toggle(link)}
          />
        </div>
      )}
      <div className="member-row">
        <span className="text-sm font-semibold">Stacks</span>
        <Segmented
          ariaLabel="Stacks"
          value={scope}
          options={scopes}
          onChange={(v) => {
            playClick(420);
            setScope(v);
          }}
        />
      </div>
      {chooser}
      {!link && (
        <p className="pt-4 text-[13px] leading-relaxed" style={soft}>
          Anyone with the link can read these cards and see which are due. They cannot change anything.
        </p>
      )}
      {errorLine}
      <div className="mt-4 flex items-center justify-between gap-2 border-t pt-4" style={{ borderColor: 'var(--line)' }}>
        {link ? (
          <button type="button" className="t-btn" style={{ color: 'var(--c-again)' }} disabled={busy} onClick={() => setAsk('delete')}>
            Delete Link…
          </button>
        ) : (
          <span />
        )}
        <button type="submit" className="t-btn primary disabled:cursor-default disabled:opacity-45" disabled={busy || !valid || !changed}>
          {link ? 'Save Changes' : 'Create Link'}
        </button>
      </div>
    </form>
  );

  const deleting = !!link && ask === 'delete';
  return (
    <>
      <div className="lib-line justify-between">
        <b>
          Read-only Links
          {links.length > 0 && <span className="row-count tabular-nums">{links.length}</span>}
        </b>
        <button
          type="button"
          className="t-btn shrink-0"
          aria-haspopup="dialog"
          aria-label="Open Read-only Links"
          onClick={() => {
            show('list');
            setOpen(true);
            // "Used 5 min ago" is from now, not from when Settings opened.
            void load().catch((e: Error) => setError(e.message));
          }}
        >
          Open
        </button>
      </div>
      <SheetModal
        open={open}
        ariaLabel={view === 'list' ? 'Read-only Links' : deleting ? 'Delete Link' : link ? 'Edit Link' : 'New Link'}
        onClose={close}
        maxWidthClass="max-w-md"
      >
        <Swap id={view === 'list' ? 'list' : deleting ? 'delete' : view}>
          {view === 'list' ? list : deleting ? confirmDelete : form}
        </Swap>
      </SheetModal>
    </>
  );
}
