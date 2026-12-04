import { useEffect, useRef, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type {
  AiAccessMode,
  AiProvider,
  Appearance,
  RecallMode,
  ReducedMotion,
  SoundPack,
  ThemeId,
  UserPreferences,
} from '@reverb/shared';
import { apiFetch, exportStackFile, type AdminUserItem, type PasskeyItem, type PublicUser, type StackSummary } from '../lib/api';
import { playClick, playPaperFlip } from '../lib/sound';
import { SheetModal } from '../components/ModalPortal';

interface AiConfigState {
  aiAccessMode: AiAccessMode;
  sharedAllowed: boolean;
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
    /** True when some of this month's cost is an estimate, not a cost the provider reported. */
    estimated: boolean;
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
  const [generatedLink, setGeneratedLink] = useState<{ kind: 'invite' | 'recovery'; url: string } | null>(null);
  const [aiCfg, setAiCfg] = useState<AiConfigState>(() => ({
    aiAccessMode: user.aiAccessMode,
    sharedAllowed: user.aiSharedAllowed,
    serverKeyConfigured: false,
    serverProvider: null,
    serverModel: null,
    byokConfigured: false,
    byokProvider: 'openrouter',
    byokModel: '',
    budgetCents: user.monthlyBudgetCents,
    tokenCap: user.monthlyTokenCap,
    usage: { usedMicroUsd: 0, usedCents: 0, usedTokens: 0, requestCount: 0, estimated: false },
  }));
  const [byokProvider, setByokProvider] = useState<AiProvider>('openrouter');
  const [byokModel, setByokModel] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [srvProvider, setSrvProvider] = useState<AiProvider>('openrouter');
  const [srvModel, setSrvModel] = useState('');
  const [srvKey, setSrvKey] = useState('');

  const [dataStackId, setDataStackId] = useState(stacks[0]?.id ?? '');
  const importInputRef = useRef<HTMLInputElement>(null);

  const [members, setMembers] = useState<AdminUserItem[]>(adminUsers);
  const [editingMember, setEditingMember] = useState<AdminUserItem | null>(null);
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editSharedAi, setEditSharedAi] = useState(false);
  const [editBudget, setEditBudget] = useState('2.00');
  // Token cap in thousands of tokens, for readable numbers.
  const [editTokenCapK, setEditTokenCapK] = useState('250');
  const [confirmDeleteMember, setConfirmDeleteMember] = useState(false);
  const [confirmSignOutOthers, setConfirmSignOutOthers] = useState(false);
  const [memberResetLink, setMemberResetLink] = useState<string | null>(null);
  const [versionInfo, setVersionInfo] = useState<{
    currentVersion: string;
    latestVersion?: string;
    updateAvailable?: boolean;
    releaseUrl?: string;
  }>({ currentVersion: '' });
  const [checkingVersion, setCheckingVersion] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    if (stacks.length === 0) {
      if (dataStackId) setDataStackId('');
      return;
    }
    if (!stacks.some((s) => s.id === dataStackId)) {
      setDataStackId(stacks[0].id);
    }
  }, [dataStackId, stacks]);

  useEffect(() => {
    setMembers(adminUsers);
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
    if (!byokKey.trim()) {
      onToast('Paste an API key first');
      return;
    }
    if (busyAction) return;
    setBusyAction('byok');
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
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveServerKey() {
    if (!srvKey.trim()) {
      onToast('Paste an API key first');
      return;
    }
    if (busyAction) return;
    setBusyAction('serverKey');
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
    } finally {
      setBusyAction(null);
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

  async function handleExport(format: 'json' | 'csv') {
    if (!dataStackId || busyAction) return;
    setBusyAction(`export:${format}`);
    try {
      const outcome = await exportStackFile(dataStackId, format);
      if (outcome !== 'cancelled') playClick(460);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setBusyAction(null);
    }
  }

  function openMemberModal(member: AdminUserItem) {
    playClick(340, 0.02);
    setEditingMember(member);
    setMemberModalOpen(true);
    setEditName(member.displayName);
    setEditSharedAi(member.aiSharedAllowed);
    setEditBudget((member.monthlyBudgetCents / 100).toFixed(2));
    setEditTokenCapK(String(Math.round(member.monthlyTokenCap / 1000)));
    setConfirmDeleteMember(false);
    setMemberResetLink(null);
  }

  async function handleSaveMemberModal(e: React.FormEvent) {
    e.preventDefault();
    if (!editingMember || busyAction) return;
    const target = editingMember;
    const nextName = editName.trim();
    if (!nextName) {
      onToast('Enter a member name');
      return;
    }
    const parsedBudget = Number(editBudget);
    if (!Number.isFinite(parsedBudget) || parsedBudget < 0 || parsedBudget > 1000) {
      onToast('Enter a limit between $0 and $1000');
      return;
    }
    const nextCents = Math.round(parsedBudget * 100);
    const parsedCapK = Number(editTokenCapK);
    if (!Number.isFinite(parsedCapK) || parsedCapK < 0 || parsedCapK > 100_000) {
      onToast('Enter a token cap between 0 and 100000k');
      return;
    }
    const nextTokenCap = Math.round(parsedCapK) * 1000;

    setBusyAction('saveMember');
    try {
      if (nextName !== target.displayName) {
        await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ displayName: nextName }),
        });
      }
      let nextAiMode: AiAccessMode = target.aiAccessMode;
      let nextAllowed = target.aiSharedAllowed;
      if (
        editSharedAi !== target.aiSharedAllowed ||
        nextCents !== target.monthlyBudgetCents ||
        nextTokenCap !== target.monthlyTokenCap
      ) {
        const res = await apiFetch<{ aiAccessMode: AiAccessMode; sharedAllowed: boolean }>(
          `/api/admin/users/${encodeURIComponent(target.id)}/ai`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              sharedAllowed: editSharedAi,
              monthlyBudgetCents: nextCents,
              monthlyTokenCap: nextTokenCap,
            }),
          },
        );
        nextAiMode = res.aiAccessMode;
        nextAllowed = res.sharedAllowed;
      }

      setMembers((prev) =>
        prev.map((m) =>
          m.id === target.id
            ? {
                ...m,
                displayName: nextName,
                aiAccessMode: nextAiMode,
                aiSharedAllowed: nextAllowed,
                monthlyBudgetCents: nextCents,
                monthlyTokenCap: nextTokenCap,
              }
            : m,
        ),
      );
      if (target.id === user.id) {
        setAiCfg((cur) => ({ ...cur, aiAccessMode: nextAiMode, sharedAllowed: nextAllowed, budgetCents: nextCents, tokenCap: nextTokenCap }));
      }
      playClick(500);
      setMemberModalOpen(false);
      onToast('Member updated');
      onRefreshAccount().catch(() => {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update member');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteMember(target: AdminUserItem) {
    if (busyAction) return;
    setBusyAction('deleteMember');
    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      setMembers((prev) => prev.filter((m) => m.id !== target.id));
      setMemberModalOpen(false);
      setConfirmDeleteMember(false);
      playClick(260);
      onToast(`Deleted ${target.displayName}`);
      onRefreshAccount().catch(() => {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete member');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSignOutOthers() {
    setConfirmSignOutOthers(false);
    try {
      const res = await apiFetch<{ signedOut: number }>('/api/auth/sessions/sign-out-others', { method: 'POST' });
      onToast(
        res.signedOut === 0
          ? 'No other devices were signed in'
          : `Signed out on ${res.signedOut} other device${res.signedOut === 1 ? '' : 's'}`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not sign out other devices');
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
    if (busyAction) return;
    setBusyAction('invite');
    try {
      const res = await apiFetch<{ url: string }>('/api/admin/invites', { method: 'POST' });
      setGeneratedLink({ kind: 'invite', url: res.url });
      navigator.clipboard?.writeText(res.url).catch(() => {});
      playClick(480);
      onToast('Invite link copied');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create invite link');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleMintRecovery(userId: string) {
    if (busyAction) return;
    setBusyAction(`recover:${userId}`);
    try {
      const res = await apiFetch<{ url: string }>(`/api/admin/users/${encodeURIComponent(userId)}/recovery`, {
        method: 'POST',
      });
      setMemberResetLink(res.url);
      navigator.clipboard?.writeText(res.url).catch(() => {});
      playClick(480);
      onToast('Reset link copied');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create reset link');
    } finally {
      setBusyAction(null);
    }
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
              className="t-select min-w-[152px]"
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
              className="t-select min-w-[152px]"
              value={preferences.appearance}
              onChange={(e) => onUpdatePreferences({ appearance: e.target.value as Appearance })}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="system">System</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Sound Pack</div>
            <select
              className="t-select min-w-[152px]"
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

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Default Recall Mode</div>
            <select
              className="t-select min-w-[152px]"
              value={preferences.defaultRecall}
              onChange={(e) => onUpdatePreferences({ defaultRecall: e.target.value as RecallMode })}
            >
              <option value="flip">Flip</option>
              <option value="type">Typed</option>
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

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="text-sm font-semibold">Reduced Motion</div>
            <select
              className="t-select min-w-[152px]"
              value={preferences.reducedMotion}
              onChange={(e) => onUpdatePreferences({ reducedMotion: e.target.value as ReducedMotion })}
            >
              <option value="system">System</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </div>
        </div>
      </div>

      {/* Study limits and scheduling */}
      <div>
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Study
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <NumberSetting
            label="New Cards per Day"
            value={preferences.newCardsPerDay}
            min={0}
            max={9999}
            onSave={(v) => onUpdatePreferences({ newCardsPerDay: v })}
          />
          <NumberSetting
            label="Maximum Reviews per Day"
            value={preferences.reviewsPerDay}
            min={0}
            max={9999}
            onSave={(v) => onUpdatePreferences({ reviewsPerDay: v })}
          />
          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Desired Retention</div>
            <select
              className="t-select min-w-[152px]"
              value={String(preferences.desiredRetention)}
              onChange={(e) => onUpdatePreferences({ desiredRetention: Number(e.target.value) })}
            >
              {[...new Set([0.8, 0.85, 0.9, 0.95, preferences.desiredRetention])]
                .sort((a, b) => a - b)
                .map((r) => (
                  <option key={r} value={String(r)}>
                    {Math.round(r * 100)}%{r === 0.9 ? ' (default)' : ''}
                  </option>
                ))}
            </select>
          </div>
          <NumberSetting
            label="Maximum Interval (days)"
            value={preferences.maximumIntervalDays}
            min={1}
            max={36500}
            onSave={(v) => onUpdatePreferences({ maximumIntervalDays: v })}
          />
          <p className="px-4 py-3 text-xs" style={{ color: 'var(--ink-3)' }}>
            Each stack has these daily limits. New cards also count toward the review limit. A new day starts at 4 AM.
          </p>
        </div>
      </div>

      {/* 2. AI */}
      {aiCfg && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            AI
          </div>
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
                className="t-select min-w-[152px]"
                value={aiCfg.aiAccessMode}
                onChange={(e) => handleAiModeChange(e.target.value as AiAccessMode)}
              >
                <option value="off">Disabled</option>
                <option value="shared" disabled={!aiCfg.sharedAllowed && aiCfg.aiAccessMode !== 'shared'}>
                  {aiCfg.sharedAllowed ? 'Server Shared Key' : 'Server Shared Key (not enabled)'}
                </option>
                <option value="byok">My Own Key (BYOK)</option>
              </select>
            </div>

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

            {aiCfg.aiAccessMode !== 'off' && (
              <div className="flex flex-col gap-2 px-4 py-3.5">
                <div className="flex items-baseline justify-between gap-2">
                  <div className="text-sm font-semibold">Monthly Usage</div>
                  <span className="text-xs font-bold tabular-nums" style={{ color: 'var(--ink-2)' }}>
                    ${(aiCfg.usage.usedCents / 100).toFixed(2)}
                    {aiCfg.aiAccessMode === 'shared' && aiCfg.budgetCents > 0
                      ? ` / $${(aiCfg.budgetCents / 100).toFixed(2)}`
                      : ''}
                    {aiCfg.usage.estimated ? ' est.' : ''}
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

      {/* 3. Data */}
      <div>
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Data
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          {stacks.length === 0 ? (
            <div className="px-4 py-4 text-sm" style={{ color: 'var(--ink-2)' }}>
              Create a stack first to import or export cards.
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="text-sm font-semibold">Stack</div>
                <select
                  className="t-select min-w-[152px]"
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
                  <button className="t-btn" onClick={() => importInputRef.current?.click()}>
                    Choose JSON / CSV
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="text-sm font-semibold">Export Cards</div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="t-btn"
                    disabled={busyAction !== null}
                    onClick={() => handleExport('json')}
                  >
                    {busyAction === 'export:json' ? 'Exporting…' : 'JSON'}
                  </button>
                  <button
                    type="button"
                    className="t-btn"
                    disabled={busyAction !== null}
                    onClick={() => handleExport('csv')}
                  >
                    {busyAction === 'export:csv' ? 'Exporting…' : 'CSV'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 4. Account */}
      <div>
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Account
        </div>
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
            <div className="flex items-center gap-2">
              <button className="t-btn" onClick={handleAddDevice}>
                + Add Passkey
              </button>
              <button className="t-btn" onClick={onLogout}>
                Sign Out
              </button>
            </div>
          </div>

          {passkeys.map((pk) => (
            <div
              key={pk.id}
              className="flex items-center justify-between gap-4 px-4 py-3.5 border-b last:border-b-0"
              style={{ borderColor: 'var(--line)' }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <svg
                  className="w-4 h-4 shrink-0"
                  style={{ color: 'var(--ink-3)' }}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="7.5" cy="15.5" r="4.5" />
                  <path d="m21 2-9.6 9.6" />
                  <path d="m15.5 7.5 3 3L22 7l-3-3" />
                </svg>
                <span className="text-sm font-medium truncate">{pk.deviceLabel}</span>
              </div>
              {passkeys.length > 1 && (
                <button className="t-btn" onClick={() => handleDeletePasskey(pk.id)}>
                  Remove
                </button>
              )}
            </div>
          ))}

          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="text-sm font-semibold">Other Devices</span>
            {!confirmSignOutOthers ? (
              <button className="t-btn" onClick={() => setConfirmSignOutOthers(true)}>
                Sign Out Others
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <button className="t-btn" onClick={() => setConfirmSignOutOthers(false)}>
                  Keep
                </button>
                <button className="t-btn primary" onClick={handleSignOutOthers}>
                  Sign Out
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 5. Members (Admin only) */}
      {user.role === 'admin' && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            Members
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
                className="flex items-center justify-between gap-4 px-4 py-3 border-b last:border-b-0"
                style={{ borderColor: 'var(--line)' }}
              >
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="text-sm font-semibold truncate">{m.displayName}</span>
                  <span className="text-xs shrink-0" style={{ color: 'var(--ink-3)' }}>
                    {m.role}
                  </span>
                </div>
                <button
                  type="button"
                  className="index-link"
                  onClick={() => openMemberModal(m)}
                >
                  Edit
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 6. About */}
      {versionInfo && (
        <div>
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            About
          </div>
          <div
            className="rounded-2xl px-4 py-3.5 flex items-center justify-between gap-4 flex-wrap"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div>
              <div className="text-sm font-semibold tabular-nums">
                <a
                  href="https://github.com/aloglu/reverb"
                  target="_blank"
                  rel="noreferrer"
                  className="hover:underline"
                  style={{ color: 'var(--ink)' }}
                >
                  reverb{versionInfo.currentVersion ? ` v${versionInfo.currentVersion}` : ''}
                </a>
              </div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ink-3)' }}>
                by Abdullah Aloğlu
              </div>
              {versionInfo.updateAvailable && versionInfo.latestVersion && (
                <div className="text-xs mt-1">
                  <a
                    href={versionInfo.releaseUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="font-semibold underline"
                    style={{ color: 'var(--accent)' }}
                  >
                    v{versionInfo.latestVersion} available on GitHub →
                  </a>
                </div>
              )}
            </div>
            <button className="t-btn" disabled={checkingVersion} onClick={handleCheckUpdates}>
              {checkingVersion ? 'Checking…' : 'Check for Updates'}
            </button>
          </div>
        </div>
      )}

      {/* Edit Member Modal (slide-up on mobile, centered on desktop) */}
      <SheetModal open={memberModalOpen && !!editingMember} onClose={() => setMemberModalOpen(false)} maxWidthClass="max-w-md">
        {editingMember && (
          <form className="flex flex-col gap-4" onSubmit={handleSaveMemberModal}>
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-base font-bold">Edit Member</div>
              <span className="text-xs font-semibold" style={{ color: 'var(--ink-3)' }}>
                {editingMember.role}
              </span>
            </div>

            {/* Private Stats Summary */}
            <div className="grid grid-cols-2 gap-2.5">
              <div
                className="rounded-xl px-3 py-2.5"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
              >
                <div className="text-[11px] font-semibold" style={{ color: 'var(--ink-3)' }}>
                  Total Cards
                </div>
                <div className="text-base font-bold tabular-nums mt-0.5">
                  {editingMember.cardCount}
                </div>
              </div>
              <div
                className="rounded-xl px-3 py-2.5"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
              >
                <div className="text-[11px] font-semibold" style={{ color: 'var(--ink-3)' }}>
                  Shared AI This Month
                </div>
                <div className="text-base font-bold tabular-nums mt-0.5">
                  ${(editingMember.monthlyUsedCents / 100).toFixed(2)}
                </div>
              </div>
            </div>

            {/* Name */}
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Name
              </label>
              <input
                className="t-input w-full"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                maxLength={60}
                required
              />
            </div>

            {/* Shared AI & Monthly Limit */}
            <div
              className="rounded-xl p-3 flex flex-col gap-3"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-semibold">Shared AI Access</span>
                <button
                  type="button"
                  className={`switch ${editSharedAi ? 'on' : ''}`}
                  onClick={() => {
                    playClick(380);
                    setEditSharedAi((v) => !v);
                  }}
                  aria-label="Toggle Shared AI access"
                />
              </div>
              <div
                className="flex items-center justify-between gap-3 transition-opacity"
                style={{ opacity: editSharedAi ? 1 : 0.45 }}
              >
                <span className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                  Monthly Limit (0 = unlimited)
                </span>
                <label className="flex items-center gap-1 text-xs" style={{ color: 'var(--ink-2)' }}>
                  <span>$</span>
                  <input
                    className="t-input no-spinner w-20 font-semibold tabular-nums text-right"
                    style={{ background: 'var(--surface)', padding: '0 8px' }}
                    type="number"
                    min="0"
                    max="1000"
                    step="0.50"
                    disabled={!editSharedAi}
                    value={editBudget}
                    onChange={(e) => setEditBudget(e.target.value)}
                  />
                  <span style={{ color: 'var(--ink-3)' }}>/mo</span>
                </label>
              </div>
              <div
                className="flex items-center justify-between gap-3 transition-opacity"
                style={{ opacity: editSharedAi ? 1 : 0.45 }}
              >
                <span className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                  Token Cap (0 = unlimited)
                </span>
                <label className="flex items-center gap-1 text-xs" style={{ color: 'var(--ink-2)' }}>
                  <input
                    className="t-input no-spinner w-20 font-semibold tabular-nums text-right"
                    style={{ background: 'var(--surface)', padding: '0 8px' }}
                    type="number"
                    min="0"
                    max="100000"
                    step="50"
                    disabled={!editSharedAi}
                    value={editTokenCapK}
                    onChange={(e) => setEditTokenCapK(e.target.value)}
                  />
                  <span style={{ color: 'var(--ink-3)' }}>k/mo</span>
                </label>
              </div>
              <p className="text-xs" style={{ color: 'var(--ink-3)' }}>
                The token cap counts only estimated spend. OpenRouter reports real cost, so only the $ limit applies to it.
              </p>
            </div>

            {/* Account Actions (other members only) */}
            {editingMember.id !== user.id && (
              <div className="flex flex-col gap-2.5 pt-1 border-t" style={{ borderColor: 'var(--line)' }}>
                <div className="flex items-center justify-between gap-2 pt-2 flex-wrap">
                  <button
                    type="button"
                    className="t-btn"
                    disabled={busyAction !== null}
                    onClick={() => handleMintRecovery(editingMember.id)}
                  >
                    Reset Passkey
                  </button>

                  {!confirmDeleteMember ? (
                    <button
                      type="button"
                      className="t-btn"
                      style={{ color: 'var(--c-again)' }}
                      disabled={busyAction !== null}
                      onClick={() => setConfirmDeleteMember(true)}
                    >
                      Delete Account
                    </button>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        className="t-btn"
                        onClick={() => setConfirmDeleteMember(false)}
                      >
                        Keep
                      </button>
                      <button
                        type="button"
                        className="t-btn primary"
                        disabled={busyAction === 'deleteMember'}
                        style={{
                          background: 'var(--c-again)',
                          '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)',
                        } as React.CSSProperties}
                        onClick={() => handleDeleteMember(editingMember)}
                      >
                        {busyAction === 'deleteMember' ? 'Deleting…' : 'Confirm Delete'}
                      </button>
                    </div>
                  )}
                </div>

                {memberResetLink && (
                  <div className="flex items-center gap-2">
                    <input
                      readOnly
                      className="t-input flex-1 min-w-0 font-mono text-xs"
                      value={memberResetLink}
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label="Passkey reset link"
                    />
                    <button
                      type="button"
                      className="t-btn"
                      onClick={() => {
                        navigator.clipboard?.writeText(memberResetLink).catch(() => {});
                        playClick(460);
                        onToast('Reset link copied');
                      }}
                    >
                      Copy
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="t-btn" onClick={() => setMemberModalOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="t-btn primary" disabled={busyAction === 'saveMember'}>
                {busyAction === 'saveMember' ? 'Saving…' : 'Save'}
              </button>
            </div>
          </form>
        )}
      </SheetModal>
    </section>
  );
}

function NumberSetting({
  label,
  value,
  min,
  max,
  onSave,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  // Save when the field loses focus, so typing "150" does not save 1 and 15 first.
  function commit() {
    const parsed = Math.round(Number(draft));
    if (!Number.isFinite(parsed) || draft.trim() === '') {
      setDraft(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    setDraft(String(clamped));
    if (clamped !== value) onSave(clamped);
  }

  return (
    <label className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
      <span className="text-sm font-semibold">{label}</span>
      <input
        className="t-input no-spinner w-24 font-semibold tabular-nums text-right"
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
    </label>
  );
}
