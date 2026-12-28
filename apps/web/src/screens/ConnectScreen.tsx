import { useEffect, useRef, useState } from 'react';
import { defaultPolicy, permissionKeys, permissions, type AccountPolicy, type Assistant } from '@reverb/shared';
import { apiFetch, type PublicUser } from '../lib/api';
import { useHeightChange } from '../lib/motion';
import { playClick } from '../lib/sound';
import { AuthBrand } from './AuthScreen';
import './connect.css';

type Consent = Pick<Assistant, 'name' | 'domain' | 'userId' | 'clientId'> & { policy: AccountPolicy };
type Choice = AccountPolicy['rights'][keyof AccountPolicy['rights']];
const groups = {
  allow: {
    label: 'Allow',
    summary: 'Read all stacks, cards and study history. Create stacks, submit drafts and use Free Practice.',
  },
  ask: { label: 'Ask', summary: 'Add or edit cards, move items to Trash, record ratings and more.' },
  off: { label: 'Off', summary: 'Access drafts from other sources or grade answers automatically.' },
};

function PermissionGroup({ choice, policy, expanded }: { choice: Choice; policy: AccountPolicy; expanded: boolean }) {
  const keys = permissionKeys.filter((key) => policy.rights[key] === choice);
  const description = useRef<HTMLElement>(null);
  useHeightChange(description, expanded);
  if (!keys.length) return null;
  // A change in Settings can move any action between groups. Only use the short
  // default wording for groups that still contain exactly the default actions.
  const unchanged = permissionKeys.every(
    (key) => (policy.rights[key] === choice) === (defaultPolicy.rights[key] === choice),
  );
  return (
    <div>
      <dt>{groups[choice].label}</dt>
      <dd ref={description}>
        {expanded ? (
          <ul>
            {keys.map((key) => (
              <li key={key}>{permissions[key]}</li>
            ))}
          </ul>
        ) : (
          <span>{unchanged ? groups[choice].summary : keys.map((key) => permissions[key]).join('. ') + '.'}</span>
        )}
      </dd>
    </div>
  );
}

export function ConnectScreen({ request, user }: { request: string; user: PublicUser }) {
  const [client, setClient] = useState<Consent>();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = '/api/connections/consent/' + encodeURIComponent(request);
  useEffect(() => {
    if (!/^[\w-]+$/.test(request)) {
      setError('Invalid connection request. Start again from your assistant.');
      return;
    }
    const controller = new AbortController();
    void apiFetch<Consent>(endpoint, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.userId !== user.id) setError('Your account changed. Reload to review this request.');
        else setClient(data);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [endpoint, request, user.id]);

  async function decide(allow: boolean) {
    if (!client || busy) return;
    playClick(allow ? 420 : 320);
    setBusy(true);
    setError('');
    try {
      const { redirect } = await apiFetch<{ redirect: string }>(endpoint, {
        method: 'POST',
        body: JSON.stringify({ allow, revision: client.policy.revision }),
      });
      window.location.replace(redirect);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="connect-page">
      <article className="connect-card">
        <header>
          <AuthBrand />
          <div className="connect-account">
            Signed in as <bdi>{user.displayName}</bdi>
          </div>
        </header>
        {client ? (
          <>
            <h1>
              Connect <bdi>{client.name}</bdi>?
            </h1>
            <p>
              Apps choose their own names. Only connect if you recognize <strong>{new URL(client.clientId).host}</strong>
              {new URL(client.clientId).host !== client.domain && <> and its return address <strong>{client.domain}</strong></>}.
            </p>
            <div className="connect-heading">
              <h2>Permissions</h2>
              <button
                aria-expanded={expanded}
                aria-controls="permissions"
                onClick={() => {
                  playClick(320);
                  setExpanded(!expanded);
                }}
              >
                {expanded ? 'Show summary' : 'Show all ' + permissionKeys.length}
                <svg
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </div>
            <dl id="permissions">
              {(['allow', 'ask', 'off'] as const).map((choice) => (
                <PermissionGroup key={choice} choice={choice} policy={client.policy} expanded={expanded} />
              ))}
            </dl>
            <p className="connect-note">
              Assistants can answer their own approval prompts. Manage permissions for all assistants in{' '}
              <b>Settings → Connections</b>.
            </p>
          </>
        ) : (
          !error && (
            <p className="mt-5" role="status">
              Loading…
            </p>
          )
        )}
        {error && (
          <p className="mt-5" role="alert">
            {error}
          </p>
        )}
        {client && (
          <footer>
            <button className="t-btn" disabled={busy} onClick={() => decide(false)}>
              Decline
            </button>
            <button className="t-btn primary" disabled={busy} onClick={() => decide(true)}>
              Connect
            </button>
          </footer>
        )}
      </article>
    </main>
  );
}
