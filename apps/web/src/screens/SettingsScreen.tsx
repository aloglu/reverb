import { useEffect, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type { AiAccessMode, AiProvider, Appearance, RecallMode, SoundPack, ThemeId, UserPreferences } from '@reverb/shared';
import { apiFetch, type AdminUserItem, type PasskeyItem, type PublicUser } from '../lib/api';
import { playClick, playPaperFlip } from '../lib/sound';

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
  const [generatedLink, setGeneratedLink] = useState<{ kind: 'invite' | 'recovery'; url: string } | null>(null);
  const [aiCfg, setAiCfg] = useState<AiConfigState | null>(null);
  const [byokProvider, setByokProvider] = useState<AiProvider>('openrouter');
  const [byokModel, setByokModel] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [srvProvider, setSrvProvider] = useState<AiProvider>('openrouter');
  const [srvModel, setSrvModel] = useState('');
  const [srvKey, setSrvKey] = useState('');

  // Optimistic local mirror of adminUsers for instant toggles & budget edits
  const [members, setMembers] = useState<AdminUserItem[]>(adminUsers);
  const [budgetDrafts, setBudgetDrafts] = useState<Record<string, string>>({});
  const [versionInfo, setVersionInfo] = useState<{
    currentVersion: string;
    latestVersion?: string;
    updateAvailable?: boolean;
    releaseUrl?: string;
  } | null>(null);
  const [checkingVersion, setCheckingVersion] = useState(false);

  useEffect(() => {
    setMembers(adminUsers);
    const initialDrafts: Record<string, string> = {};
    for (const u of adminUsers) {
      initialDrafts[u.id] = (u.monthlyBudgetCents / 100).toFixed(2);
    }
    setBudgetDrafts(initialDrafts);
  }, [adminUsers]);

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
    apiFetch<{ currentVersion: string }>('/api/version')
      .then((v) => setVersionInfo(v))
      .catch(() => {});
  }, []);

  async function handleCheckUpdates() {
    setCheckingVersion(true);
    playClick(380);
    try {
      const res = await apiFetch<{
        currentVersion: string;
        latestVersion: string;
        updateAvailable: boolean;
        releaseUrl: string;
      }>('/api/version/check');
      setVersionInfo(res);
      onToast(res.updateAvailable ? `Update available: v${res.latestVersion}` : 'You are up to date');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not check for updates');
    } finally {
      setCheckingVersion(false);
    }
  }

  async function handleAiModeChange(mode: AiAccessMode) {
    if (!aiCfg) return;
    const previous = aiCfg.aiAccessMode;
    // Optimistic update (zero dropdown jitter)
    setAiCfg({ ...aiCfg, aiAccessMode: mode });
    playClick(380);
    try {
      await apiFetch('/api/ai/config', { method: 'PUT', body: JSON.stringify({ aiAccessMode: mode }) });
      onRefreshAccount().catch(() => {});
    } catch (err) {
      setAiCfg((cur) => (cur ? { ...cur, aiAccessMode: previous } : cur));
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
      setAiCfg((cur) => (cur ? { ...cur, aiAccessMode: 'byok', byokConfigured: true, byokProvider } : cur));
      onToast('API key encrypted and saved');
      onRefreshAccount().catch(() => {});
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
      setAiCfg((cur) =>
        cur ? { ...cur, serverKeyConfigured: true, serverProvider: srvProvider, serverModel: srvModel || cur.serverModel } : cur,
      );
      onToast('Server AI key encrypted and saved');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save server key');
    }
  }

  async function handleToggleMemberAi(target: AdminUserItem) {
    const nextMode: AiAccessMode = target.aiAccessMode === 'shared' ? 'off' : 'shared';
    const prevMode = target.aiAccessMode;
    // Optimistic update so switch responds immediately
    setMembers((prev) => prev.map((m) => (m.id === target.id ? { ...m, aiAccessMode: nextMode } : m)));
    if (target.id === user.id) {
      setAiCfg((cur) => (cur ? { ...cur, aiAccessMode: nextMode } : cur));
    }
    playClick(380);

    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}/ai`, {
        method: 'PATCH',
        body: JSON.stringify({ aiAccessMode: nextMode }),
      });
      onToast(`Shared AI ${nextMode === 'shared' ? 'enabled' : 'disabled'} for ${target.displayName}`);
      onRefreshAccount().catch(() => {});
    } catch (err) {
      setMembers((prev) => prev.map((m) => (m.id === target.id ? { ...m, aiAccessMode: prevMode } : m)));
      if (target.id === user.id) {
        setAiCfg((cur) => (cur ? { ...cur, aiAccessMode: prevMode } : cur));
      }
      onToast(err instanceof Error ? err.message : 'Could not update shared AI access');
    }
  }

  async function handleSaveMemberBudget(target: AdminUserItem) {
    const raw = Number(budgetDrafts[target.id]);
    if (!Number.isFinite(raw) || raw < 0 || raw > 1000) {
      onToast('Enter a budget between $0 and $1000');
      setBudgetDrafts((prev) => ({ ...prev, [target.id]: (target.monthlyBudgetCents / 100).toFixed(2) }));
      return;
    }
    const nextCents = Math.round(raw * 100);
    if (nextCents === target.monthlyBudgetCents) return;

    const prevCents = target.monthlyBudgetCents;
    setMembers((prev) => prev.map((m) => (m.id === target.id ? { ...m, monthlyBudgetCents: nextCents } : m)));
    if (target.id === user.id) {
      setAiCfg((cur) => (cur ? { ...cur, budgetCents: nextCents } : cur));
    }
    playClick(420);

    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}/ai`, {
        method: 'PATCH',
        body: JSON.stringify({ monthlyBudgetCents: nextCents }),
      });
      onToast(
        nextCents === 0
          ? `Removed monthly cap for ${target.displayName}`
          : `Set $${(nextCents / 100).toFixed(2)}/mo cap for ${target.displayName}`,
      );
      onRefreshAccount().catch(() => {});
    } catch (err) {
      setMembers((prev) => prev.map((m) => (m.id === target.id ? { ...m, monthlyBudgetCents: prevCents } : m)));
      setBudgetDrafts((prev) => ({ ...prev, [target.id]: (prevCents / 100).toFixed(2) }));
      onToast(err instanceof Error ? err.message : 'Could not update budget');
    }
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
    setGeneratedLink({ kind: 'invite', url: res.url });
    navigator.clipboard?.writeText(res.url).catch(() => {});
    playClick(480);
    onToast('Invite link copied');
  }

  async function handleMintRecovery(userId: string) {
    const res = await apiFetch<{ url: string }>(`/api/admin/users/${encodeURIComponent(userId)}/recovery`, {
      method: 'POST',
    });
    setGeneratedLink({ kind: 'recovery', url: res.url });
    navigator.clipboard?.writeText(res.url).catch(() => {});
    playClick(480);
    onToast('Reset link copied');
  }

  return (
    <section className="screen-in w-full max-w-[640px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-5">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-bold tracking-tight">Settings</h1>
        <button className="t-btn" onClick={onOpenHelp}>
          Guide &amp; FAQ
        </button>
      </div>

      {/* 1. Preferences */}
      <div>
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Preferences
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Theme</div>
            <select
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={preferences.theme}
              onChange={(e) => onUpdatePreferences({ theme: e.target.value as ThemeId })}
            >
              <option value="paper">Warm Paper</option>
              <option value="studio">Crisp Studio</option>
              <option value="sage">Sage Desk</option>
              <option value="ocean">Ocean Blue</option>
              <option value="plum">Soft Plum</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Appearance</div>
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

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Show Next Interval</div>
            <button
              className={`switch ${preferences.showIntervals ? 'on' : ''}`}
              onClick={() => onUpdatePreferences({ showIntervals: !preferences.showIntervals })}
              aria-label="Toggle next interval labels"
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Sound Pack</div>
            <select
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold outline-none"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
              value={preferences.soundPack}
              onChange={(e) => {
                const pack = e.target.value as SoundPack;
                if (pack !== 'off') playPaperFlip(pack);
                onUpdatePreferences({ soundPack: pack, sound: pack !== 'off' });
              }}
            >
              <option value="paper">Paper</option>
              <option value="chime">Chime</option>
              <option value="droplet">Droplet</option>
              <option value="mechanical">Mechanical</option>
              <option value="wood">Wood</option>
              <option value="off">Off</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="text-sm font-semibold">Default Recall Mode</div>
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

      {/* 2. AI Generation (Personal) */}
      {aiCfg && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            AI Generation
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
              <div className="text-sm font-semibold">Key Source</div>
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
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-bwignore="true"
                    value={byokModel}
                    onChange={(e) => setByokModel(e.target.value)}
                    placeholder="Model ID (optional)"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <input
                    className="flex-1 rounded-xl px-3 py-1.5 text-xs outline-none key-mask"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-bwignore="true"
                    value={byokKey}
                    onChange={(e) => setByokKey(e.target.value)}
                    placeholder={aiCfg.byokConfigured ? 'Saved — paste new key to replace' : 'Paste API key'}
                  />
                  <button className="t-btn primary" onClick={handleSaveByok}>
                    Save Key
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-2 px-4 py-3.5">
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-sm font-semibold">Monthly Usage</div>
                <span className="text-xs font-bold tabular-nums" style={{ color: 'var(--ink-2)' }}>
                  ${(aiCfg.usage.usedCents / 100).toFixed(2)}
                  {aiCfg.aiAccessMode === 'shared' && aiCfg.budgetCents > 0
                    ? ` / $${(aiCfg.budgetCents / 100).toFixed(2)} est.`
                    : ' est.'}
                </span>
              </div>
              {aiCfg.aiAccessMode === 'shared' && aiCfg.budgetCents > 0 && (
                <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--well)' }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.min(100, Math.round((aiCfg.usage.usedCents / Math.max(1, aiCfg.budgetCents)) * 100))}%`,
                      background: 'var(--accent)',
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 3. Account & Passkeys */}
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
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-3)' }}>
                {user.role}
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

      {/* 4. Admin · Shared AI */}
      {user.role === 'admin' && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            Admin · Shared AI
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex flex-col gap-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-sm font-semibold">Server Key</div>
                <span className="text-xs font-semibold" style={{ color: aiCfg?.serverKeyConfigured ? 'var(--c-good)' : 'var(--ink-3)' }}>
                  {aiCfg?.serverKeyConfigured ? `Configured (${aiCfg.serverProvider})` : 'Not set'}
                </span>
              </div>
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
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  value={srvModel}
                  onChange={(e) => setSrvModel(e.target.value)}
                  placeholder="Model ID (optional)"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  className="flex-1 rounded-xl px-3 py-1.5 text-xs outline-none key-mask"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  value={srvKey}
                  onChange={(e) => setSrvKey(e.target.value)}
                  placeholder={aiCfg?.serverKeyConfigured ? 'Saved — paste new key to replace' : 'Paste API key'}
                />
                <button className="t-btn primary" onClick={handleSaveServerKey}>
                  Save
                </button>
              </div>
            </div>

            {members.length > 0 && (
              <div
                className="flex items-center justify-between gap-3 px-4 py-2 border-b text-[11px] font-bold uppercase tracking-wider"
                style={{ borderColor: 'var(--line)', color: 'var(--ink-3)', background: 'var(--surface-2)' }}
              >
                <span>Member</span>
                <div className="flex items-center gap-5">
                  <span>Monthly Limit</span>
                  <span className="w-[44px] text-center">Access</span>
                </div>
              </div>
            )}

            {members.map((m) => (
              <div
                key={m.id}
                className="flex items-center justify-between gap-3 px-4 py-3 border-b last:border-b-0 flex-wrap"
                style={{ borderColor: 'var(--line)' }}
              >
                <div className="min-w-[110px]">
                  <div className="text-sm font-semibold">{m.displayName}</div>
                  <div className="text-[11px]" style={{ color: 'var(--ink-3)' }}>
                    {m.monthlyBudgetCents === 0 ? 'Unlimited' : `$${(m.monthlyBudgetCents / 100).toFixed(2)} / mo`}
                  </div>
                </div>
                <div className="flex items-center gap-5">
                  <label className="flex items-center gap-1 text-xs" style={{ color: 'var(--ink-2)' }}>
                    <span>$</span>
                    <input
                      className="no-spinner w-16 rounded-lg px-2 py-1 text-xs font-semibold tabular-nums outline-none text-right"
                      style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                      type="number"
                      min="0"
                      max="1000"
                      step="0.50"
                      value={budgetDrafts[m.id] ?? (m.monthlyBudgetCents / 100).toFixed(2)}
                      onChange={(e) => setBudgetDrafts((prev) => ({ ...prev, [m.id]: e.target.value }))}
                      onBlur={() => handleSaveMemberBudget(m)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      }}
                      title="Monthly limit in USD (0 = unlimited)"
                    />
                  </label>
                  <button
                    className={`switch ${m.aiAccessMode === 'shared' ? 'on' : ''}`}
                    onClick={() => handleToggleMemberAi(m)}
                    title="Toggle shared AI access"
                    aria-label={`Toggle shared AI for ${m.displayName}`}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5. Admin · Members */}
      {user.role === 'admin' && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            Admin · Members
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
              <div className="text-sm font-semibold">Invite Member</div>
              <button className="t-btn primary" onClick={handleMintInvite}>
                + Invite
              </button>
            </div>

            {generatedLink && (
              <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <div
                  className="rounded-xl p-2.5 flex flex-col gap-2"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold" style={{ color: 'var(--ink-2)' }}>
                      {generatedLink.kind === 'invite' ? 'Invite link · single use' : 'Passkey reset link · single use'}
                    </span>
                    <button
                      type="button"
                      className="text-xs font-bold border-0 bg-transparent cursor-pointer px-1"
                      style={{ color: 'var(--ink-3)' }}
                      onClick={() => setGeneratedLink(null)}
                      aria-label="Dismiss link"
                    >
                      ×
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      readOnly
                      className="flex-1 min-w-0 rounded-lg px-2.5 py-1.5 text-xs font-mono outline-none"
                      style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                      value={generatedLink.url}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                    <button
                      type="button"
                      className="t-btn"
                      style={{ height: 30, fontSize: 12 }}
                      onClick={() => {
                        navigator.clipboard?.writeText(generatedLink.url).catch(() => {});
                        playClick(460);
                        onToast('Link copied');
                      }}
                    >
                      Copy
                    </button>
                  </div>
                </div>
              </div>
            )}

            {members.map((m) => (
              <div
                key={m.id}
                className="flex items-center justify-between gap-4 px-4 py-3 border-b last:border-b-0"
                style={{ borderColor: 'var(--line)' }}
              >
                <div className="flex items-baseline gap-2">
                  <span className="text-sm font-semibold">{m.displayName}</span>
                  <span className="text-xs" style={{ color: 'var(--ink-3)' }}>
                    {m.role}
                  </span>
                </div>
                {m.id !== user.id && (
                  <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => handleMintRecovery(m.id)}>
                    Reset Passkey
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 6. About / Version */}
      {versionInfo && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            About
          </div>
          <div
            className="rounded-2xl px-4 py-3 flex items-center justify-between gap-4 flex-wrap"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div>
              <div className="text-sm font-semibold tabular-nums">reverb v{versionInfo.currentVersion}</div>
              {versionInfo.latestVersion && (
                <div className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
                  {versionInfo.updateAvailable ? (
                    <a
                      href={versionInfo.releaseUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-semibold underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      v{versionInfo.latestVersion} available on GitHub →
                    </a>
                  ) : (
                    'Up to date'
                  )}
                </div>
              )}
            </div>
            <button className="t-btn" disabled={checkingVersion} onClick={handleCheckUpdates}>
              {checkingVersion ? 'Checking…' : 'Check for Updates'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
