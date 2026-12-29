import { Notifications, type DeviceNotifications } from '../components/Notifications';
import {hasDraftEdits} from '../lib/draftBoard';
import { Connections, useConnections } from '../components/Connections';
import { LibrarySettings, TrashSection } from '../components/Library';
import { useEffect, useRef, useState } from 'react';
import { useScreenReady } from '../components/ScreenStage';
import { NumberSetting, StudyPresetsSection } from '../components/StudyPresetsSection';
import { Reveal } from '../components/Field';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import {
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
import { SpeechSettings } from '../components/SpeechSettings';
import { ItemLines, ItemList, ListIcons, ListItem } from '../components/ItemList';
import { loadSpeechSettings, prefetchSettings, settingsData, settingsReady } from '../lib/settingsData';
import { Icon } from './create/icons';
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

interface SettingsScreenProps {
  notifications: DeviceNotifications;
  onRestore: () => Promise<void>;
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

export function SettingsScreen(props: SettingsScreenProps) {
  const admin = props.user.role === 'admin';
  const [cached] = useState(() => settingsReady(admin));
  const [ready, setReady] = useState(cached);
  useEffect(() => {
    if (ready) return;
    let live = true;
    void Promise.allSettled([prefetchSettings(admin), loadSpeechSettings(admin)]).then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, [ready, admin]);
  const complete = ready && props.notifications.ready;
  useScreenReady(complete);
  if (!complete) return <div className="flex-1" />;
  return <SettingsContent {...props} refreshSpeech={cached} />;
}

function SettingsContent({
  refreshSpeech,
  notifications,
  onRestore,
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
}: SettingsScreenProps & { refreshSpeech: boolean }) {
  const [generatedLink, setGeneratedLink] = useState<{ kind: 'invite' | 'recovery'; url: string } | null>(null);
  const [members, setMembers] = useState<AdminUserItem[]>(adminUsers);
  const [editingMember, setEditingMember] = useState<AdminUserItem | null>(null);
  // One sheet for the members: the list, then the member that Edit opens.
  const [membersOpen, setMembersOpen] = useState(false);
  const [passkeysOpen, setPasskeysOpen] = useState(false);
  const [editName, setEditName] = useState('');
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
  const mcp = useConnections();
  const mcpState = mcp.state;
  const [confirmMcpOff, setConfirmMcpOff] = useState(false);
  const [memberModalError, setMemberModalError] = useState('');
  // A response for a closed member must never reach the next member's form or clipboard.
  const memberVisit = useRef(0);
  function leaveMember() {
    memberVisit.current++;
    setEditingMember(null);
    setConfirmDeleteMember(false);
  }
  function closeMembers() {
    memberVisit.current++;
    setMembersOpen(false);
  }
  function closePasskeys() {
    setPasskeysOpen(false);
    setRenaming(null);
  }
  useEffect(() => () => { memberVisit.current++; }, []);
  const memberPanelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!membersOpen) return;
    memberPanelRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [membersOpen, editingMember, confirmMcpOff, confirmDeleteMember]);

  useEffect(() => {
    setMembers(adminUsers);
  }, [adminUsers]);

  useEffect(() => {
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

  function editMember(member: AdminUserItem) {
    playClick(340, 0.02);
    memberVisit.current++;
    setEditingMember(member);
    setEditName(member.displayName);
    setConfirmDeleteMember(false);
    setConfirmMcpOff(false);
    setMemberModalError('');
    setMemberResetLink(null);
    setResetCopied(false);
    const visit = memberVisit.current;
    void mcp.refresh().catch((err) => {
      if (visit === memberVisit.current) setMemberModalError(err.message);
    });
  }

  async function handleMemberMcpAccess(memberId: string, nextEnabled: boolean) {
    if (busyAction || !mcpState) return;
    const visit = memberVisit.current;
    setBusyAction('mcpAccess');
    setMemberModalError('');
    try {
      await apiFetch('/api/connections/admin', {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled, userId: memberId }),
      });
      const blocked = mcpState.blocked.filter((id) => id !== memberId);
      if (!nextEnabled) blocked.push(memberId);
      mcp.patch({ blocked });
      if (visit === memberVisit.current) setConfirmMcpOff(false);
      playClick(420);
    } catch (err) {
      if (visit === memberVisit.current) {
        setMemberModalError(err instanceof Error ? err.message : 'Could not update MCP access');
      }
    } finally {
      setBusyAction(null);
    }
    void mcp.refresh().catch(() => {});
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
    const visit = memberVisit.current;
    setBusyAction('saveMember');
    setMemberModalError('');
    try {
      if (nextName !== target.displayName) {
        await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ displayName: nextName }),
        });
      }
      setMembers((prev) =>
        prev.map((m) =>
          m.id === target.id
            ? {
                ...m,
                displayName: nextName,
              }
            : m,
        ),
      );
      playClick(500);
      if (visit === memberVisit.current) leaveMember();
      onToast('Member updated');
      onRefreshAccount().catch(() => {});
    } catch (err) {
      if (visit === memberVisit.current) setMemberModalError(err instanceof Error ? err.message : 'Could not update member');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteMember(target: AdminUserItem) {
    if (busyAction) return;
    const visit = memberVisit.current;
    setBusyAction('deleteMember');
    setMemberModalError('');
    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      setMembers((prev) => prev.filter((m) => m.id !== target.id));
      if (visit === memberVisit.current) leaveMember();
      playClick(260);
      onToast(`Deleted ${target.displayName}`);
      onRefreshAccount().catch(() => {});
    } catch (err) {
      if (visit === memberVisit.current) setMemberModalError(err instanceof Error ? err.message : 'Could not delete member');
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
    const visit = memberVisit.current;
    setBusyAction(`recover:${userId}`);
    setMemberModalError('');
    try {
      const res = await apiFetch<{ url: string; expiresAt: number }>(`/api/admin/users/${encodeURIComponent(userId)}/recovery`, {
        method: 'POST',
      });
      if (visit !== memberVisit.current) return;
      setMemberResetLink({ url: res.url, expiresAt: res.expiresAt });
      playClick(480);
      await copyResetLink(res.url);
    } catch (err) {
      if (visit === memberVisit.current) setMemberModalError(err instanceof Error ? err.message : 'Could not create reset link');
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
    { id: 'settings-notifications', label: 'Notifications' },
    { id: 'settings-study', label: 'Study' },
    ...(user.role === 'admin'
      ? [
          { id: 'settings-data', label: 'Data' },
          { id: 'settings-library', label: 'Drafts and Trash' },
        ]
      : []),
    { id: 'settings-speech', label: 'Text to Speech' },
    { id: 'settings-connections', label: 'Connections' },
    { id: 'settings-account', label: 'Account' },
    ...(user.role === 'admin' ? [{ id: 'settings-members', label: 'Members' }] : []),
    { id: 'settings-trash', label: 'Trash' },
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

      <Notifications device={notifications} />

      {/* Study options presets */}
      {/* Load the presets again when stacks change: their stack counts change. */}
      <StudyPresetsSection onToast={onToast} stacksVersion={stacks} onOpenHelp={() => onOpenHelp('presets')} />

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

      {user.role === 'admin' && <LibrarySettings toast={onToast} />}
      <SpeechSettings
        refresh={refreshSpeech}
        isAdmin={user.role === 'admin'}
        enabled={preferences.textToSpeech}
        speechVoice={preferences.speechVoice}
        onUpdatePreferences={onUpdatePreferences}
      />
      <Connections user={user} toast={onToast} mcp={mcp} />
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
                {hasDraftEdits() ? (unsentOnLogout === 1 ? '1 draft is' : `${unsentOnLogout} items including drafts are`) : unsentOnLogout === 1 ? '1 answer is' : `${unsentOnLogout} answers are`} not saved yet.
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

          <div className="flex items-center justify-between gap-4 px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
            <div className="text-sm font-semibold">
              Passkeys
              <span className="row-count tabular-nums">{passkeys.length}</span>
            </div>
            <button type="button" className="t-btn shrink-0" aria-haspopup="dialog" onClick={() => setPasskeysOpen(true)}>
              Open
            </button>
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

          <ClearHistoryRow userId={user.id} onCleared={() => void onRefreshAccount().catch(() => {})} onToast={onToast} />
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

            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-semibold">
                Members
                <span className="row-count tabular-nums">{members.length}</span>
              </div>
              <button
                type="button"
                className="t-btn shrink-0"
                aria-haspopup="dialog"
                onClick={() => {
                  leaveMember();
                  setMembersOpen(true);
                }}
              >
                Open
              </button>
            </div>
          </div>
        </div>
      )}

      <TrashSection stacks={stacks} toast={onToast} onChange={onRestore} />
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

      <SheetModal open={passkeysOpen} ariaLabel="Passkeys" onClose={closePasskeys} maxWidthClass="max-w-lg">
        <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
          <h2 className="text-lg font-bold">Passkeys</h2>
          <button type="button" className="t-btn icon-only" aria-label="Close" onClick={closePasskeys}>
            <Icon name="x" />
          </button>
        </div>
        <div className="pop-list">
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
                            if (e.key === 'Escape') {
                              // Only the rename ends; the popup stays open.
                              e.stopPropagation();
                              setRenaming(null);
                            }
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
        <div className="pop-foot">
          <button type="button" className="t-btn primary" onClick={handleAddDevice}>
            + Add Passkey
          </button>
        </div>
      </SheetModal>

      {/* Members: the list, and the member that Edit opens, in one sheet. */}
      <SheetModal
        open={membersOpen}
        ariaLabel={!editingMember ? 'Members' : confirmDeleteMember ? 'Delete Member' : 'Edit Member'}
        onClose={closeMembers}
        maxWidthClass="max-w-md"
      >
        <Swap id={!editingMember ? 'list' : confirmDeleteMember ? 'delete' : 'edit'}>
          {!editingMember ? (
          <div ref={memberPanelRef}>
            <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
              <h2 className="text-lg font-bold">Members</h2>
              <button type="button" className="t-btn icon-only" aria-label="Close" onClick={closeMembers}>
                <Icon name="x" />
              </button>
            </div>
            <div className="lib-content pop-lines">
              {members.map((m) => (
                <div key={m.id} className="lib-line">
                  <div className="min-w-0 flex-1">
                    <b className="block truncate">{m.displayName}</b>
                    <div className="draft-status">{m.role === 'admin' ? 'Admin' : 'Member'}</div>
                  </div>
                  <button type="button" className="t-btn shrink-0" aria-label={`Edit ${m.displayName}`} onClick={() => editMember(m)}>
                    Edit
                  </button>
                </div>
              ))}
            </div>
          </div>
          ) : confirmDeleteMember ? (
          // The same question as for a stack. Cancel goes back to the form, with its changes.
          <div ref={memberPanelRef} className="flex flex-col gap-4">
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
            <Reveal open={!!memberModalError}>
              <p className="draft-status" role="alert">
                {memberModalError}
              </p>
            </Reveal>
          </div>
          ) : (
          <form className="flex flex-col" onSubmit={handleSaveMemberModal}>
            <div ref={memberPanelRef} className="sheet-heading z-10 flex min-h-11 items-center gap-3">
              <button type="button" className="t-btn icon-only" aria-label="Back to Members" title="Back" onClick={leaveMember}>
                <Icon name="back" />
              </button>
              <div className="min-w-0 flex-1">
                <h2 className="text-lg font-bold">
                  Edit Member
                </h2>
                <div className="text-xs mt-0.5" style={{ color: 'var(--ink-3)' }}>
                  {editingMember.role === 'admin' ? 'Admin' : 'Member'} since{' '}
                  {new Date(editingMember.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}
                </div>
              </div>
              <button
                type="button"
                className="t-btn icon-only"
                onClick={closeMembers}
                title="Close"
                aria-label="Close"
              >
                <Icon name="x" />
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

            {mcpState?.enabled && editingMember.role === 'member' && (
              <div className="member-row member-mcp-row">
                <div className="min-w-0">
                  <span className="text-sm font-semibold">MCP Access</span>
                  <Reveal open={confirmMcpOff} className="reveal-even">
                    <div className="draft-status">Disconnects assistants.</div>
                  </Reveal>
                </div>
                <Swap id={confirmMcpOff ? 'confirm' : 'switch'} size="width" className="shrink-0">
                  {confirmMcpOff ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        className="t-btn"
                        disabled={busyAction === 'mcpAccess'}
                        onClick={() => setConfirmMcpOff(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="t-btn danger-fill primary"
                        disabled={busyAction === 'mcpAccess'}
                        onClick={() => void handleMemberMcpAccess(editingMember.id, false)}
                      >
                        Turn Off
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`switch ${!mcpState.blocked.includes(editingMember.id) ? 'on' : ''}`}
                      role="switch"
                      aria-checked={!mcpState.blocked.includes(editingMember.id)}
                      aria-label="MCP Access"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setMemberModalError('');
                        if (!mcpState.blocked.includes(editingMember.id)) setConfirmMcpOff(true);
                        else void handleMemberMcpAccess(editingMember.id, true);
                      }}
                    />
                  )}
                </Swap>
              </div>
            )}

            <Reveal open={!!memberModalError}>
              <p className="draft-status pb-3" role="alert">
                {memberModalError}
              </p>
            </Reveal>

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
              <button type="submit" className="t-btn primary" disabled={busyAction !== null}>
                {busyAction === 'saveMember' ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </form>
          )}
        </Swap>
      </SheetModal>
    </section>
  );
}

