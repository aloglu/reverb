import { useEffect, useRef, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type { AiAccessMode, AiProvider, Appearance, RecallMode, SoundPack, ThemeId, UserPreferences } from '@reverb/shared';
import { apiFetch, type AdminUserItem, type PasskeyItem, type PublicUser, type StackSummary } from '../lib/api';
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
  stacks: StackSummary[];
  passkeys: PasskeyItem[];
  adminUsers: AdminUserItem[];
  onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
  onStacksChanged: () => Promise<void>;
  onRefreshAccount: () => Promise<void>;
  onOpenHelp: () => void;
  onLogout: () => Promise<void>;
  onToast: (msg: string) => void;
}

type SettingsSection = 'general' | 'ai' | 'data' | 'account' | 'members';

export function SettingsScreen({
  user,
  preferences,
  stacks,
  passkeys,
  adminUsers,
  onUpdatePreferences,
  onStacksChanged,
  onRefreshAccount,
  onOpenHelp,
  onLogout,
  onToast,
}: SettingsScreenProps) {
  const [section, setSection] = useState<SettingsSection>('general');
  const [generatedLink, setGeneratedLink] = useState<{ kind: 'invite' | 'recovery'; url: string } | null>(null);
  const [aiCfg, setAiCfg] = useState<AiConfigState | null>(null);
  const [byokProvider, setByokProvider] = useState<AiProvider>('openrouter');
  const [byokModel, setByokModel] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [srvProvider, setSrvProvider] = useState<AiProvider>('openrouter');
  const [srvModel, setSrvModel] = useState('');
  const [srvKey, setSrvKey] = useState('');

  // Data import/export state
  const [dataStackId, setDataStackId] = useState(stacks[0]?.id ?? '');
  const importInputRef = useRef<HTMLInputElement>(null);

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
    if (!dataStackId && stacks[0]?.id) {
      setDataStackId(stacks[0].id);
    }
  }, [dataStackId, stacks]);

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

  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !dataStackId) return;
    const format = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
    const content = await file.text();
    try {
      const res = await apiFetch<{ imported: number }>(
        `/api/transfer/stacks/${encodeURIComponent(dataStackId)}/import`,
        { method: 'POST', body: JSON.stringify({ format, content }) },
      );
      playClick(520);
      await onStacksChanged();
      onToast(`Imported ${res.imported} card${res.imported === 1 ? '' : 's'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Import failed');
    }
  }

  async function handleToggleMemberAi(target: AdminUserItem) {
    const nextMode: AiAccessMode = target.aiAccessMode === 'shared' ? 'off' : 'shared';
    const prevMode = target.aiAccessMode;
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
      onToast('Enter a limit between $0 and $1000');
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
          ? `Removed monthly limit for ${target.displayName}`
          : `Set $${(nextCents / 100).toFixed(2)}/mo limit for ${target.displayName}`,
      );
      onRefreshAccount().catch(() => {});
    } catch (err) {
      setMembers((prev) => prev.map((m) => (m.id === target.id ? { ...m, monthlyBudgetCents: prevCents } : m)));
      setBudgetDrafts((prev) => ({ ...prev, [target.id]: (prevCents / 100).toFixed(2) }));
      onToast(err instanceof Error ? err.message : 'Could not update limit');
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

  const personalItems: { id: SettingsSection; label: string }[] = [
    { id: 'general', label: 'General' },
    { id: 'ai', label: 'AI' },
    { id: 'data', label: 'Data' },
    { id: 'account', label: 'Account' },
  ];

  const allItems: { id: SettingsSection; label: string }[] = [
    ...personalItems,
    ...(user.role === 'admin' ? [{ id: 'members' as const, label: 'Members' }] : []),
  ];

  function selectSection(next: SettingsSection) {
    if (next === section) return;
    playClick(340, 0.02);
    setSection(next);
  }

  function renderFooterLinks() {
    return (
      <div className="flex flex-col gap-1.5 text-xs" style={{ color: 'var(--ink-3)' }}>
        <div className="flex items-center gap-2 flex-wrap">
          {versionInfo && <span className="tabular-nums font-medium">reverb v{versionInfo.currentVersion}</span>}
          {versionInfo?.updateAvailable && versionInfo.latestVersion && (
            <a
              href={versionInfo.releaseUrl}
              target="_blank"
              rel="noreferrer"
              className="font-semibold underline"
              style={{ color: 'var(--accent)' }}
            >
              v{versionInfo.latestVersion} available →
            </a>
          )}
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="border-0 bg-transparent p-0 text-xs font-medium cursor-pointer hover:underline"
            style={{ color: 'var(--ink-2)' }}
            disabled={checkingVersion}
            onClick={handleCheckUpdates}
          >
            {checkingVersion ? 'Checking…' : 'Check for updates'}
          </button>
          <span>·</span>
          <button
            type="button"
            className="border-0 bg-transparent p-0 text-xs font-medium cursor-pointer hover:underline"
            style={{ color: 'var(--ink-2)' }}
            onClick={onOpenHelp}
          >
            Guide &amp; FAQ
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className="screen-in w-full max-w-[820px] mx-auto px-4 sm:px-9 pt-2 sm:pt-4 pb-12 flex flex-col md:flex-row gap-6 md:gap-8">
      {/* Mobile Horizontal Underline Nav (no second pill rail) */}
      <nav
        className="flex md:hidden items-center gap-5 border-b overflow-x-auto"
        style={{ borderColor: 'var(--line)' }}
        aria-label="Settings sections"
      >
        {allItems.map((item) => {
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => selectSection(item.id)}
              className="pb-2.5 text-sm font-semibold whitespace-nowrap border-0 bg-transparent cursor-pointer transition-colors"
              style={{
                color: active ? 'var(--ink)' : 'var(--ink-3)',
                borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
                marginBottom: -1,
              }}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      {/* Desktop Left Sidebar */}
      <aside className="hidden md:flex flex-col justify-between w-[180px] shrink-0 min-h-[380px]">
        <nav className="flex flex-col gap-1" aria-label="Settings sections">
          {personalItems.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectSection(item.id)}
                className="w-full text-left px-3 py-2 rounded-xl text-sm font-semibold border-0 cursor-pointer transition-colors"
                style={{
                  background: active ? 'var(--surface)' : 'transparent',
                  color: active ? 'var(--ink)' : 'var(--ink-2)',
                  boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                }}
              >
                {item.label}
              </button>
            );
          })}

          {user.role === 'admin' && (
            <>
              <div className="my-2 border-t" style={{ borderColor: 'var(--line)' }} />
              <button
                type="button"
                onClick={() => selectSection('members')}
                className="w-full text-left px-3 py-2 rounded-xl text-sm font-semibold border-0 cursor-pointer transition-colors"
                style={{
                  background: section === 'members' ? 'var(--surface)' : 'transparent',
                  color: section === 'members' ? 'var(--ink)' : 'var(--ink-2)',
                  boxShadow: section === 'members' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                }}
              >
                Members
              </button>
            </>
          )}
        </nav>

        <div className="pt-8 px-3">{renderFooterLinks()}</div>
      </aside>

      {/* Main Settings Content */}
      <div className="flex-1 min-w-0 flex flex-col gap-5">
        {/* GENERAL */}
        {section === 'general' && (
          <div key="general" className="panel-in flex flex-col gap-4">
            <h1 className="text-base font-bold tracking-tight px-1">General</h1>

            <div
              className="rounded-2xl overflow-hidden"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
            >
              <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="text-sm font-semibold">Theme</div>
                <select
                  className="t-select"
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
                  className="t-select"
                  value={preferences.appearance}
                  onChange={(e) => onUpdatePreferences({ appearance: e.target.value as Appearance })}
                >
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                  <option value="system">System</option>
                </select>
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3" style={{ borderColor: 'var(--line)' }}>
                <div className="text-sm font-semibold">Sound Pack</div>
                <select
                  className="t-select"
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
            </div>

            <div
              className="rounded-2xl overflow-hidden"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
            >
              <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="text-sm font-semibold">Default Recall Mode</div>
                <select
                  className="t-select"
                  value={preferences.defaultRecall}
                  onChange={(e) => onUpdatePreferences({ defaultRecall: e.target.value as RecallMode })}
                >
                  <option value="flip">Flip</option>
                  <option value="type">Typed</option>
                </select>
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="text-sm font-semibold">Show Next Interval</div>
                <button
                  className={`switch ${preferences.showIntervals ? 'on' : ''}`}
                  onClick={() => onUpdatePreferences({ showIntervals: !preferences.showIntervals })}
                  aria-label="Toggle next interval labels"
                />
              </div>
            </div>
          </div>
        )}

        {/* AI */}
        {section === 'ai' && aiCfg && (
          <div key="ai" className="panel-in flex flex-col gap-4">
            <h1 className="text-base font-bold tracking-tight px-1">AI</h1>

            <div
              className="rounded-2xl overflow-hidden"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
            >
              <div
                className={`flex items-center justify-between gap-4 px-4 py-3 ${aiCfg.aiAccessMode !== 'off' ? 'border-b' : ''}`}
                style={{ borderColor: 'var(--line)' }}
              >
                <div className="text-sm font-semibold">Key Source</div>
                <select
                  className="t-select"
                  value={aiCfg.aiAccessMode}
                  onChange={(e) => handleAiModeChange(e.target.value as AiAccessMode)}
                >
                  <option value="off">Disabled</option>
                  <option value="shared">Server Shared Key</option>
                  <option value="byok">My Own Key (BYOK)</option>
                </select>
              </div>

              {/* Inline BYOK Configuration */}
              {aiCfg.aiAccessMode === 'byok' && (
                <div className="flex flex-col gap-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      className="t-select"
                      value={byokProvider}
                      onChange={(e) => setByokProvider(e.target.value as AiProvider)}
                    >
                      <option value="openrouter">OpenRouter</option>
                      <option value="anthropic">Anthropic</option>
                      <option value="openai">OpenAI</option>
                      <option value="google">Google Gemini</option>
                    </select>
                    <input
                      className="t-input"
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
                      className="t-input flex-1 key-mask"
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
                      Save
                    </button>
                  </div>
                </div>
              )}

              {/* Inline Server Shared Key Configuration (Admin sees fields directly; member sees status) */}
              {aiCfg.aiAccessMode === 'shared' && (
                <div className="flex flex-col gap-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                      Server Key
                    </div>
                    <span
                      className="text-xs font-semibold"
                      style={{ color: aiCfg.serverKeyConfigured ? 'var(--c-good)' : 'var(--ink-3)' }}
                    >
                      {aiCfg.serverKeyConfigured ? `Configured (${aiCfg.serverProvider})` : 'Not set'}
                    </span>
                  </div>

                  {user.role === 'admin' && (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <select
                          className="t-select"
                          value={srvProvider}
                          onChange={(e) => setSrvProvider(e.target.value as AiProvider)}
                        >
                          <option value="openrouter">OpenRouter</option>
                          <option value="anthropic">Anthropic</option>
                          <option value="openai">OpenAI</option>
                          <option value="google">Google Gemini</option>
                        </select>
                        <input
                          className="t-input"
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
                          className="t-input flex-1 key-mask"
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          data-1p-ignore="true"
                          data-lpignore="true"
                          data-bwignore="true"
                          value={srvKey}
                          onChange={(e) => setSrvKey(e.target.value)}
                          placeholder={aiCfg.serverKeyConfigured ? 'Saved — paste new key to replace' : 'Paste API key'}
                        />
                        <button className="t-btn primary" onClick={handleSaveServerKey}>
                          Save
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Monthly Usage (only when AI is enabled) */}
              {aiCfg.aiAccessMode !== 'off' && (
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
              )}
            </div>
          </div>
        )}

        {/* DATA */}
        {section === 'data' && (
          <div key="data" className="panel-in flex flex-col gap-4">
            <h1 className="text-base font-bold tracking-tight px-1">Data</h1>

            <div
              className="rounded-2xl overflow-hidden"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
            >
              {stacks.length === 0 ? (
                <div className="px-4 py-6 text-sm text-center" style={{ color: 'var(--ink-2)' }}>
                  Create a stack first to import or export cards.
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                    <div className="text-sm font-semibold">Stack</div>
                    <select
                      className="t-select"
                      value={dataStackId}
                      onChange={(e) => setDataStackId(e.target.value)}
                    >
                      {stacks.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                    <div className="text-sm font-semibold">Import Cards</div>
                    <div>
                      <input
                        ref={importInputRef}
                        type="file"
                        accept=".json,.csv,application/json,text/csv"
                        className="hidden"
                        onChange={handleImportFile}
                      />
                      <button className="t-btn primary" onClick={() => importInputRef.current?.click()}>
                        Choose JSON / CSV
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-4 px-4 py-3">
                    <div className="text-sm font-semibold">Export Cards</div>
                    <div className="flex items-center gap-2">
                      <a
                        className="t-btn"
                        style={{ textDecoration: 'none' }}
                        href={`/api/transfer/stacks/${encodeURIComponent(dataStackId)}/export?format=json`}
                      >
                        JSON
                      </a>
                      <a
                        className="t-btn"
                        style={{ textDecoration: 'none' }}
                        href={`/api/transfer/stacks/${encodeURIComponent(dataStackId)}/export?format=csv`}
                      >
                        CSV
                      </a>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* ACCOUNT */}
        {section === 'account' && (
          <div key="account" className="panel-in flex flex-col gap-4">
            <h1 className="text-base font-bold tracking-tight px-1">Account</h1>

            <div
              className="rounded-2xl overflow-hidden"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
            >
              <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="flex items-baseline gap-2">
                  <span className="text-sm font-semibold">{user.displayName}</span>
                  <span className="text-xs" style={{ color: 'var(--ink-3)' }}>
                    {user.role}
                  </span>
                </div>
                <button className="t-btn" onClick={onLogout}>
                  Sign Out
                </button>
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="text-sm font-semibold">Passkeys</div>
                <button className="t-btn" onClick={handleAddDevice}>
                  + Add Device
                </button>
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
        )}

        {/* MEMBERS (ADMIN ONLY) */}
        {section === 'members' && user.role === 'admin' && (
          <div key="members" className="panel-in flex flex-col gap-4">
            <div className="flex items-center justify-between gap-3 px-1">
              <h1 className="text-base font-bold tracking-tight">Members</h1>
              <button className="t-btn primary" onClick={handleMintInvite}>
                + Invite
              </button>
            </div>

            <div
              className="rounded-2xl overflow-hidden"
              style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
            >
              {generatedLink && (
                <div className="flex items-center gap-2 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                  <input
                    readOnly
                    className="t-input flex-1 min-w-0 font-mono text-xs"
                    value={generatedLink.url}
                    onFocus={(e) => e.currentTarget.select()}
                    aria-label={generatedLink.kind === 'invite' ? 'Invite link' : 'Passkey reset link'}
                  />
                  <button
                    type="button"
                    className="t-btn"
                    onClick={() => {
                      navigator.clipboard?.writeText(generatedLink.url).catch(() => {});
                      playClick(460);
                      onToast('Link copied');
                    }}
                  >
                    Copy
                  </button>
                  <button
                    type="button"
                    className="t-btn icon-only"
                    onClick={() => setGeneratedLink(null)}
                    aria-label="Dismiss link"
                    title="Dismiss"
                  >
                    ×
                  </button>
                </div>
              )}

              {members.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-3 px-4 py-3 border-b last:border-b-0 flex-wrap"
                  style={{ borderColor: 'var(--line)' }}
                >
                  <div className="flex items-baseline gap-2">
                    <span className="text-sm font-semibold">{m.displayName}</span>
                    <span className="text-xs" style={{ color: 'var(--ink-3)' }}>
                      {m.role}
                    </span>
                  </div>

                  <div className="flex items-center gap-3 flex-wrap">
                    {m.aiAccessMode === 'shared' && (
                      <label className="flex items-center gap-1 text-xs" style={{ color: 'var(--ink-2)' }}>
                        <span>$</span>
                        <input
                          className="t-input no-spinner w-16 font-semibold tabular-nums text-right"
                          style={{ padding: '0 8px' }}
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
                          title="Monthly shared AI limit in USD (0 = unlimited)"
                        />
                        <span style={{ color: 'var(--ink-3)' }}>/mo</span>
                      </label>
                    )}

                    <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer" style={{ color: 'var(--ink-2)' }}>
                      <span>Shared AI</span>
                      <button
                        type="button"
                        className={`switch ${m.aiAccessMode === 'shared' ? 'on' : ''}`}
                        onClick={() => handleToggleMemberAi(m)}
                        aria-label={`Toggle shared AI for ${m.displayName}`}
                      />
                    </label>

                    {m.id !== user.id && (
                      <button className="t-btn" onClick={() => handleMintRecovery(m.id)}>
                        Reset Passkey
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Mobile Footer */}
        <div className="md:hidden pt-4 px-1">{renderFooterLinks()}</div>
      </div>
    </section>
  );
}
