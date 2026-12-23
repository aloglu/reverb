import { useEffect, useRef, useState } from 'react';
import { useScreenReady } from '../components/ScreenStage';
import { NumberSetting, StudyPresetsSection } from '../components/StudyPresetsSection';
import { formatGrouped, NumberField, parseGrouped, Reveal, UsageMeter } from '../components/Field';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import {
  AI_MAX_DRAFT_CARDS_CHOICES,
  DEFAULT_MAX_DRAFT_CARDS,
  type AiAccessMode,
  type AiMaxDraftCards,
  type AiProvider,
  type Appearance,
  type RecallMode,
  type ReducedMotion,
  type SoundPack,
  type UserPreferences,
} from '@reverb/shared';
import { thisDevice } from '../lib/thisDevice';
import { apiFetch, type AdminUserItem, type PasskeyItem, type PublicUser, type StackSummary } from '../lib/api';
import { playClick, playPaperFlip } from '../lib/sound';
import { SheetModal } from '../components/ModalPortal';
import { ThemePicker } from '../components/ThemePicker';
import { SettingsNav } from '../components/SettingsNav';
import { LABEL, Swap } from '../components/Swap';
import { Select, type SelectOption } from '../components/Select';
import { BackupsSection } from '../components/BackupsSection';
import { ClearHistoryRow } from '../components/ClearHistoryRow';
import { ItemLines, ItemList, ListIcons, ListItem } from '../components/ItemList';
import { prefetchSettings, rememberAi, settingsData, settingsReady } from '../lib/settingsData';
import type { ShowToast } from '../lib/toast';
import { canAutoFocus } from '../lib/presence';

/** "Added Nov 2 · Used today": when a passkey was added, and when it last signed in. */
function passkeyDates(pk: PasskeyItem, now = new Date()): string {
  const day = (ms: number) => new Date(new Date(ms).getFullYear(), new Date(ms).getMonth(), new Date(ms).getDate()).getTime();
  const date = (ms: number) =>
    new Date(ms).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(new Date(ms).getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
    });
  const added = `Added ${date(pk.createdAt)}`;
  if (!pk.lastUsedAt) return added;
  const days = Math.round((day(now.getTime()) - day(pk.lastUsedAt)) / 86_400_000);
  const used = days <= 0 ? 'Used today' : days === 1 ? 'Used yesterday' : days < 7 ? `Used ${days} days ago` : `Used ${date(pk.lastUsedAt)}`;
  return `${added} · ${used}`;
}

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
  onRefreshAccount: () => Promise<void>;
  /** Opens Help; with a topic, at that entry. */
  onOpenHelp: (topic?: string) => void;
  /** 0: signed out. More than 0: unsent answers, not signed out. -1: no connection. */
  onLogout: (force?: boolean) => Promise<number>;
  onToast: ShowToast;
}

/** "Today", "Yesterday", "3 days ago", or a date; "Never" before the first review. */
function lastReviewText(at: number | null): string {
  if (at == null) return 'Never';
  const day = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((day(Date.now()) - day(at)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** Settings shows once its data is ready, complete, so no section appears late. */

const AI_PROVIDER_OPTIONS: SelectOption[] = [
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'google', label: 'Google Gemini' },
];

/** Save for an AI key. The provider is asked first, so it can take a few seconds. */
function SaveKey({ testing, onClick }: { testing: boolean; onClick: () => void }) {
  return (
    <button type="button" className="t-btn primary" disabled={testing} onClick={onClick}>
      <Swap as="span" id={testing ? 'testing' : 'save'} motion={() => LABEL} size="width">
        {testing ? 'Testing…' : 'Save'}
      </Swap>
    </button>
  );
}

export function SettingsScreen(props: SettingsScreenProps) {
  const admin = props.user.role === 'admin';
  const [ready, setReady] = useState(() => settingsReady(admin));
  useEffect(() => {
    if (ready) return;
    let live = true;
    prefetchSettings(admin).then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, [ready, admin]);
  useScreenReady(ready);
  if (!ready) return <div className="flex-1" />;
  return <SettingsContent {...props} />;
}

function SettingsContent({
  user,
  preferences,
  stacks,
  passkeys,
  adminUsers,
  onUpdatePreferences,
  onRefreshAccount,
  onOpenHelp,
  onLogout,
  onToast,
}: SettingsScreenProps) {
  const [generatedLink, setGeneratedLink] = useState<{ kind: 'invite' | 'recovery'; url: string } | null>(null);
  const [aiCfg, setAiCfg] = useState<AiConfigState>(() => (settingsData().ai as AiConfigState | null) ?? ({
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
  } as AiConfigState));
  const cachedAi = settingsData().ai as AiConfigState | null;
  const [byokProvider, setByokProvider] = useState<AiProvider>(cachedAi?.byokProvider ?? 'openrouter');
  const [byokModel, setByokModel] = useState(cachedAi?.byokModel ?? '');
  const [byokKey, setByokKey] = useState('');
  const [srvProvider, setSrvProvider] = useState<AiProvider>(cachedAi?.serverProvider ?? 'openrouter');
  const [srvModel, setSrvModel] = useState(cachedAi?.serverModel ?? '');
  const [srvKey, setSrvKey] = useState('');


  const [members, setMembers] = useState<AdminUserItem[]>(adminUsers);
  const [editingMember, setEditingMember] = useState<AdminUserItem | null>(null);
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [draftCapModalOpen, setDraftCapModalOpen] = useState(false);
  const [pendingDraftCap, setPendingDraftCap] = useState<AiMaxDraftCards | null>(null);
  const [editName, setEditName] = useState('');
  const [editSharedAi, setEditSharedAi] = useState(false);
  const [editBudget, setEditBudget] = useState('2.00');
  // Token cap in thousands of tokens, for readable numbers.
  const [editTokenCap, setEditTokenCap] = useState('250,000');
  const [confirmDeleteMember, setConfirmDeleteMember] = useState(false);
  const [confirmSignOutOthers, setConfirmSignOutOthers] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [unsentOnLogout, setUnsentOnLogout] = useState(0);
  const [memberResetLink, setMemberResetLink] = useState<{ url: string; expiresAt: number } | null>(null);
  const [resetCopied, setResetCopied] = useState(false);
  const [versionInfo, setVersionInfo] = useState<{
    currentVersion: string;
    latestVersion?: string | null;
    updateAvailable?: boolean;
    releaseUrl?: string;
  }>(() => settingsData().version ?? { currentVersion: '' });
  const [checkingVersion, setCheckingVersion] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    setMembers(adminUsers);
  }, [adminUsers]);

  async function loadAiConfig() {
    const data = await apiFetch<AiConfigState>('/api/ai/config');
    rememberAi(data);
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
        /** Null when the project has no release yet. */
        latestVersion: string | null;
        updateAvailable: boolean;
        releaseUrl: string;
      }>('/api/version/check');
      setVersionInfo(res);
      if (res.latestVersion === null) onToast('reverb has no numbered release yet, so there is nothing to compare with', 'info');
      else onToast(res.updateAvailable ? `Update available: v${res.latestVersion}` : 'You are up to date');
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

  // A saved key stays when only the model changes. A key for one provider is of no use to another.
  const byokKeyKept = Boolean(aiCfg?.byokConfigured && aiCfg.byokProvider === byokProvider);
  const srvKeyKept = Boolean(aiCfg?.serverKeyConfigured && aiCfg.serverProvider === srvProvider);

  async function handleSaveByok() {
    if (!byokKey.trim() && !byokKeyKept) {
      onToast('Paste an API key first');
      return;
    }
    if (busyAction) return;
    setBusyAction('byok');
    try {
      const { warning } = await apiFetch<{ warning?: string }>('/api/ai/config', {
        method: 'PUT',
        body: JSON.stringify({
          aiAccessMode: 'byok',
          provider: byokProvider,
          model: byokModel.trim() || undefined,
          apiKey: byokKey.trim() || undefined,
        }),
      });
      setByokKey('');
      playClick(500);
      setAiCfg((cur) => (cur ? { ...cur, aiAccessMode: 'byok', byokConfigured: true, byokProvider } : cur));
      if (warning) onToast(warning, 'error');
      else onToast(byokKey.trim() ? 'API key works and is saved' : 'Model works and is saved', 'success');
      onRefreshAccount().catch(() => {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save key', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveServerKey() {
    if (!srvKey.trim() && !srvKeyKept) {
      onToast('Paste an API key first');
      return;
    }
    if (busyAction) return;
    setBusyAction('serverKey');
    try {
      const { warning } = await apiFetch<{ warning?: string }>('/api/admin/ai-key', {
        method: 'PUT',
        body: JSON.stringify({
          provider: srvProvider,
          model: srvModel.trim() || undefined,
          apiKey: srvKey.trim() || undefined,
        }),
      });
      setSrvKey('');
      playClick(500);
      setAiCfg((cur) =>
        cur ? { ...cur, serverKeyConfigured: true, serverProvider: srvProvider, serverModel: srvModel || cur.serverModel } : cur,
      );
      if (warning) onToast(warning, 'error');
      else onToast(srvKey.trim() ? 'API key works and is saved' : 'Model works and is saved', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save server key', 'error');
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
    // A limit of 0 shows as an empty field with "No limit" in it.
    setEditBudget(member.monthlyBudgetCents > 0 ? (member.monthlyBudgetCents / 100).toFixed(2) : '');
    setEditTokenCap(member.monthlyTokenCap > 0 ? formatGrouped(member.monthlyTokenCap) : '');
    setConfirmDeleteMember(false);
    setMemberResetLink(null);
    setResetCopied(false);
  }

  // The meter follows the limit in the field, before Save.
  const editBudgetCents = Number.isFinite(Number(editBudget)) ? Math.max(0, Math.round(Number(editBudget) * 100)) : 0;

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
    const nextTokenCap = editTokenCap.trim() === '' ? 0 : parseGrouped(editTokenCap);
    if (!Number.isFinite(nextTokenCap) || nextTokenCap > 100_000_000) {
      onToast('Enter a token limit from 0 to 100,000,000');
      return;
    }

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
        body: JSON.stringify({ response, deviceLabel: thisDevice() }),
      });
      playClick(500);
      onToast('Passkey added');
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add passkey');
    }
  }

  async function handleRenamePasskey() {
    if (!renaming || !renaming.value.trim()) return;
    try {
      await apiFetch(`/api/auth/passkeys/${encodeURIComponent(renaming.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ deviceLabel: renaming.value.trim() }),
      });
      setRenaming(null);
      onToast('Passkey renamed');
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not rename the passkey');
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

  async function copyResetLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setResetCopied(true);
      window.setTimeout(() => setResetCopied(false), 2000);
    } catch {
      // No clipboard (for example, an http address): the link stays on screen to copy by hand.
      setResetCopied(false);
    }
  }

  async function handleMintRecovery(userId: string) {
    if (busyAction) return;
    setBusyAction(`recover:${userId}`);
    try {
      const res = await apiFetch<{ url: string; expiresAt: number }>(`/api/admin/users/${encodeURIComponent(userId)}/recovery`, {
        method: 'POST',
      });
      setMemberResetLink({ url: res.url, expiresAt: res.expiresAt });
      playClick(480);
      await copyResetLink(res.url);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create reset link');
    } finally {
      setBusyAction(null);
    }
  }

  // The link row keeps its last link while it closes.
  const lastLink = useRef(generatedLink);
  if (generatedLink) lastLink.current = generatedLink;
  const shownLink = generatedLink ?? lastLink.current ?? { kind: 'invite' as const, url: '' };

  const navSections = [
    { id: 'settings-preferences', label: 'Preferences' },
    { id: 'settings-study', label: 'Study' },
    ...(aiCfg ? [{ id: 'settings-ai', label: 'AI' }] : []),
    ...(user.role === 'admin' ? [{ id: 'settings-data', label: 'Data' }] : []),
    { id: 'settings-account', label: 'Account' },
    ...(user.role === 'admin' ? [{ id: 'settings-members', label: 'Members' }] : []),
    { id: 'settings-about', label: 'About' },
  ];

  return (
    <section className="w-full max-w-[680px] lg:max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-5">
      <h1 className="page-title">Settings</h1>

      <div className="settings-layout">
      <SettingsNav sections={navSections} />
      <div className="settings-body">
      {/* 1. Preferences */}
      <div id="settings-preferences" className="settings-section">
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Preferences
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex flex-col gap-3 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div id="theme-picker-label" className="text-sm font-semibold">
              Theme
            </div>
            <ThemePicker
              value={preferences.theme}
              appearance={preferences.appearance}
              onChange={(theme) => {
                if (theme !== preferences.theme) playClick(420);
                onUpdatePreferences({ theme });
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Appearance</div>
            <Select
              ariaLabel="Appearance"
              value={preferences.appearance}
              onChange={(v) => onUpdatePreferences({ appearance: v as Appearance })}
              options={[
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
                { value: 'system', label: 'System' },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Sound Pack</div>
            <Select
              ariaLabel="Sound Pack"
              value={preferences.soundPack}
              onChange={(v) => {
                const pack = v as SoundPack;
                if (pack !== 'off') playPaperFlip(pack);
                onUpdatePreferences({ soundPack: pack, sound: pack !== 'off' });
              }}
              options={[
                { value: 'paper', label: 'Paper' },
                { value: 'chime', label: 'Chime' },
                { value: 'droplet', label: 'Droplet' },
                { value: 'mechanical', label: 'Mechanical' },
                { value: 'wood', label: 'Wood' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Recall Mode</div>
            <Select
              ariaLabel="Recall Mode"
              value={preferences.defaultRecall}
              onChange={(v) => onUpdatePreferences({ defaultRecall: v as RecallMode })}
              options={[
                { value: 'flip', label: 'Flip' },
                { value: 'type', label: 'Typed' },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">Show Next Interval</div>
            <button
              className={`switch ${preferences.showIntervals ? 'on' : ''}`}
              onClick={() => onUpdatePreferences({ showIntervals: !preferences.showIntervals })}
              aria-label="Toggle next interval labels"
            />
          </div>

          {/* Learn ahead limit: when nothing else is left, learning cards due this soon are shown early. */}
          <NumberSetting
            label="Learn Ahead"
            suffix="min"
            value={preferences.learnAheadMinutes}
            min={0}
            max={1440}
            onSave={(learnAheadMinutes) => onUpdatePreferences({ learnAheadMinutes })}
          />

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="text-sm font-semibold">Reduce Motion</div>
            <Select
              ariaLabel="Reduce Motion"
              value={preferences.reducedMotion}
              onChange={(v) => onUpdatePreferences({ reducedMotion: v as ReducedMotion })}
              options={[
                { value: 'system', label: 'System' },
                { value: 'on', label: 'On' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </div>
        </div>
      </div>

      {/* Study options presets */}
      {/* Load the presets again when stacks change: their stack counts change. */}
      <StudyPresetsSection onToast={onToast} stacksVersion={stacks} onOpenHelp={() => onOpenHelp('presets')} />

      {/* 2. AI */}
      {aiCfg && (
        <div id="settings-ai" className="settings-section">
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
              <Select
                ariaLabel="Key Source"
                value={aiCfg.aiAccessMode}
                onChange={(v) => handleAiModeChange(v as AiAccessMode)}
                options={[
                  { value: 'off', label: 'Disabled' },
                  {
                    value: 'shared',
                    label: aiCfg.sharedAllowed ? 'Server Shared Key' : 'Server Shared Key (not enabled)',
                    disabled: !aiCfg.sharedAllowed && aiCfg.aiAccessMode !== 'shared',
                  },
                  { value: 'byok', label: 'My Own Key (BYOK)' },
                ]}
              />
            </div>

            <Reveal open={aiCfg.aiAccessMode === 'byok'}>
              <div className="flex flex-col gap-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Select
                    kind="field"
                    ariaLabel="Provider"
                    value={byokProvider}
                    onChange={(v) => setByokProvider(v as AiProvider)}
                    options={AI_PROVIDER_OPTIONS}
                  />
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
                    placeholder={byokKeyKept ? 'Saved — paste new key to replace' : 'Paste API key'}
                  />
                  <SaveKey testing={busyAction === 'byok'} onClick={handleSaveByok} />
                </div>
              </div>
            </Reveal>

            <Reveal open={aiCfg.aiAccessMode === 'shared'}>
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
                      <Select
                        kind="field"
                        ariaLabel="Server Provider"
                        value={srvProvider}
                        onChange={(v) => setSrvProvider(v as AiProvider)}
                        options={AI_PROVIDER_OPTIONS}
                      />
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
                        placeholder={srvKeyKept ? 'Saved — paste new key to replace' : 'Paste API key'}
                      />
                      <SaveKey testing={busyAction === 'serverKey'} onClick={handleSaveServerKey} />
                    </div>
                  </>
                )}
              </div>
            </Reveal>

            <Reveal open={aiCfg.aiAccessMode !== 'off'}>
              <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <div className="text-sm font-semibold">Cards per Draft</div>
                <Select
                  ariaLabel="Cards per Draft"
                  value={String(preferences.aiMaxDraftCards)}
                  onChange={(v) => {
                    const next = Number(v) as AiMaxDraftCards;
                    if (next === preferences.aiMaxDraftCards) return;
                    if (next > DEFAULT_MAX_DRAFT_CARDS) {
                      setPendingDraftCap(next);
                      setDraftCapModalOpen(true);
                      return;
                    }
                    onUpdatePreferences({ aiMaxDraftCards: next });
                  }}
                  options={AI_MAX_DRAFT_CARDS_CHOICES.map((n) => ({ value: String(n), label: `Up to ${n}` }))}
                />
              </div>
              <div className="px-4 py-3.5">
                <UsageMeter
                  usedCents={aiCfg.usage.usedCents}
                  budgetCents={aiCfg.aiAccessMode === 'shared' ? aiCfg.budgetCents : 0}
                  estimated={aiCfg.usage.estimated}
                />
              </div>
            </Reveal>
          </div>
        </div>
      )}

      {/* 3. Data: backups, admin only. Stack files are explained in Help. */}
      {user.role === 'admin' && (
        <div id="settings-data" className="settings-section">
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            Data
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <BackupsSection onToast={onToast} />
          </div>
        </div>
      )}

      {/* 4. Account */}
      <div id="settings-account" className="settings-section">
        <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
          Account
        </div>
        <div
          className="rounded-2xl overflow-hidden"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="text-sm font-semibold truncate">{user.displayName}</span>
              <span className="text-xs" style={{ color: 'var(--ink-3)' }}>
                {user.role}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                className="t-btn"
                onClick={async () => {
                  const unsent = await onLogout();
                  if (unsent > 0) setUnsentOnLogout(unsent);
                }}
              >
                Sign Out
              </button>
            </div>
          </div>

          {unsentOnLogout > 0 && (
            <div className="flex items-center justify-between gap-3 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
              <span className="text-sm min-w-0">
                {unsentOnLogout === 1 ? '1 answer is' : `${unsentOnLogout} answers are`} not saved yet.
                <span style={{ color: 'var(--ink-2)' }}>
                  {' '}
                  If you sign out now, {unsentOnLogout === 1 ? 'it is' : 'they are'} lost.
                </span>
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button className="t-btn" onClick={() => setUnsentOnLogout(0)}>
                  Keep
                </button>
                <button
                  className="t-btn primary"
                  style={
                    {
                      background: 'var(--c-again)',
                      '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)',
                    } as React.CSSProperties
                  }
                  onClick={() => onLogout(true)}
                >
                  Sign Out
                </button>
              </div>
            </div>
          )}

          <div className="border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <span className="text-sm font-semibold">Passkeys</span>
              <button className="t-btn" onClick={handleAddDevice}>
                + Add Passkey
              </button>
            </div>
            <ItemList label="Your passkeys">
              {passkeys.map((pk) => {
                const editing = renaming?.id === pk.id;
                return (
                  <ListItem
                    key={pk.id}
                    accent
                    icon={ListIcons.key}
                    main={
                      <Swap id={editing ? 'edit' : 'view'}>
                        {editing ? (
                          <label className="item-field-hit">
                          <input
                            className="t-input item-field w-full"
                            aria-label="Passkey name"
                            maxLength={60}
                            autoFocus={canAutoFocus()}
                            value={renaming.value}
                            onChange={(e) => setRenaming({ id: pk.id, value: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void handleRenamePasskey();
                              if (e.key === 'Escape') setRenaming(null);
                            }}
                          />
                          </label>
                        ) : (
                          <ItemLines title={pk.deviceLabel} detail={passkeyDates(pk)} />
                        )}
                      </Swap>
                    }
                    actions={
                      <Swap id={editing ? 'edit' : 'view'}>
                        {editing ? (
                          <div className="flex items-center gap-1.5">
                            <button className="t-btn small-key" onClick={() => setRenaming(null)}>
                              Cancel
                            </button>
                            <button className="t-btn small-key primary" onClick={() => void handleRenamePasskey()} disabled={!renaming.value.trim()}>
                              Save
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              className="t-btn icon-only small-key"
                              aria-label={`Rename ${pk.deviceLabel}`}
                              title="Rename"
                              onClick={() => setRenaming({ id: pk.id, value: pk.deviceLabel })}
                            >
                              {ListIcons.pencil}
                            </button>
                            {passkeys.length > 1 && (
                              <button className="t-btn small-key" onClick={() => handleDeletePasskey(pk.id)}>
                                Remove
                              </button>
                            )}
                          </div>
                        )}
                      </Swap>
                    }
                  />
                );
              })}
            </ItemList>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3.5 border-b" style={{ borderColor: 'var(--line)' }}>
            <span className="text-sm font-semibold">Other Devices</span>
            <Swap id={confirmSignOutOthers ? 'confirm' : 'idle'}>
            {!confirmSignOutOthers ? (
              <div>
                <button className="t-btn" onClick={() => setConfirmSignOutOthers(true)}>
                  Sign Out Others
                </button>
              </div>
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
            </Swap>
          </div>

          <ClearHistoryRow onCleared={() => void onRefreshAccount().catch(() => {})} onToast={onToast} />
        </div>
      </div>

      {/* 5. Members (Admin only) */}
      {user.role === 'admin' && (
        <div id="settings-members" className="settings-section">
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

            <Reveal open={!!generatedLink}>
              <div className="flex items-center gap-2 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
                <input
                  readOnly
                  className="t-input flex-1 min-w-0 font-mono text-xs"
                  value={shownLink.url}
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label={shownLink.kind === 'invite' ? 'Invite link' : 'Passkey reset link'}
                />
                <button
                  type="button"
                  className="t-btn"
                  onClick={() => {
                    navigator.clipboard?.writeText(shownLink.url).catch(() => {});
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
            </Reveal>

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

      {/* 6. About: the version, Check for Updates and Help. */}
        <div id="settings-about" className="settings-section">
          <div className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
            About
          </div>
          <div
            className="rounded-2xl overflow-hidden"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
          <div className="px-4 py-3.5 flex items-center justify-between gap-4 flex-wrap">
            {versionInfo ? (
            <div>
              <div className="text-sm font-semibold tabular-nums">
                <a
                  href="https://github.com/aloglu/reverb"
                  target="_blank"
                  rel="noreferrer"
                  className="tap-44 inline-block hover:underline"
                  style={{ color: 'var(--ink)' }}
                >
                  reverb{versionInfo.currentVersion ? ` v${versionInfo.currentVersion}` : ''}
                </a>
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
            ) : (
              <div />
            )}
            <div className="flex items-center gap-2">
              {versionInfo && (
                <button className="t-btn" disabled={checkingVersion} onClick={handleCheckUpdates}>
                  {checkingVersion ? 'Checking…' : 'Check for Updates'}
                </button>
              )}
              <button className="t-btn" onClick={() => onOpenHelp()}>
                Help
              </button>
            </div>
          </div>
          </div>
        </div>

      </div>
      </div>

      {/* Edit Member Modal (slide-up on mobile, centered on desktop) */}
      <SheetModal open={memberModalOpen && !!editingMember} ariaLabel={confirmDeleteMember ? 'Delete Member' : 'Edit Member'} onClose={() => setMemberModalOpen(false)} maxWidthClass="max-w-md">
        {editingMember && (
          <Swap id={confirmDeleteMember ? 'delete' : 'edit'}>
          {confirmDeleteMember ? (
          // The same question as for a stack. Cancel goes back to the form, with its changes.
          <div className="flex flex-col gap-4">
            <div className="text-base font-bold">Delete “{editingMember.displayName}”?</div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
              This permanently removes the member
              {editingMember.stackCount > 0 &&
                `, with ${editingMember.stackCount.toLocaleString()} ${editingMember.stackCount === 1 ? 'stack' : 'stacks'}, ${editingMember.cardCount.toLocaleString()} ${editingMember.cardCount === 1 ? 'card' : 'cards'} and the study history`}
              . <b style={{ color: 'var(--ink)' }}>You cannot undo this.</b>
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="t-btn" onClick={() => setConfirmDeleteMember(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="t-btn primary danger-fill"
                disabled={busyAction === 'deleteMember'}
                onClick={() => handleDeleteMember(editingMember)}
              >
                {busyAction === 'deleteMember' ? 'Deleting…' : 'Delete Member'}
              </button>
            </div>
          </div>
          ) : (
          <form className="flex flex-col" onSubmit={handleSaveMemberModal}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-base font-bold">Edit Member</div>
                <div className="text-xs mt-0.5" style={{ color: 'var(--ink-3)' }}>
                  {editingMember.role === 'admin' ? 'Admin' : 'Member'} since{' '}
                  {new Date(editingMember.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}
                </div>
              </div>
              <button
                type="button"
                className="t-btn icon-only"
                style={{ height: 30, width: 30, minWidth: 30 }}
                onClick={() => setMemberModalOpen(false)}
                title="Close"
                aria-label="Close"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {/* What this member has: the numbers lead, the words follow. */}
            <dl className="member-stats">
              <div>
                <dt>Cards</dt>
                <dd>{editingMember.cardCount.toLocaleString()}</dd>
              </div>
              <div>
                <dt>Stacks</dt>
                <dd>{editingMember.stackCount.toLocaleString()}</dd>
              </div>
              <div>
                <dt>Last Review</dt>
                <dd>{lastReviewText(editingMember.lastReviewAt)}</dd>
              </div>
            </dl>

            <div className="flex flex-col gap-1.5 pb-4">
              <label htmlFor="member-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Name
              </label>
              <input
                id="member-name"
                className="t-input w-full"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                maxLength={60}
                required
              />
            </div>

            <div className="member-row">
              <span className="text-sm font-semibold">Server Shared Key</span>
              <button
                type="button"
                role="switch"
                aria-checked={editSharedAi}
                className={`switch ${editSharedAi ? 'on' : ''}`}
                onClick={() => {
                  playClick(380);
                  setEditSharedAi((v) => !v);
                }}
                aria-label="Server Shared Key"
              />
            </div>
            <Reveal open={editSharedAi}>
              <div className="member-sub">
                <UsageMeter usedCents={editingMember.monthlyUsedCents} budgetCents={editBudgetCents} />
                <div className="grid grid-cols-1 min-[360px]:grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="member-budget" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                      Monthly Spend Limit
                    </label>
                    <NumberField
                      id="member-budget"
                      className="w-full"
                      prefix={editBudget.trim() === '' ? undefined : '$'}
                      placeholder="No limit"
                      decimal
                      min={0}
                      max={1000}
                      step="0.50"
                      value={editBudget}
                      onChange={setEditBudget}
                      onBlur={() => {
                        const n = Number(editBudget);
                        if (editBudget.trim() === '' || !Number.isFinite(n) || n < 0) return;
                        setEditBudget(n === 0 ? '' : n.toFixed(2));
                      }}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="member-tokens" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                      Monthly Token Limit
                    </label>
                    <NumberField
                      id="member-tokens"
                      className="w-full"
                      suffix={editTokenCap.trim() === '' ? undefined : 'tokens'}
                      placeholder="No limit"
                      grouped
                      value={editTokenCap}
                      onChange={(v) => setEditTokenCap(parseGrouped(v) === 0 ? '' : v)}
                    />
                  </div>
                </div>
              </div>
            </Reveal>

            {editingMember.id !== user.id && (
              <>
                <div className="member-row">
                  <span className="text-sm font-semibold">Passkey</span>
                  <button
                    type="button"
                    className="t-btn"
                    disabled={busyAction !== null}
                    onClick={() => handleMintRecovery(editingMember.id)}
                  >
                    {memberResetLink ? 'Make New Link' : 'Make Reset Link'}
                  </button>
                </div>
                <Reveal open={!!memberResetLink}>
                  <div className="member-link">
                    <div className="flex items-center gap-2">
                      <span className="member-link-url" aria-label="Passkey reset link">
                        {memberResetLink?.url ?? ''}
                      </span>
                      <button
                        type="button"
                        className="t-btn member-copy"
                        onClick={() => memberResetLink && copyResetLink(memberResetLink.url).then(() => playClick(460))}
                      >
                        {resetCopied ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="text-xs" style={{ color: 'var(--ink-3)' }}>
                      Send it to {editingMember.displayName}. It works once, until{' '}
                      {memberResetLink
                        ? new Date(memberResetLink.expiresAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
                        : ''}
                      , and signs them out on all devices.
                    </p>
                  </div>
                </Reveal>
              </>
            )}

            <div
              className="flex items-center justify-between gap-2 pt-4 border-t"
              style={{ borderColor: 'var(--line)' }}
            >
              {editingMember.id !== user.id ? (
                <button
                  type="button"
                  className="t-btn"
                  style={{ color: 'var(--c-again)' }}
                  disabled={busyAction !== null}
                  onClick={() => setConfirmDeleteMember(true)}
                >
                  Delete Member…
                </button>
              ) : (
                <span />
              )}
              <button type="submit" className="t-btn primary" disabled={busyAction === 'saveMember'}>
                {busyAction === 'saveMember' ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </form>
          )}
          </Swap>
        )}
      </SheetModal>
      <SheetModal
        open={draftCapModalOpen && pendingDraftCap !== null}
        variant="dialog"
        ariaLabel="Raise Cards per Draft"
        onClose={() => setDraftCapModalOpen(false)}
        maxWidthClass="max-w-sm"
      >
        {pendingDraftCap !== null && (
          <div className="flex flex-col gap-3">
            <div className="text-base font-bold">Allow up to {pendingDraftCap} cards per draft?</div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
              Larger batches use more AI tokens and cost more. They also take longer to finish, and very large batches
              may time out or drop in quality.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2 border-t" style={{ borderColor: 'var(--line)' }}>
              <button type="button" className="t-btn" onClick={() => setDraftCapModalOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="t-btn primary"
                onClick={() => {
                  const chosen = pendingDraftCap;
                  setDraftCapModalOpen(false);
                  onUpdatePreferences({ aiMaxDraftCards: chosen });
                }}
              >
                Use Up to {pendingDraftCap}
              </button>
            </div>
          </div>
        )}
      </SheetModal>
    </section>
  );
}

