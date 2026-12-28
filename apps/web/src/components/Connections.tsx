import { useEffect, useRef, useState } from 'react';
import {
  type AccountPolicy,
  permissions,
  permissionKeys,
  type Approval,
  type Assistant,
  type Policy,
  type Permission,
} from '@reverb/shared';
import { apiFetch, type PublicUser, type AdminUserItem } from '../lib/api';
import { playClick } from '../lib/sound';
import { draftsChanged } from '../lib/draftBoard';
import { useScreenSettled } from './ScreenStage';
import { rememberConnections, settingsData, type ConnectionRequests } from '../lib/settingsData';
import { useHeightChange } from '../lib/motion';
import { SheetModal } from './ModalPortal';
import { Segmented, type SegmentedOption } from './Segmented';
import { Icon } from '../screens/create/icons';
import { Select } from './Select';
import { Swap, SIDE } from './Swap';
import { Reveal } from './Field';

type State = {
  enabled: boolean;
  allowed: boolean;
  url: string;
  connections: Assistant[];
  policy: AccountPolicy | null;
  blocked: string[];
};
type Client = Pick<Assistant, 'name' | 'domain' | 'clientId'> & { policy: AccountPolicy };
type Props = { user: PublicUser; members: AdminUserItem[]; toast: (message: string) => void };
const base = '/api/connections';
const approvals = '/api/approvals';
const choices: SegmentedOption<Policy['rights'][Permission]>[] = [
  { value: 'off', label: 'Off' },
  { value: 'ask', label: 'Ask' },
  { value: 'allow', label: 'Allow' },
];
const send = (url: string, method: string, body?: object) =>
  apiFetch<{ redirect?: string }>(url, { method, body: body && JSON.stringify(body) });

function Access({ policy, update }: { policy: AccountPolicy; update?: (rights: Policy['rights']) => void }) {
  return (
    <>
      <p className="lib-note">
        These choices apply to all your stacks and assistants, including future connections. An assistant can answer its
        own approval forms. Use Off to block an action.
      </p>
      {permissionKeys.map((k) => (
        <div key={k} className="lib-line justify-between">
          <span>{permissions[k]}</span>
          {update ? (
            <Segmented
              ariaLabel={permissions[k]}
              options={choices}
              value={policy.rights[k]}
              onChange={(v) => update({ ...policy.rights, [k]: v })}
            />
          ) : (
            <b>{choices.find((c) => c.value === policy.rights[k])?.label}</b>
          )}
        </div>
      ))}
    </>
  );
}
export function Connections({ user, members, toast }: Props) {
  const settled = useScreenSettled();
  const [state, set] = useState<State | null>(() => settingsData().connections as State | null);
  const [requests, load] = useState<ConnectionRequests>(() => settingsData().requests ?? { pending: [], activity: [] });
  const [client, identify] = useState<Client>();
  const [consent, authorize] = useState('');
  const [permissionsOpen, showPermissions] = useState(false);
  const [approval, review] = useState<Approval>();

  const [busy, block] = useState(false);
  const [error, warn] = useState('');
  const [ask, confirm] = useState('');
  const [expired, expire] = useState(false);
  const [rating, rate] = useState('');
  const [hour, remember] = useState(false);
  const [activity, historyOpen] = useState(false);
  const [expanded, expand] = useState(false);
  const [admin, manage] = useState(false);
  const lock = useRef(false);
  const top = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useHeightChange(body, state?.enabled);
  const page = client ? 'access' : approval ? 'review' : activity ? 'history' : state ? 'main' : 'loading';
  function reset() {
    identify(undefined);
    showPermissions(false);
    authorize('');
    review(undefined);
    rate('');
    remember(false);
    expire(false);
    warn('');
    confirm('');
    historyOpen(false);
    expand(false);
    manage(false);
    if (location.pathname === '/settings' && /[?&](authorize|approval)=/.test(location.search)) {
      history.replaceState(history.state, '', '/settings');
    }
  }
  function back() {
    reset();
    playClick(320);
  }
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    warn('');
    block(true);
    lock.current = true;
    try {
      await fn();
      playClick(420);
    } catch (err) {
      warn((err as Error).message);
    } finally {
      block(false);
      lock.current = false;
    }
  }
  const fetchId = useRef(0);
  async function refresh() {
    const id = ++fetchId.current;
    const cache = settingsData();
    const [data, items] = await Promise.all([apiFetch<State>(base), apiFetch<ConnectionRequests>(approvals)]);
    if (id !== fetchId.current || cache !== settingsData()) return items;
    set(data);
    rememberConnections(data, items);
    load(items);
    return items;
  }
  async function start(auth?: string | null, request?: string | null) {
    await run(async () => {
      const items = await refresh();
      if (auth) {
        const data = await apiFetch<Client>(base + '/consent/' + encodeURIComponent(auth));
        identify(data);
        authorize(auth);
      } else if (request) {
        const item = items.pending.find((a) => a.id === request);
        if (!item) throw new Error('This approval expired or was already handled.');
        review(await apiFetch<Approval>(approvals + '/' + item.id));
      }
    });
  }
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.has('authorize') || q.has('approval')) void start(q.get('authorize'), q.get('approval'));
    else void refresh().catch((e) => warn(e.message));
  }, []);
  useEffect(() => {
    if (!approval) return;
    const timer = setTimeout(() => expire(true), Math.max(approval.expiresAt - Date.now(), 0));
    return () => clearTimeout(timer);
  }, [approval]);
  // A normal visit to Settings keeps its scroll position. Follow deep links
  // and return to the section heading after a change of view.
  const previous = useRef('main');
  useEffect(() => {
    if (!settled || page === 'loading' || (page === previous.current && !error)) return;
    previous.current = page;
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [page, settled, error]);
  // The thumb moves immediately. Serialize writes so quick changes share the
  // revision returned by the server, even when the sheet has already closed.
  const pendingRights = useRef<Policy['rights'] | null>(null);
  function update(rights: Policy['rights']) {
    if (!state?.policy) return;
    playClick(420);
    set({ ...state, policy: { ...state.policy, rights } });
    if (pendingRights.current) {
      pendingRights.current = rights;
      return;
    }
    pendingRights.current = rights;
    // A settings fetch started before this choice can still be in flight.
    fetchId.current++;
    void savePermissions(state, state.policy);
  }
  async function savePermissions(initial: State, policy: AccountPolicy) {
    lock.current = true;
    block(true);
    try {
      while (pendingRights.current) {
        const rights = pendingRights.current;
        policy = await apiFetch<AccountPolicy>(base + '/permissions', {
          method: 'PATCH',
          body: JSON.stringify({ rights, revision: policy.revision }),
        });
        rememberConnections({ ...initial, policy });
        load((r) => ({ ...r, pending: [] }));
        if (pendingRights.current === rights) pendingRights.current = null;
      }
      set({ ...initial, policy });
    } catch (e) {
      pendingRights.current = null;
      set({ ...initial, policy });
      toast((e as Error).message);
      await refresh().catch(() => {});
    } finally {
      block(false);
      lock.current = false;
    }
  }
  function save(allow: boolean) {
    if (!client) return;
    void run(async () => {
      const { redirect } = await send(base + '/consent/' + encodeURIComponent(consent), 'POST', {
        allow,
        revision: client.policy.revision,
      });
      if (redirect) location.replace(redirect);
    });
  }
  function decide(allow: boolean) {
    if (!approval) return;
    void run(async () => {
      await send(approvals + '/' + approval.id, 'POST', { allow, hour, rating: rating ? Number(rating) : undefined });
      if (allow) draftsChanged();
      await refresh();
      reset();
      toast(allow ? 'Approved' : 'Declined');
    });
  }
  function enable(enabled: boolean, userId?: string) {
    void run(async () => {
      await send(base + '/admin', 'PATCH', { enabled, userId });
      await refresh();
      confirm('');
      showPermissions(false);
    });
  }
  function toggle(enabled: boolean, id?: string) {
    const key = id ?? 'instance';
    return (
      <>
        <button
          className={enabled ? 'switch on' : 'switch'}
          role="switch"
          aria-checked={enabled}
          aria-label={id ? 'MCP access for ' + members.find((m) => m.id === id)?.displayName : 'MCP server'}
          disabled={busy}
          onClick={() => (enabled ? confirm(key) : enable(true, id))}
        />
        {ask === key && (
          <div className="lib-actions w-full">
            <b>Revoke {id ? 'this member’s' : 'all'} connections?</b>
            <button className="t-btn" onClick={() => confirm('')}>
              Cancel
            </button>
            <button className="t-btn danger-fill primary" disabled={busy} onClick={() => enable(false, id)}>
              Disable and revoke
            </button>
          </div>
        )}
      </>
    );
  }
  return (
    <div id="settings-connections" className="settings-section">
      <h2
        className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2 scroll-mt-6 outline-none"
        style={{ color: 'var(--ink-3)' }}
        ref={top}
        tabIndex={-1}
      >
        {consent
          ? 'Connect assistant'
          : client
            ? 'Permissions'
            : approval
              ? 'Review request'
              : activity
                ? 'Recent activity'
                : 'Connections'}
      </h2>
      <div className="lib-settings connections">
        <div className="lib-content" ref={body}>
          <Swap id={page} motion={() => SIDE(page === 'main' ? -1 : 1)}>
            {client ? (
              <div>
                <div className="lib-note">
                  <b>{client.name}</b> · {client.domain}
                  {consent && (
                    <>
                      <br />
                      The app supplies its name. Check the return address before you connect. This app can receive data
                      from {user.displayName}’s account.
                    </>
                  )}
                </div>
                <Access policy={client.policy} />
                <div className="lib-actions">
                  <button className="t-btn" disabled={busy} onClick={() => save(false)}>
                    Decline
                  </button>
                  <button className="t-btn primary" disabled={busy} onClick={() => save(true)}>
                    Connect
                  </button>
                </div>
              </div>
            ) : approval ? (
              <div>
                <p className="lib-note">
                  Requested by {approval.name} ·{' '}
                  {state?.connections.find((c) => c.id === approval.connectionId)?.domain}
                </p>
                <b>{approval.summary}</b>
                <pre className="connection-details">{expanded ? approval.details : approval.details.slice(0, 600)}</pre>
                {approval.details.length > 600 && (
                  <button className="text-link min-h-11" onClick={() => expand(!expanded)}>
                    {expanded ? 'Show less' : 'Show all'}
                  </button>
                )}
                {approval.rating && (
                  <Select
                    kind="field"
                    ariaLabel="Your rating"
                    value={rating}
                    onChange={rate}
                    options={['Choose a rating', 'Again', 'Hard', 'Good', 'Easy'].map((label, i) => ({
                      label,
                      value: i ? String(i) : '',
                    }))}
                  />
                )}
                {approval.canRemember && (
                  <label className="lib-line">
                    <input
                      className="t-check"
                      type="checkbox"
                      checked={hour}
                      onChange={(e) => remember(e.target.checked)}
                    />
                    Allow this action on the same stacks for one hour
                  </label>
                )}
                <p role="status" className="lib-note">
                  {expired
                    ? 'This request expired.'
                    : 'Expires at ' + new Date(approval.expiresAt).toLocaleTimeString()}
                </p>
                <div className="lib-actions">
                  <button className="t-btn" disabled={busy} onClick={back}>
                    Back
                  </button>
                  <button className="t-btn" disabled={busy || expired} onClick={() => decide(false)}>
                    Decline
                  </button>
                  <button
                    className="t-btn primary"
                    disabled={busy || expired || (approval.rating && !rating)}
                    onClick={() => decide(true)}
                  >
                    Approve
                  </button>
                </div>
              </div>
            ) : activity ? (
              <div>
                <p className="lib-note">
                  Changes in the last 30 days. Undo is available for unchanged cards, recent ratings and items still in
                  Trash.
                </p>
                {requests.activity.map((a) => (
                  <div key={a.id} className="lib-line">
                    <div className="flex-1">
                      {a.summary}
                      <div className="draft-status">
                        {a.name} · {new Date(a.time).toLocaleString()} · {a.outcome}
                      </div>
                    </div>
                    {a.undoable && (
                      <button
                        className="t-btn"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await send(approvals + '/' + a.id + '/undo', 'POST');
                            draftsChanged();
                            await refresh();
                            toast('Change undone');
                          })
                        }
                      >
                        Undo
                      </button>
                    )}
                  </div>
                ))}
                <div className="lib-actions">
                  <button className="t-btn" onClick={back}>
                    Back
                  </button>
                </div>
              </div>
            ) : state ? (
              <div className="connection-main">
                {user.role === 'admin' && (
                  <div className="lib-line flex-wrap justify-between">
                    <b>MCP server</b>
                    {toggle(state.enabled)}
                  </div>
                )}
                {!state.allowed ? (
                  <p className="lib-note">
                    {user.role === 'admin'
                      ? 'Enable MCP to let members connect assistants. Each member chooses what to share.'
                      : 'The administrator has disabled MCP access.'}
                  </p>
                ) : (
                  <>
                    <div className="lib-line">
                      <div className="min-w-0 flex-1">
                        <b>Server URL</b>
                        <div className="draft-status">{state.url}</div>
                      </div>
                      <button
                        className="t-btn"
                        onClick={() =>
                          void run(async () => {
                            await navigator.clipboard.writeText(state.url);
                            toast('Server URL copied');
                          })
                        }
                      >
                        Copy
                      </button>
                    </div>
                    {state.policy && (
                      <div className="lib-line justify-between">
                        <b>Permissions</b>
                        <button
                          className="t-btn"
                          aria-haspopup="dialog"
                          aria-disabled={busy}
                          onClick={() => {
                            if (!busy) showPermissions(true);
                          }}
                        >
                          Edit
                        </button>
                      </div>
                    )}
                    {requests.pending.map((a) => (
                      <button
                        key={a.id}
                        className="lib-row"
                        disabled={busy}
                        onClick={() => void run(async () => review(await apiFetch<Approval>(approvals + '/' + a.id)))}
                      >
                        <b>Review · {a.name}</b>
                        <span>{a.summary}</span>
                      </button>
                    ))}
                    {state.connections.map((c) => (
                      <div key={c.id}>
                        <div className="lib-line">
                          <div className="min-w-0 flex-1">
                            <b>{c.name}</b>
                            <div className="draft-status">{c.domain}</div>
                          </div>
                          <button
                            className="t-btn ix-del"
                            aria-label={'Disconnect ' + c.name}
                            onClick={() => confirm(c.id)}
                          >
                            Disconnect
                          </button>
                        </div>
                        <Reveal open={ask === c.id} className="reveal-even">
                          <div className="lib-actions">
                            <b>Revoke access?</b>
                            <button className="t-btn" onClick={() => confirm('')}>
                              Cancel
                            </button>
                            <button
                              className="t-btn danger-fill primary"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await send(base + '/' + c.id, 'DELETE');
                                  await refresh();
                                  confirm('');
                                  toast('Access revoked');
                                })
                              }
                            >
                              Revoke
                            </button>
                          </div>
                        </Reveal>
                      </div>
                    ))}
                  </>
                )}
                {!!requests.activity.length && (
                  <button className="lib-row" onClick={() => historyOpen(true)}>
                    <b>Recent activity</b>
                    <span>Review changes and undo</span>
                  </button>
                )}
                {user.role === 'admin' && state.enabled && members.some((m) => m.role === 'member') && (
                  <>
                    <button className="lib-row" aria-expanded={admin} onClick={() => manage(!admin)}>
                      <b>Member access</b>
                    </button>
                    <Reveal open={admin}>
                      {members
                        .filter((m) => m.role === 'member')
                        .map((m) => (
                          <div key={m.id} className="lib-line flex-wrap justify-between">
                            {m.displayName}
                            {toggle(!state.blocked.includes(m.id), m.id)}
                          </div>
                        ))}
                    </Reveal>
                  </>
                )}
              </div>
            ) : !error ? (
              <p className="lib-note">Loading…</p>
            ) : null}
          </Swap>
          <Reveal open={!!error}>
            <p className="lib-note" role="alert">
              {error}
            </p>
          </Reveal>
        </div>
      </div>
      {state?.policy && (
        <SheetModal
          open={permissionsOpen}
          ariaLabel="MCP permissions"
          onClose={() => showPermissions(false)}
          maxWidthClass="max-w-lg"
          panelClassName="permission-sheet"
        >
          <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
            <h2 className="text-lg font-bold">MCP permissions</h2>
            <button type="button" className="t-btn icon-only" aria-label="Close" onClick={() => showPermissions(false)}>
              <Icon name="x" />
            </button>
          </div>
          <Access policy={state.policy} update={update} />
        </SheetModal>
      )}
    </div>
  );
}
