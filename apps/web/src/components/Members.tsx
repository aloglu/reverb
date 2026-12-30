import { useEffect, useRef, useState, type ReactNode } from 'react';
import { apiFetch, type AdminUserItem, type PublicUser } from '../lib/api';
import { canAutoFocus } from '../lib/presence';
import { playClick } from '../lib/sound';
import type { ShowToast } from '../lib/toast';
import { Icon } from '../screens/create/icons';
import type { useConnections } from './Connections';
import { Reveal } from './Field';
import { ItemList, ListIcons, ListItem } from './ItemList';
import { SheetModal } from './ModalPortal';
import { Swap } from './Swap';
import { Warning } from './Warning';

interface Invite {
  id: string;
  expiresAt: number;
}
interface OneTimeLink {
  url: string;
  expiresAt: number;
}
/** What the popup shows. All but the list and the invite are about one member. */
type View = 'list' | 'invite' | 'member' | 'reset' | 'mcp' | 'delete';

const users = '/api/admin/users';
const invitesUrl = '/api/admin/invites';
const soft = { color: 'var(--ink-2)' };

/** Whole days from the day of `from` to the day of `to`. */
function daysBetween(from: number, to: number): number {
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  return Math.round((day(to) - day(from)) / 86_400_000);
}
/** "today", "yesterday", "3 days ago", or a date; null before the first answer. */
function reviewDay(at: number | null): string | null {
  if (at == null) return null;
  const days = daysBetween(at, Date.now());
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
/** "16:20" today, "tomorrow, 16:20" on the next day. */
function until(at: number): string {
  const time = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return daysBetween(Date.now(), at) > 0 ? `tomorrow, ${time}` : time;
}
const count = (n: number, word: string) => `${n.toLocaleString()} ${n === 1 ? word : word + 's'}`;

/** Settings → Members, for the admin: who is here, how to add someone, and what can be done for one member. */
export function Members({
  user,
  list: given,
  mcp,
  onChanged,
  toast,
}: {
  user: PublicUser;
  list: AdminUserItem[];
  mcp: ReturnType<typeof useConnections>;
  onChanged: () => Promise<void>;
  toast: ShowToast;
}) {
  const [members, setMembers] = useState(given);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>('list');
  const [id, setId] = useState('');
  const [link, setLink] = useState<OneTimeLink | null>(null);
  const [copied, setCopied] = useState(false);
  /** The new name while it is typed, or null. */
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const copyTimer = useRef(0);
  // An answer for a view that is gone must never reach the next one, or the clipboard.
  const visit = useRef(0);

  useEffect(() => setMembers(given), [given]);
  useEffect(
    () => () => {
      visit.current++;
      window.clearTimeout(copyTimer.current);
    },
    [],
  );
  // Keep focus in the sheet when the key that was pressed leaves with its view.
  useEffect(() => {
    if (open) heading.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [open, view]);

  const member = members.find((m) => m.id === id);
  const shown: View = view === 'list' || view === 'invite' || member ? view : 'list';
  const self = member?.id === user.id;
  // You first, then by name.
  const sorted = [...members].sort(
    (a, b) => Number(b.id === user.id) - Number(a.id === user.id) || a.displayName.localeCompare(b.displayName),
  );

  function go(next: View, of = id) {
    visit.current++;
    setError('');
    setName(null);
    setCopied(false);
    setId(of);
    setView(next);
  }
  function show(next: View, of?: string) {
    playClick(340, 0.02);
    go(next, of);
  }
  function close() {
    visit.current++;
    setOpen(false);
  }

  /** `then` runs only if the view that asked is still there. */
  async function run<T>(send: () => Promise<T>, done: (answer: T) => void, then: (answer: T) => void = () => {}) {
    if (busy) return;
    const now = visit.current;
    setBusy(true);
    setError('');
    try {
      const answer = await send();
      done(answer);
      playClick(420);
      if (now === visit.current) then(answer);
    } catch (e) {
      if (now === visit.current) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copy(url: string, byHand = true) {
    try {
      await navigator.clipboard.writeText(url);
      if (byHand) playClick(460);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      if (byHand) setError('Could not copy. Select the link and copy it.');
    }
  }
  function showLink(next: 'invite' | 'reset', made: OneTimeLink) {
    setLink(made);
    go(next);
    void copy(made.url, false);
  }

  const invite = () =>
    run(
      () => apiFetch<OneTimeLink & { id: string }>(invitesUrl, { method: 'POST' }),
      (made) => setInvites((all) => [...all, { id: made.id, expiresAt: made.expiresAt }]),
      (made) => showLink('invite', made),
    );
  const cancelInvite = (i: Invite) =>
    run(
      () => apiFetch(`${invitesUrl}/${i.id}`, { method: 'DELETE' }),
      () => {
        setInvites((all) => all.filter((x) => x.id !== i.id));
        toast('Invite canceled');
      },
    );
  const reset = (m: AdminUserItem) =>
    run(
      () => apiFetch<OneTimeLink>(`${users}/${encodeURIComponent(m.id)}/recovery`, { method: 'POST' }),
      () => {},
      (made) => showLink('reset', made),
    );
  const rename = (m: AdminUserItem) => {
    const displayName = (name ?? '').trim();
    if (!displayName) return;
    if (displayName === m.displayName) return setName(null);
    void run(
      () => apiFetch(`${users}/${encodeURIComponent(m.id)}`, { method: 'PATCH', body: JSON.stringify({ displayName }) }),
      () => {
        setMembers((all) => all.map((x) => (x.id === m.id ? { ...x, displayName } : x)));
        void onChanged().catch(() => {});
      },
      () => setName(null),
    );
  };
  const setMcp = (m: AdminUserItem, enabled: boolean) =>
    run(
      () => apiFetch('/api/connections/admin', { method: 'PATCH', body: JSON.stringify({ enabled, userId: m.id }) }),
      () => {
        const others = (mcp.state?.blocked ?? []).filter((x) => x !== m.id);
        mcp.patch({ blocked: enabled ? others : [...others, m.id] });
      },
      () => go('member'),
    );
  const remove = (m: AdminUserItem) =>
    run(
      () => apiFetch(`${users}/${encodeURIComponent(m.id)}`, { method: 'DELETE' }),
      () => {
        setMembers((all) => all.filter((x) => x.id !== m.id));
        toast(`Deleted ${m.displayName}`);
        void onChanged().catch(() => {});
      },
      () => go('list'),
    );

  const errorLine = (
    <Reveal open={!!error}>
      <p className="draft-status pt-3" role="alert">
        {error}
      </p>
    </Reveal>
  );
  const head = (title: string, back?: { to: View; label: string }, note?: string) => (
    <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-3">
      {back && (
        <button type="button" className="t-btn icon-only" aria-label={`Back to ${back.label}`} title="Back" onClick={() => show(back.to)}>
          <Icon name="back" />
        </button>
      )}
      <div className="min-w-0 flex-1">
        <h2 ref={heading} className="truncate text-lg font-bold">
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

  const listView = () => (
    <>
      {head('Members')}
      <div className="pop-list">
        <ItemList label="Members">
          {sorted.map((m) => {
            const day = reviewDay(m.lastReviewAt);
            const what = [m.id === user.id && 'You', m.role === 'admin' && 'Admin', day ? `Reviewed ${day}` : 'No reviews yet'];
            return (
              <ListItem
                key={m.id}
                accent
                icon={<span className="text-[13px] font-bold">{[...m.displayName][0]?.toLocaleUpperCase()}</span>}
                title={m.displayName}
                detail={what.filter(Boolean).join(' · ')}
                actions={
                  <button type="button" className="t-btn small-key" aria-label={`Edit ${m.displayName}`} onClick={() => show('member', m.id)}>
                    Edit
                  </button>
                }
              />
            );
          })}
          {invites.map((i) => (
            <ListItem
              key={i.id}
              icon={ListIcons.clock}
              title="Invite not used yet"
              detail={`Works until ${until(i.expiresAt)}`}
              actions={
                <button type="button" className="t-btn small-key" aria-label="Cancel invite" disabled={busy} onClick={() => void cancelInvite(i)}>
                  Cancel
                </button>
              }
            />
          ))}
        </ItemList>
      </div>
      {errorLine}
      <div className="pop-foot">
        <button type="button" className="t-btn primary" disabled={busy} onClick={() => void invite()}>
          + Invite Member
        </button>
      </div>
    </>
  );

  /** One look for both links that work once: what to do with it, the address, and Copy. */
  const linkView = (title: string, back: { to: View; label: string }, words: ReactNode) =>
    link && (
      <>
        {head(title, back)}
        <p className="pb-3 pt-4 text-[13px] leading-relaxed" style={soft}>
          {words}
        </p>
        <div className="link-address" role="group" aria-label={title}>
          {link.url}
        </div>
        <button type="button" className="t-btn primary mt-3 w-full justify-center" onClick={() => void copy(link.url)}>
          {copied ? 'Copied' : 'Copy Link'}
        </button>
        {errorLine}
      </>
    );

  const memberView = (m: AdminUserItem) => {
    const day = reviewDay(m.lastReviewAt);
    const mcpOn = !mcp.state?.blocked.includes(m.id);
    const row = (label: string, value: ReactNode) => (
      <div className="member-row">
        <span className="text-sm font-semibold">{label}</span>
        {value}
      </div>
    );
    const fact = (text: string) => (
      <span className="text-sm tabular-nums" style={soft}>
        {text}
      </span>
    );
    return (
      <>
        {head(
          m.displayName,
          { to: 'list', label: 'Members' },
          `${m.role === 'admin' ? 'Admin' : 'Member'} since ${new Date(m.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`,
        )}
        <div className="member-rows">
          {/* What an admin comes for is first. What the member has is beside the key that deletes it. */}
          {!self &&
            row(
              'Passkey',
              <button type="button" className="t-btn" disabled={busy} onClick={() => void reset(m)}>
                Make Reset Link
              </button>,
            )}
          {!self &&
            mcp.state?.enabled &&
            row(
              'MCP Access',
              <button
                type="button"
                className={mcpOn ? 'switch on' : 'switch'}
                role="switch"
                aria-checked={mcpOn}
                aria-label="MCP Access"
                onClick={() => (mcpOn ? show('mcp') : void setMcp(m, true))}
              />,
            )}
          <Swap id={name === null ? 'view' : 'edit'}>
            {name === null ? (
              row(
                'Name',
                <button type="button" className="t-btn" onClick={() => setName(m.displayName)}>
                  Rename
                </button>,
              )
            ) : (
              <form
                className="member-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  rename(m);
                }}
              >
                <input
                  className="t-input item-field min-w-0 flex-1"
                  aria-label="Name"
                  maxLength={60}
                  autoComplete="off"
                  autoFocus={canAutoFocus()}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape') return;
                    // Only the rename ends; the popup stays open.
                    e.stopPropagation();
                    setName(null);
                  }}
                />
                <div className="flex shrink-0 gap-1.5">
                  <button type="button" className="t-btn" onClick={() => setName(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="t-btn primary" disabled={busy || !name.trim()}>
                    Save
                  </button>
                </div>
              </form>
            )}
          </Swap>
          {row('Last Review', fact(day ? day[0].toUpperCase() + day.slice(1) : 'Never'))}
          {row('Library', fact(`${count(m.stackCount, 'stack')}, ${count(m.cardCount, 'card')}`))}
          {!self &&
            row(
              'Account',
              <button type="button" className="t-btn" style={{ color: 'var(--c-again)' }} aria-label={`Delete ${m.displayName}`} onClick={() => show('delete')}>
                Delete…
              </button>,
            )}
        </div>
        {errorLine}
      </>
    );
  };

  const body = () => {
    if (shown === 'list') return listView();
    if (shown === 'invite')
      return linkView('Invite Link', { to: 'list', label: 'Members' }, <>Send it to the person you want to add. It works once, until {link && until(link.expiresAt)}.</>);
    if (!member) return null;
    const who = member.displayName;
    if (shown === 'reset')
      return linkView(
        'Reset Link',
        { to: 'member', label: who },
        <>
          Send it to {who} to add a new passkey. It works once, until {link && until(link.expiresAt)}, and signs them out on all other
          devices.
        </>,
      );
    if (shown === 'mcp')
      return (
        <Warning
          heading={heading}
          title={`Turn off MCP access for ${who}?`}
          action="Turn Off"
          busy={busy}
          error={error}
          onCancel={() => show('member')}
          onConfirm={() => void setMcp(member, false)}
        >
          This disconnects their assistants. To use them again, they connect them again after you turn access on.
        </Warning>
      );
    if (shown === 'delete')
      return (
        <Warning
          heading={heading}
          title={`Delete “${who}”?`}
          action="Delete Member"
          busy={busy}
          error={error}
          onCancel={() => show('member')}
          onConfirm={() => void remove(member)}
        >
          This permanently removes the member
          {member.stackCount > 0 && `, with ${count(member.stackCount, 'stack')}, ${count(member.cardCount, 'card')} and the study history`}.{' '}
          <b style={{ color: 'var(--ink)' }}>You cannot undo this.</b>
        </Warning>
      );
    return memberView(member);
  };

  const labels: Record<View, string> = {
    list: 'Members',
    invite: 'Invite Link',
    member: 'Edit Member',
    reset: 'Reset Link',
    mcp: 'Turn Off MCP Access',
    delete: 'Delete Member',
  };
  return (
    <>
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="text-sm font-semibold">
          Members
          <span className="row-count tabular-nums">{members.length}</span>
        </div>
        <button
          type="button"
          className="t-btn shrink-0"
          aria-haspopup="dialog"
          onClick={() => {
            go('list', '');
            setOpen(true);
            void mcp.refresh().catch(() => {});
            void apiFetch<{ invites: Invite[] }>(invitesUrl)
              .then((r) => setInvites(r.invites))
              .catch(() => {});
          }}
        >
          Open
        </button>
      </div>
      <SheetModal open={open} ariaLabel={labels[shown]} onClose={close} maxWidthClass="max-w-md">
        <Swap id={shown}>{body()}</Swap>
      </SheetModal>
    </>
  );
}
