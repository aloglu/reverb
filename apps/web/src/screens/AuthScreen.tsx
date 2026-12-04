import { useEffect, useState } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { apiFetch } from '../lib/api';

interface AuthScreenProps {
  initialized: boolean;
  tokenPath: { type: 'invite' | 'recovery'; token: string } | null;
  onAuthenticated: () => void;
}

interface TokenInfo {
  type: 'invite' | 'recovery';
  displayName: string | null;
  expiresAt: number;
}

function defaultDeviceLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/i.test(ua)) return 'iOS Passkey';
  if (/Android/i.test(ua)) return 'Android Passkey';
  if (/Mac/i.test(ua)) return 'Mac Passkey';
  if (/Windows/i.test(ua)) return 'Windows Passkey';
  if (/Linux/i.test(ua)) return 'Linux Passkey';
  return 'Passkey Device';
}

export function AuthScreen({ initialized, tokenPath, onAuthenticated }: AuthScreenProps) {
  const [displayName, setDisplayName] = useState('');
  const [deviceLabel, setDeviceLabel] = useState(defaultDeviceLabel);
  const [removeOtherPasskeys, setRemoveOtherPasskeys] = useState(false);
  const [tokenInfo, setTokenInfo] = useState<TokenInfo | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tokenPath) return;
    setTokenError(null);
    apiFetch<TokenInfo>(`/api/auth/token/${encodeURIComponent(tokenPath.token)}`)
      .then((info) => setTokenInfo(info))
      .catch((err) => setTokenError(err instanceof Error ? err.message : 'Invalid link.'));
  }, [tokenPath]);

  async function handleSetup(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const options = await apiFetch<PublicKeyCredentialCreationOptionsJSON>('/api/auth/setup/options', {
        method: 'POST',
        body: JSON.stringify({ displayName }),
      });
      const response = await startRegistration({ optionsJSON: options });
      await apiFetch('/api/auth/setup/verify', {
        method: 'POST',
        body: JSON.stringify({ displayName, deviceLabel, response }),
      });
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey setup failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogin() {
    setError(null);
    setBusy(true);
    try {
      const options = await apiFetch<PublicKeyCredentialRequestOptionsJSON>('/api/auth/login/options', {
        method: 'POST',
      });
      const response = await startAuthentication({ optionsJSON: options });
      await apiFetch('/api/auth/login/verify', {
        method: 'POST',
        body: JSON.stringify({ response }),
      });
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleTokenRegister(e: React.FormEvent) {
    e.preventDefault();
    if (!tokenPath || !tokenInfo) return;
    setError(null);
    setBusy(true);
    try {
      const options = await apiFetch<PublicKeyCredentialCreationOptionsJSON>(
        `/api/auth/token/${encodeURIComponent(tokenPath.token)}/options`,
        {
          method: 'POST',
          body: JSON.stringify(tokenInfo.type === 'invite' ? { displayName } : {}),
        },
      );
      const response = await startRegistration({ optionsJSON: options });
      await apiFetch(`/api/auth/token/${encodeURIComponent(tokenPath.token)}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          displayName: displayName || undefined,
          deviceLabel,
          response,
          removeOtherPasskeys: tokenInfo.type === 'recovery' && removeOtherPasskeys,
        }),
      });
      window.history.replaceState({}, '', '/');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey registration failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-dvh flex flex-col items-center justify-center p-5">
      <div
        className="w-full max-w-sm rounded-2xl p-6 flex flex-col gap-5"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--line)',
          boxShadow: 'var(--card-shadow)',
        }}
      >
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

        {tokenPath ? (
          tokenError ? (
            <div className="flex flex-col gap-3">
              <div className="text-sm font-semibold" style={{ color: 'var(--c-again)' }}>
                {tokenError}
              </div>
              <button
                className="t-btn"
                onClick={() => {
                  window.history.replaceState({}, '', '/');
                  window.location.reload();
                }}
              >
                Go to Sign In
              </button>
            </div>
          ) : !tokenInfo ? (
            <div className="text-sm" style={{ color: 'var(--ink-2)' }}>
              Checking link…
            </div>
          ) : (
            <form className="flex flex-col gap-4" onSubmit={handleTokenRegister}>
              <div>
                <h1 className="text-base font-bold">
                  {tokenInfo.type === 'invite' ? 'Accept Invite' : `Recover ${tokenInfo.displayName ?? 'Account'}`}
                </h1>
                <p className="text-xs mt-1" style={{ color: 'var(--ink-2)' }}>
                  {tokenInfo.type === 'invite'
                    ? 'Register a passkey to create your account.'
                    : 'Register a new passkey to regain access.'}
                </p>
              </div>

              {tokenInfo.type === 'invite' && (
                <div className="flex flex-col gap-1">
                  <label htmlFor="auth-display-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                    Display Name
                  </label>
                  <input
                    id="auth-display-name"
                    className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Alex"
                    required
                  />
                </div>
              )}

              <div className="flex flex-col gap-1">
                <label htmlFor="auth-device-label" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                  Device Label
                </label>
                <input
                  id="auth-device-label"
                  className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  value={deviceLabel}
                  onChange={(e) => setDeviceLabel(e.target.value)}
                  required
                />
              </div>

              {tokenInfo.type === 'recovery' && (
                <label className="flex items-start gap-3 py-1.5 text-xs cursor-pointer" style={{ color: 'var(--ink-2)' }}>
                  <input
                    type="checkbox"
                    className="t-check"
                    checked={removeOtherPasskeys}
                    onChange={(e) => setRemoveOtherPasskeys(e.target.checked)}
                  />
                  <span>
                    <span className="font-semibold" style={{ color: 'var(--ink)' }}>
                      Remove my old passkeys
                    </span>
                    <br />
                    Do this if a device was lost or stolen. Only the new passkey will work.
                  </span>
                </label>
              )}

              {error && (
                <div className="text-xs font-medium" style={{ color: 'var(--c-again)' }}>
                  {error}
                </div>
              )}

              <button className="t-btn primary w-full" style={{ height: 40 }} disabled={busy} type="submit">
                {busy ? 'Waiting for passkey…' : 'Register Passkey'}
              </button>
            </form>
          )
        ) : !initialized ? (
          <form className="flex flex-col gap-4" onSubmit={handleSetup}>
            <div>
              <h1 className="text-base font-bold">First-Run Setup</h1>
              <p className="text-xs mt-1" style={{ color: 'var(--ink-2)' }}>
                Create the instance admin account with a passkey.
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="auth-display-name-2" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Display Name
              </label>
              <input
                id="auth-display-name-2"
                className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Your name"
                required
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="auth-device-label-2" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Device Label
              </label>
              <input
                id="auth-device-label-2"
                className="w-full rounded-xl px-3 py-2 text-sm outline-none"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                required
              />
            </div>

            {error && (
              <div className="text-xs font-medium" style={{ color: 'var(--c-again)' }}>
                {error}
              </div>
            )}

            <button className="t-btn primary w-full" style={{ height: 40 }} disabled={busy} type="submit">
              {busy ? 'Waiting for passkey…' : 'Create Admin Passkey'}
            </button>
          </form>
        ) : (
          <div className="flex flex-col gap-4">
            <div>
              <h1 className="text-base font-bold">Sign In</h1>
              <p className="text-xs mt-1" style={{ color: 'var(--ink-2)' }}>
                Use your saved passkey to continue.
              </p>
            </div>

            {error && (
              <div className="text-xs font-medium" style={{ color: 'var(--c-again)' }}>
                {error}
              </div>
            )}

            <button className="t-btn primary w-full" style={{ height: 42 }} disabled={busy} onClick={handleLogin}>
              {busy ? 'Waiting for passkey…' : 'Sign in with Passkey'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
