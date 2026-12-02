import { useCallback, useEffect, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { DEFAULT_USER_PREFERENCES, type Appearance, type ThemeId } from '@reverb/shared';
import { apiFetch, type AdminUserItem, type AuthStatus, type PasskeyItem } from './lib/api';
import { AuthScreen } from './screens/AuthScreen';

function parseTokenFromPath(): { type: 'invite' | 'recovery'; token: string } | null {
  const path = window.location.pathname;
  const inviteMatch = path.match(/^\/invite\/([^/]+)$/);
  if (inviteMatch) return { type: 'invite', token: decodeURIComponent(inviteMatch[1]) };
  const recoverMatch = path.match(/^\/recover\/([^/]+)$/);
  if (recoverMatch) return { type: 'recovery', token: decodeURIComponent(recoverMatch[1]) };
  return null;
}

export function App() {
  const [surface, setSurface] = useState<ThemeId>(DEFAULT_USER_PREFERENCES.theme);
  const [appearance, setAppearance] = useState<Exclude<Appearance, 'system'>>('light');
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [adminUsers, setAdminUsers] = useState<AdminUserItem[]>([]);
  const [generatedLink, setGeneratedLink] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tokenPath, setTokenPath] = useState(parseTokenFromPath);

  useEffect(() => {
    document.documentElement.dataset.surface = surface;
    document.documentElement.dataset.theme = appearance;
  }, [surface, appearance]);

  const loadStatus = useCallback(async () => {
    const data = await apiFetch<AuthStatus>('/api/auth/status');
    setStatus(data);
    if (data.user) {
      setTokenPath(null);
      const pk = await apiFetch<{ passkeys: PasskeyItem[] }>('/api/auth/passkeys');
      setPasskeys(pk.passkeys);
      if (data.user.role === 'admin') {
        const adm = await apiFetch<{ users: AdminUserItem[] }>('/api/admin/users');
        setAdminUsers(adm.users);
      }
    }
  }, []);

  useEffect(() => {
    loadStatus().catch(() => setStatus({ initialized: true, user: null }));
  }, [loadStatus]);

  async function handleAddDevice() {
    setNotice(null);
    try {
      const options = await apiFetch<PublicKeyCredentialCreationOptionsJSON>('/api/auth/passkeys/options', {
        method: 'POST',
      });
      const response = await startRegistration({ optionsJSON: options });
      await apiFetch('/api/auth/passkeys/verify', {
        method: 'POST',
        body: JSON.stringify({ deviceLabel: 'Additional Passkey', response }),
      });
      setNotice('New passkey device added.');
      await loadStatus();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to add passkey.');
    }
  }

  async function handleDeletePasskey(id: string) {
    setNotice(null);
    try {
      await apiFetch(`/api/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setNotice('Passkey removed.');
      await loadStatus();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Cannot remove passkey.');
    }
  }

  async function handleMintInvite() {
    setNotice(null);
    const res = await apiFetch<{ url: string }>('/api/admin/invites', { method: 'POST' });
    setGeneratedLink(res.url);
    navigator.clipboard?.writeText(res.url).catch(() => {});
    setNotice('One-time invite link created (valid 24h).');
  }

  async function handleMintRecovery(userId: string) {
    setNotice(null);
    const res = await apiFetch<{ url: string }>(`/api/admin/users/${encodeURIComponent(userId)}/recovery`, {
      method: 'POST',
    });
    setGeneratedLink(res.url);
    navigator.clipboard?.writeText(res.url).catch(() => {});
    setNotice('One-time recovery link created (valid 1h).');
  }

  async function handleLogout() {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    setGeneratedLink(null);
    setNotice(null);
    await loadStatus();
  }

  if (!status) {
    return (
      <div className="min-h-dvh flex items-center justify-center text-sm" style={{ color: 'var(--ink-2)' }}>
        Loading reverb…
      </div>
    );
  }

  if (!status.user || tokenPath) {
    return <AuthScreen initialized={status.initialized} tokenPath={tokenPath} onAuthenticated={loadStatus} />;
  }

  return (
    <div className="min-h-dvh flex flex-col items-center p-5">
      <div className="w-full max-w-xl flex flex-col gap-5">
        <header className="flex items-center justify-between gap-3 py-2">
          <div className="flex items-center gap-2 font-bold text-lg tracking-tight">
            <svg
              className="w-5 h-5"
              style={{ color: 'var(--accent)' }}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
            >
              <rect x="3" y="5" width="11" height="14" rx="2.5" fill="currentColor" fillOpacity="0.16" />
              <path d="M17.5 7.5c1.6 1.5 1.6 7.5 0 9" />
              <path d="M20.5 5.2c2.5 2.6 2.5 11 0 13.6" opacity="0.55" />
            </svg>
            <span>reverb</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              className="t-btn"
              onClick={() => setSurface((s) => (s === 'paper' ? 'studio' : 'paper'))}
            >
              {surface === 'paper' ? 'Warm Paper' : 'Crisp Studio'}
            </button>
            <button
              className="t-btn"
              onClick={() => setAppearance((a) => (a === 'light' ? 'dark' : 'light'))}
            >
              {appearance === 'light' ? 'Dark' : 'Light'}
            </button>
            <button className="t-btn" onClick={handleLogout}>
              Sign Out
            </button>
          </div>
        </header>

        {notice && (
          <div
            className="rounded-xl px-4 py-2.5 text-xs font-semibold"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
          >
            {notice}
          </div>
        )}

        <section
          className="rounded-2xl p-5 flex flex-col gap-4"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-bold">{status.user.displayName}</div>
              <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
                Signed in as {status.user.role} · Passkeys ({passkeys.length})
              </div>
            </div>
            <button className="t-btn" onClick={handleAddDevice}>
              + Add Device
            </button>
          </div>

          <div className="flex flex-col gap-2">
            {passkeys.map((pk) => (
              <div
                key={pk.id}
                className="flex items-center justify-between gap-3 rounded-xl px-3 py-2"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
              >
                <div className="text-xs font-semibold">{pk.deviceLabel}</div>
                {passkeys.length > 1 && (
                  <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => handleDeletePasskey(pk.id)}>
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>

        {status.user.role === 'admin' && (
          <section
            className="rounded-2xl p-5 flex flex-col gap-4"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-bold">Server Admin</div>
                <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
                  Invite new members or recover locked-out accounts
                </div>
              </div>
              <button className="t-btn primary" onClick={handleMintInvite}>
                Invite
              </button>
            </div>

            {generatedLink && (
              <div
                className="rounded-xl p-3 text-xs break-all select-all"
                style={{ background: 'var(--well)', color: 'var(--ink)' }}
              >
                {generatedLink}
              </div>
            )}

            <div className="flex flex-col gap-2">
              {adminUsers.map((u) => (
                <div
                  key={u.id}
                  className="flex items-center justify-between gap-3 rounded-xl px-3 py-2"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
                >
                  <div>
                    <div className="text-xs font-semibold">
                      {u.displayName} ({u.role})
                    </div>
                  </div>
                  <button
                    className="t-btn"
                    style={{ height: 28, fontSize: 12 }}
                    onClick={() => handleMintRecovery(u.id)}
                  >
                    Recovery Link
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
