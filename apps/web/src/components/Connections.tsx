import { useEffect, useRef, useState } from 'react';
import {
  type AccountPolicy,
  permissions,
  permissionKeys,
  approvalPath,
  type Assistant,
  type Policy,
  type Permission,
} from '@reverb/shared';
import { apiFetch, type PublicUser } from '../lib/api';
import type { ShowToast } from '../lib/toast';
import { playClick } from '../lib/sound';
import { draftsChanged } from '../lib/draftBoard';
import { settingsData, type ConnectionRequests } from '../lib/settingsData';
import { useHeightChange } from '../lib/motion';
import { SheetModal } from './ModalPortal';
import { Warning } from './Warning';
import { ReadOnlyLinks } from './ReadOnlyLinks';
import type { StackSummary } from '../lib/api';
import { Segmented, type SegmentedOption } from './Segmented';
import { Icon } from '../screens/create/icons';
import { Swap } from './Swap';
import { Reveal } from './Field';

export type ConnectionState = {
  enabled: boolean;
  allowed: boolean;
  url: string;
  connections: Assistant[];
  policy: AccountPolicy | null;
  blocked: string[];
};
type Props = {
  user: PublicUser;
  toast: ShowToast;
  stacks: StackSummary[];
  mcp: ReturnType<typeof useConnections>;
};
const base = '/api/connections';
const approvals = '/api/approvals';
const choices: SegmentedOption<Policy['rights'][Permission]>[] = [
  { value: 'off', label: 'Off' },
  { value: 'ask', label: 'Ask' },
  { value: 'allow', label: 'Allow' },
];
/** Adding cards directly has no Ask: cards that wait for an answer are drafts. */
const direct: typeof choices = [
  { value: 'off', label: 'Off' },
  { value: 'allow', label: 'On' },
];
const send = (url: string, method: string, body?: object) =>
  apiFetch<unknown>(url, { method, body: body && JSON.stringify(body) });

function focusDialogPanel(el: HTMLElement | null) {
  el?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
}

function scrollDialogTop(el: HTMLElement | null) {
  const panel = el?.closest<HTMLElement>('[role="dialog"]');
  if (panel) panel.scrollTop = 0;
}

type Right = Policy['rights'][Permission];
/** The same choice for every action. Adding cards directly cannot ask, so it is off then. */
const allRights = (choice: Right) =>
  Object.fromEntries(
    permissionKeys.map((k) => [k, k === 'create' && choice === 'ask' ? 'off' : choice]),
  ) as Policy['rights'];
const allSaid: Record<Right, string> = {
  off: 'Everything is off',
  ask: 'Everything asks first',
  allow: 'Everything is allowed',
};

function Access({
  policy,
  update,
  toast,
}: {
  policy: AccountPolicy;
  update: (rights: Policy['rights']) => void;
  toast: ShowToast;
}) {
  // One choice for all, or null when the actions have different choices.
  const all =
    choices.map((c) => c.value).find((v) => {
      const same = allRights(v);
      return permissionKeys.every((k) => policy.rights[k] === same[k]);
    }) ?? null;
  return (
    <>
      <p className="lib-note">
        These choices apply to all your stacks and assistants, including future connections. An assistant can answer its
        own approval forms. Use Off to block an action.
      </p>
      <div className="lib-line justify-between">
        <b>All permissions</b>
        <Segmented
          ariaLabel="All permissions"
          options={choices}
          value={all}
          onChange={(v) => {
            // One tap changes every choice, so it can be taken back.
            const before = policy.rights;
            update(allRights(v));
            toast(allSaid[v], 'info', { label: 'Undo', run: () => update(before) });
          }}
        />
      </div>
      {permissionKeys.map((k) => (
        <div key={k} className="lib-line justify-between">
          <span>{permissions[k]}</span>
          <Segmented
            ariaLabel={permissions[k]}
            options={k === 'create' ? direct : choices}
            value={policy.rights[k]}
            onChange={(v) => update({ ...policy.rights, [k]: v })}
          />
        </div>
      ))}
    </>
  );
}

/** Connections and Edit Member use the same response, even when requests finish out of order. */
export function useConnections() {
  const [state, set] = useState(() => settingsData().connections);
  const revision = useRef(0);
  const cache = settingsData();

  function save(next: ConnectionState) {
    if (cache !== settingsData()) return;
    revision.current++;
    set(next);
    cache.connections = next;
  }

  async function refresh() {
    const id = ++revision.current;
    const next = await apiFetch<ConnectionState>(base);
    if (id === revision.current) save(next);
  }

  function patch(changes: Partial<ConnectionState>) {
    if (cache.connections) save({ ...cache.connections, ...changes });
  }

  return { state, patch, refresh };
}

export function Connections({ user, toast, mcp, stacks }: Props) {
  const { state, patch } = mcp;
  const [requests, load] = useState<ConnectionRequests>(() => settingsData().requests ?? { pending: [], activity: [] });
  const [permissionsOpen, showPermissions] = useState(false);
  const [assistantsOpen, setAssistantsOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [busy, block] = useState(false);
  const [error, warn] = useState('');
  const [permissionsError, setPermissionsError] = useState('');
  const [assistantsError, setAssistantsError] = useState('');
  const [activityError, setActivityError] = useState('');
  const [askDisableServer, setAskDisableServer] = useState(false);
  const [askDisconnect, setAskDisconnect] = useState('');
  const lock = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const permissionsButton = useRef<HTMLButtonElement>(null);
  const permissionsHeading = useRef<HTMLHeadingElement>(null);
  const assistantsHeading = useRef<HTMLHeadingElement>(null);
  const activityHeading = useRef<HTMLHeadingElement>(null);
  const permissionsOpenRef = useRef(permissionsOpen);
  permissionsOpenRef.current = permissionsOpen;
  useHeightChange(body, state?.enabled);

  // Keep focus inside the dialog when a Swap or row removal unmounts the focused button.
  useEffect(() => {
    if (assistantsOpen) focusDialogPanel(assistantsHeading.current);
  }, [assistantsOpen, askDisconnect, state?.connections.length]);

  useEffect(() => {
    if (activityOpen) focusDialogPanel(activityHeading.current);
  }, [activityOpen, requests.activity]);

  useEffect(() => {
    if (permissionsError) scrollDialogTop(permissionsHeading.current);
  }, [permissionsError]);
  useEffect(() => {
    if (assistantsError) scrollDialogTop(assistantsHeading.current);
  }, [assistantsError]);
  useEffect(() => {
    if (activityError) scrollDialogTop(activityHeading.current);
  }, [activityError]);

  async function run(onError: (msg: string) => void, fn: () => Promise<void>) {
    if (lock.current) return;
    onError('');
    block(true);
    lock.current = true;
    try {
      await fn();
      playClick(420);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      block(false);
      lock.current = false;
    }
  }

  const fetchId = useRef(0);
  async function refresh() {
    const id = ++fetchId.current;
    const cache = settingsData();
    await Promise.all([
      mcp.refresh(),
      apiFetch<ConnectionRequests>(approvals).then((items) => {
        if (id !== fetchId.current || cache !== settingsData()) return;
        cache.requests = items;
        load(items);
      }),
    ]);
  }

  useEffect(() => {
    const reload = () => void refresh().catch((e) => warn(e.message));
    reload();
    // Returning from an approval can restore Settings from browser history.
    window.addEventListener('pageshow', reload);
    return () => window.removeEventListener('pageshow', reload);
  }, []);

  // The thumb moves immediately. Serialize writes so quick changes share the
  // revision returned by the server, even when the sheet has already closed.
  const pendingRights = useRef<Policy['rights'] | null>(null);
  function update(rights: Policy['rights']) {
    if (!state?.policy) return;
    playClick(420);
    setPermissionsError('');
    patch({ policy: { ...state.policy, rights } });
    if (pendingRights.current) {
      pendingRights.current = rights;
      return;
    }
    pendingRights.current = rights;
    // A settings fetch started before this choice can still be in flight.
    fetchId.current++;
    void savePermissions(state.policy);
  }
  // Undo in a toast runs later, so it needs the revision of that moment.
  const latestUpdate = useRef(update);
  latestUpdate.current = update;
  async function savePermissions(policy: AccountPolicy) {
    lock.current = true;
    block(true);
    try {
      while (pendingRights.current) {
        const rights = pendingRights.current;
        policy = await apiFetch<AccountPolicy>(base + '/permissions', {
          method: 'PATCH',
          body: JSON.stringify({ rights, revision: policy.revision }),
        });
        load((r) => ({ ...r, pending: [] }));
        if (pendingRights.current === rights) pendingRights.current = null;
      }
      patch({ policy });
    } catch (e) {
      pendingRights.current = null;
      patch({ policy });
      const msg = (e as Error).message;
      if (permissionsOpenRef.current) setPermissionsError(msg);
      else toast(msg);
      await refresh().catch(() => {});
    } finally {
      block(false);
      lock.current = false;
    }
  }

  function closeAssistants() {
    setAssistantsOpen(false);
    setAskDisconnect('');
    setAssistantsError('');
    // Revoking the last connection removes the Open button.
    if (!state?.connections.length) permissionsButton.current?.focus({ preventScroll: true });
  }

  function setServerEnabled(enabled: boolean) {
    void run(warn, async () => {
      await send(base + '/admin', 'PATCH', { enabled });
      setAskDisableServer(false);
      showPermissions(false);
      patch(enabled ? { enabled } : { enabled, allowed: false, connections: [], policy: null });
      await refresh();
    });
  }

  const connections = state?.connections ?? [];
  const leaving = connections.find((c) => c.id === askDisconnect);

  return (
    <div id="settings-connections" className="settings-section">
      <h2
        className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2 scroll-mt-6 outline-none"
        style={{ color: 'var(--ink-3)' }}
      >
        Connections
      </h2>
      <div className="lib-settings connections">
        <div className="lib-content" ref={body}>
          {state ? (
            <div className="connection-main">
              {user.role === 'admin' && (
                <div className="lib-line flex-wrap justify-between">
                  <b>MCP Server</b>
                  <button
                    type="button"
                    className={state.enabled ? 'switch on' : 'switch'}
                    role="switch"
                    aria-checked={state.enabled}
                    aria-label="MCP Server"
                    disabled={busy}
                    onClick={() => (state.enabled ? setAskDisableServer(true) : setServerEnabled(true))}
                  />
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
                      type="button"
                      className="t-btn shrink-0"
                      onClick={() =>
                        void run(warn, async () => {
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
                        type="button"
                        className="t-btn shrink-0"
                        aria-haspopup="dialog"
                        ref={permissionsButton}
                        aria-disabled={busy}
                        onClick={() => {
                          if (!busy) {
                            setPermissionsError('');
                            showPermissions(true);
                          }
                        }}
                      >
                        Edit
                      </button>
                    </div>
                  )}
                  {requests.pending.map((a) => (
                    <a key={a.id} className="lib-row" href={approvalPath(a.id)}>
                      <b>Review · {a.name}</b>
                      <span>{a.summary}</span>
                    </a>
                  ))}
                  {state.connections.length > 0 && (
                    <div className="lib-line justify-between">
                      <b>
                        Assistants
                        <span className="row-count tabular-nums">{state.connections.length}</span>
                      </b>
                      <button
                        type="button"
                        className="t-btn shrink-0"
                        aria-haspopup="dialog"
                        onClick={() => {
                          setAskDisconnect('');
                          setAssistantsError('');
                          setAssistantsOpen(true);
                        }}
                      >
                        Open
                      </button>
                    </div>
                  )}
                </>
              )}
              {requests.activity.length > 0 && (
                <div className="lib-line justify-between">
                  <b>Recent Activity</b>
                  <button
                    type="button"
                    className="t-btn shrink-0"
                    aria-haspopup="dialog"
                    onClick={() => {
                      setActivityError('');
                      setActivityOpen(true);
                    }}
                  >
                    Open
                  </button>
                </div>
              )}
              <ReadOnlyLinks stacks={stacks} toast={toast} />
            </div>
          ) : !error ? (
            <p className="lib-note">Loading…</p>
          ) : null}
          <Reveal open={!!error}>
            <p className="lib-note" role="alert">
              {error}
            </p>
          </Reveal>
        </div>
      </div>

      <SheetModal
        open={askDisableServer}
        ariaLabel="Turn Off MCP Server"
        noFields
        onClose={() => !busy && setAskDisableServer(false)}
        maxWidthClass="max-w-sm"
      >
        <Warning
          title="Turn off the MCP server?"
          action="Turn Off"
          busy={busy}
          error={error}
          onCancel={() => setAskDisableServer(false)}
          onConfirm={() => setServerEnabled(false)}
        >
          This disconnects the assistants of every member. To use them again, each member connects them again.
        </Warning>
      </SheetModal>

      {state?.policy && (
        <SheetModal
          open={permissionsOpen}
          ariaLabel="MCP Permissions"
          onClose={() => {
            showPermissions(false);
            setPermissionsError('');
          }}
          maxWidthClass="max-w-lg"
          panelClassName="permission-sheet"
        >
          <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
            <h2 ref={permissionsHeading} className="text-lg font-bold">
              MCP Permissions
            </h2>
            <button
              type="button"
              className="t-btn icon-only"
              aria-label="Close"
              onClick={() => {
                showPermissions(false);
                setPermissionsError('');
              }}
            >
              <Icon name="x" />
            </button>
          </div>
          <Reveal open={!!permissionsError}>
            <p className="lib-note" role="alert">
              {permissionsError}
            </p>
          </Reveal>
          <Access
            policy={state.policy}
            update={(rights) => latestUpdate.current(rights)}
            toast={toast}
          />
        </SheetModal>
      )}

      <SheetModal
        open={assistantsOpen}
        ariaLabel={leaving ? 'Disconnect Assistant' : 'Assistants'}
        onClose={closeAssistants}
        maxWidthClass="max-w-lg"
      >
        <Swap id={leaving ? 'ask' : 'list'}>
          {leaving ? (
            <Warning
              heading={assistantsHeading}
              title={`Disconnect “${leaving.name}”?`}
              action="Disconnect"
              busy={busy}
              error={assistantsError}
              onCancel={() => setAskDisconnect('')}
              onConfirm={() =>
                void run(setAssistantsError, async () => {
                  await send(base + '/' + leaving.id, 'DELETE');
                  patch({ connections: connections.filter((item) => item.id !== leaving.id) });
                  setAskDisconnect('');
                  await refresh();
                  toast('Assistant disconnected');
                })
              }
            >
              It can no longer use your stacks. To use it again, connect it again.
            </Warning>
          ) : (
            <>
              <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
                <h2 ref={assistantsHeading} className="text-lg font-bold">
                  Assistants
                </h2>
                <button
                  type="button"
                  className="t-btn icon-only"
                  aria-label="Close"
                  onClick={closeAssistants}
                >
                  <Icon name="x" />
                </button>
              </div>
              <div className="lib-content pop-lines">
                {state && state.connections.length > 0 ? (
                  state.connections.map((c) => (
                    <div key={c.id} className="lib-line">
                      <div className="min-w-0 flex-1">
                        <b>{c.name}</b>
                        <div className="draft-status">{c.domain}</div>
                      </div>
                      <button
                        type="button"
                        className="t-btn ix-del"
                        aria-label={'Disconnect ' + c.name}
                        disabled={busy}
                        onClick={() => {
                          setAssistantsError('');
                          setAskDisconnect(c.id);
                        }}
                      >
                        Disconnect
                      </button>
                    </div>
                  ))
                ) : (
                  <p className="lib-note">No assistants connected.</p>
                )}
              </div>
            </>
          )}
        </Swap>
      </SheetModal>

      <SheetModal
        open={activityOpen}
        ariaLabel="Recent Activity"
        onClose={() => {
          setActivityOpen(false);
          setActivityError('');
        }}
        maxWidthClass="max-w-lg"
      >
        <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
          <h2 ref={activityHeading} className="text-lg font-bold">
            Recent Activity
          </h2>
          <button
            type="button"
            className="t-btn icon-only"
            aria-label="Close"
            onClick={() => {
              setActivityOpen(false);
              setActivityError('');
            }}
          >
            <Icon name="x" />
          </button>
        </div>
        <div className="lib-content pop-lines">
          <Reveal open={!!activityError}>
            <p className="lib-note" role="alert">
              {activityError}
            </p>
          </Reveal>
          <p className="lib-note">
            Changes in the last 30 days. Undo is available for unchanged cards, recent ratings and items still in Trash.
          </p>
          {requests.activity.map((a) => (
            <div key={a.id} className="lib-line">
              <div className="flex-1 min-w-0">
                {a.summary}
                <div className="draft-status">
                  {a.name} · {new Date(a.time).toLocaleString()} · {a.outcome}
                </div>
              </div>
              {a.undoable && (
                <button
                  type="button"
                  className="t-btn shrink-0"
                  disabled={busy}
                  onClick={() =>
                    void run(setActivityError, async () => {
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
        </div>
      </SheetModal>
    </div>
  );
}
