import { useEffect, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type { AiAccessMode, AiProvider, Appearance, RecallMode, ThemeId, UserPreferences } from '@reverb/shared';
import { apiFetch, type AdminUserItem, type PasskeyItem, type PublicUser } from '../lib/api';
import { playClick } from '../lib/sound';

interface AiConfigState {
  aiAccessMode: AiAccessMode;
  serverKeyConfigured: boolean;
  serverProvider: AiProvider | null;
  serverModel: string | null;
  byokConfigured: boolean;
  byokProvider: AiProvider;
  byokModel: string;
  budgetCents: number;
  tokenCap: number;
  usage: {
    usedMicroUsd: number;
    usedCents: number;
    usedTokens: number;
    requestCount: number;
  };
}

interface SettingsScreenProps {
  user: PublicUser;
  preferences: UserPreferences;
  passkeys: PasskeyItem[];
  adminUsers: AdminUserItem[];
  onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
  onRefreshAccount: () => Promise<void>;
  onOpenHelp: () => void;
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
  onOpenHelp,
  onLogout,
  onToast,
}: SettingsScreenProps) {
  const [generatedLink, setGeneratedLink] = useState<string | null>(null);
  const [aiCfg, setAiCfg] = useState<AiConfigState | null>(null);
  const [byokProvider, setByokProvider] = useState<AiProvider>('openrouter');
  const [byokModel, setByokModel] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [srvProvider, setSrvProvider] = useState<AiProvider>('openrouter');
  const [srvModel, setSrvModel] = useState('');
  const [srvKey, setSrvKey] = useState('');

  async function loadAiConfig() {
    const data = await apiFetch<AiConfigState>('/api/ai/config');
    setAiCfg(data);
    setByokProvider(data.byokProvider);
    setByokModel(data.byokModel);
    if (data.serverProvider) setSrvProvider(data.serverProvider);
    if (data.serverModel) setSrvModel(data.serverModel);
  }

  useEffect(() => {
    loadAiConfig().catch(() => {});
  }, []);

  async function handleAiModeChange(mode: AiAccessMode) {
    try {
      await apiFetch('/api/ai/config', { method: 'PUT', body: JSON.stringify({ aiAccessMode: mode }) });
      playClick(380);
      await loadAiConfig();
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not change AI source');
    }
  }

  async function handleSaveByok() {
    if (!byokKey.trim()) return;
    try {
      await apiFetch('/api/ai/config', {
        method: 'PUT',
        body: JSON.stringify({
          aiAccessMode: 'byok',
          provider: byokProvider,
          model: byokModel.trim() || undefined,
          apiKey: byokKey.trim(),
        }),
      });
      setByokKey('');
      playClick(500);
      onToast('API key encrypted and saved');
      await loadAiConfig();
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save key');
    }
  }

  async function handleSaveServerKey() {
    if (!srvKey.trim()) return;
    try {
      await apiFetch('/api/admin/ai-key', {
        method: 'PUT',
        body: JSON.stringify({
          provider: srvProvider,
          model: srvModel.trim() || undefined,
          apiKey: srvKey.trim(),
        }),
      });
      setSrvKey('');
      playClick(500);
      onToast('Server AI key encrypted and saved');
      await loadAiConfig();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save server key');
    }
  }

  async function handleToggleMemberAi(target: AdminUserItem) {
    const nextMode: AiAccessMode = target.aiAccessMode === 'shared' ? 'off' : 'shared';
    await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}/ai`, {
      method: 'PATCH',
      body: JSON.stringify({ aiAccessMode: nextMode }),
    });
    playClick(380);
    onToast(`Updated shared AI access for ${target.displayName}`);
    await onRefreshAccount();
  }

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
    <section className="screen-in w-full max-w-[640px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-5">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-bold tracking-tight">Settings</h1>
        <button className="t-btn" onClick={onOpenHelp}>
          Guide &amp; FAQ
        </button>
      </div>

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

      {/* AI Generation */}
      {aiCfg && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            AI Generation
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
              <div>
                <div className="text-sm font-semibold">Key Source</div>
                <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                  Use server key, bring your own, or disable AI
                </div>
              </div>
              <select
                className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                value={aiCfg.aiAccessMode}
                onChange={(e) => handleAiModeChange(e.target.value as AiAccessMode)}
              >
                <option value="off">Disabled</option>
                <option value="shared">Server Shared Key</option>
                <option value="byok">My Own Key (BYOK)</option>
              </select>
            </div>

            {aiCfg.aiAccessMode === 'byok' && (
              <div className="flex flex-col gap-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select
                    className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                    value={byokProvider}
                    onChange={(e) => setByokProvider(e.target.value as AiProvider)}
                  >
                    <option value="openrouter">OpenRouter</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="openai">OpenAI</option>
                    <option value="google">Google Gemini</option>
                  </select>
                  <input
                    className="rounded-xl px-3 py-1.5 text-xs outline-none"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                    value={byokModel}
                    onChange={(e) => setByokModel(e.target.value)}
                    placeholder="Model ID (optional)"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <input
                    className="flex-1 rounded-xl px-3 py-1.5 text-xs outline-none"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                    type="password"
                    value={byokKey}
                    onChange={(e) => setByokKey(e.target.value)}
                    placeholder={aiCfg.byokConfigured ? 'Saved (enter new key to replace)' : 'sk-…'}
                  />
                  <button className="t-btn primary" onClick={handleSaveByok}>
                    Save Key
                  </button>
                </div>
                <div className="text-[11px]" style={{ color: 'var(--ink-3)' }}>
                  Encrypted at rest with AES-256-GCM.
                </div>
              </div>
            )}

            <div className="flex flex-col gap-2 px-4 py-3.5">
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-sm font-semibold">Monthly Usage</div>
                <span className="text-xs font-bold tabular-nums" style={{ color: 'var(--ink-2)' }}>
                  ${(aiCfg.usage.usedCents / 100).toFixed(2)} / ${(aiCfg.budgetCents / 100).toFixed(2)} est.
                </span>
              </div>
              <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--well)' }}>
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.min(100, Math.round((aiCfg.usage.usedCents / Math.max(1, aiCfg.budgetCents)) * 100))}%`,
                    background: 'var(--accent)',
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      )}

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

            <div className="flex flex-col gap-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
              <div className="text-sm font-semibold">Server Shared AI Key</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <select
                  className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  value={srvProvider}
                  onChange={(e) => setSrvProvider(e.target.value as AiProvider)}
                >
                  <option value="openrouter">OpenRouter</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="openai">OpenAI</option>
                  <option value="google">Google Gemini</option>
                </select>
                <input
                  className="rounded-xl px-3 py-1.5 text-xs outline-none"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  value={srvModel}
                  onChange={(e) => setSrvModel(e.target.value)}
                  placeholder="Model ID (optional)"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  className="flex-1 rounded-xl px-3 py-1.5 text-xs outline-none"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  type="password"
                  value={srvKey}
                  onChange={(e) => setSrvKey(e.target.value)}
                  placeholder={aiCfg?.serverKeyConfigured ? 'Server key saved (enter new to replace)' : 'sk-…'}
                />
                <button className="t-btn primary" onClick={handleSaveServerKey}>
                  Save
                </button>
              </div>
            </div>

            {adminUsers.map((u) => (
              <div
                key={u.id}
                className="flex items-center justify-between gap-4 px-4 py-3 border-b last:border-b-0"
                style={{ borderColor: 'var(--line)' }}
              >
                <div>
                  <div className="text-sm font-semibold">{u.displayName}</div>
                  <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
                    {u.role} · {u.aiAccessMode === 'shared' ? `Shared AI ($${(u.monthlyBudgetCents / 100).toFixed(2)}/mo)` : u.aiAccessMode}
                  </div>
                </div>
                <div className="flex items-center gap-2.5">
                  <button
                    className={`switch ${u.aiAccessMode === 'shared' ? 'on' : ''}`}
                    onClick={() => handleToggleMemberAi(u)}
                    title="Toggle shared AI key access"
                    aria-label={`Toggle shared AI for ${u.displayName}`}
                  />
                  <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => handleMintRecovery(u.id)}>
                    Recovery
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
