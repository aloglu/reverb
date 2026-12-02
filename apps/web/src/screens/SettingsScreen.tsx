import { useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type { Appearance, RecallMode, ThemeId, UserPreferences } from '@reverb/shared';
import { apiFetch, type AdminUserItem, type PasskeyItem, type PublicUser } from '../lib/api';
import { playClick } from '../lib/sound';

interface SettingsScreenProps {
  user: PublicUser;
  preferences: UserPreferences;
  passkeys: PasskeyItem[];
  adminUsers: AdminUserItem[];
  onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
  onRefreshAccount: () => Promise<void>;
  onLogout: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function SettingsScreen({
  user,
  preferences,
  passkeys,
  adminUsers,
  onUpdatePreferences,
  onRefreshAccount,
  onLogout,
  onToast,
}: SettingsScreenProps) {
  const [generatedLink, setGeneratedLink] = useState<string | null>(null);

  async function handleAddDevice() {
    try {
      const options = await apiFetch<PublicKeyCredentialCreationOptionsJSON>('/api/auth/passkeys/options', {
        method: 'POST',
      });
      const response = await startRegistration({ optionsJSON: options });
      await apiFetch('/api/auth/passkeys/verify', {
        method: 'POST',
        body: JSON.stringify({ deviceLabel: 'Passkey Device', response }),
      });
      playClick(500);
      onToast('Passkey device added');
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add passkey');
    }
  }

  async function handleDeletePasskey(id: string) {
    try {
      await apiFetch(`/api/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      playClick(320);
      onToast('Passkey removed');
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Cannot remove passkey');
    }
  }

  async function handleMintInvite() {
    const res = await apiFetch<{ url: string }>('/api/admin/invites', { method: 'POST' });
    setGeneratedLink(res.url);
    navigator.clipboard?.writeText(res.url).catch(() => {});
    playClick(480);
    onToast('One-time invite link copied');
  }

  async function handleMintRecovery(userId: string) {
    const res = await apiFetch<{ url: string }>(`/api/admin/users/${encodeURIComponent(userId)}/recovery`, {
      method: 'POST',
    });
    setGeneratedLink(res.url);
    navigator.clipboard?.writeText(res.url).catch(() => {});
    playClick(480);
    onToast('One-time recovery link copied');
  }

  return (
    <section className="w-full max-w-[640px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-5">
      {/* Preferences */}
      <div>
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Preferences
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <div>
              <div className="text-sm font-semibold">Theme</div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                Warm Paper is default
              </div>
            </div>
            <select
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={preferences.theme}
              onChange={(e) => onUpdatePreferences({ theme: e.target.value as ThemeId })}
            >
              <option value="paper">Warm Paper</option>
              <option value="studio">Crisp Studio</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <div>
              <div className="text-sm font-semibold">Appearance</div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                Light, dark, or match system
              </div>
            </div>
            <select
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={preferences.appearance}
              onChange={(e) => onUpdatePreferences({ appearance: e.target.value as Appearance })}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="system">System</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <div>
              <div className="text-sm font-semibold">Show Next Interval</div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                Display next review time on rating keys
              </div>
            </div>
            <button
              className={`switch ${preferences.showIntervals ? 'on' : ''}`}
              onClick={() => onUpdatePreferences({ showIntervals: !preferences.showIntervals })}
              aria-label="Toggle next interval labels"
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <div>
              <div className="text-sm font-semibold">Tactile Sound</div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                Soft paper flip and key click
              </div>
            </div>
            <button
              className={`switch ${preferences.sound ? 'on' : ''}`}
              onClick={() => onUpdatePreferences({ sound: !preferences.sound })}
              aria-label="Toggle tactile sound"
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div>
              <div className="text-sm font-semibold">Default Recall Mode</div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                Can still be toggled per session
              </div>
            </div>
            <select
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={preferences.defaultRecall}
              onChange={(e) => onUpdatePreferences({ defaultRecall: e.target.value as RecallMode })}
            >
              <option value="flip">Flip</option>
              <option value="type">Typed</option>
            </select>
          </div>
        </div>
      </div>

      {/* Passkeys */}
      <div>
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Account &amp; Passkeys
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <div>
              <div className="text-sm font-semibold">{user.displayName}</div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                Role: {user.role}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button className="t-btn" onClick={handleAddDevice}>
                + Add Device
              </button>
              <button className="t-btn" onClick={onLogout}>
                Sign Out
              </button>
            </div>
          </div>

          {passkeys.map((pk) => (
            <div
              key={pk.id}
              className="flex items-center justify-between gap-4 px-4 py-3 border-b last:border-b-0"
              style={{ borderColor: 'var(--line)' }}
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
      </div>

      {/* Server Admin */}
      {user.role === 'admin' && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            Server Admin
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
              <div>
                <div className="text-sm font-semibold">Invite Member</div>
                <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                  One-time passkey onboarding link
                </div>
              </div>
              <button className="t-btn primary" onClick={handleMintInvite}>
                Invite
              </button>
            </div>

            {generatedLink && (
              <div className="px-4 py-3 border-b text-xs break-all select-all" style={{ borderColor: 'var(--line)', background: 'var(--well)' }}>
                {generatedLink}
              </div>
            )}

            {adminUsers.map((u) => (
              <div
                key={u.id}
                className="flex items-center justify-between gap-4 px-4 py-3 border-b last:border-b-0"
                style={{ borderColor: 'var(--line)' }}
              >
                <div>
                  <div className="text-sm font-semibold">{u.displayName}</div>
                  <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
                    {u.role}
                  </div>
                </div>
                <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => handleMintRecovery(u.id)}>
                  Recovery
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
