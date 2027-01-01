import { Notifications, type DeviceNotifications } from '../components/Notifications';
import {hasDraftEdits} from '../lib/draftBoard';
import { Connections, useConnections } from '../components/Connections';
import { Members } from '../components/Members';
import { Warning } from '../components/Warning';
import { LibrarySettings, TrashSection } from '../components/Library';
import { useEffect, useRef, useState } from 'react';
import { useScreenReady } from '../components/ScreenStage';
import { NumberSetting, StudyPresetsSection } from '../components/StudyPresetsSection';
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
  const [passkeysOpen, setPasskeysOpen] = useState(false);
  const [confirmSignOutOthers, setConfirmSignOutOthers] = useState(false);
  const [signingOutOthers, setSigningOutOthers] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [unsentOnLogout, setUnsentOnLogout] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  /** The passkey that the popup asks about, or ''. */
  const [removingId, setRemovingId] = useState('');
  const [removeBusy, setRemoveBusy] = useState(false);
  const passkeysHeading = useRef<HTMLHeadingElement>(null);
  const [versionInfo, setVersionInfo] = useState<{
    currentVersion: string;
    latestVersion?: string | null;
    updateAvailable?: boolean;
    releaseUrl?: string;
  }>(() => settingsData().version ?? { currentVersion: '' });
  const [checkingVersion, setCheckingVersion] = useState(false);
  const mcp = useConnections();
  function closePasskeys() {
    setPasskeysOpen(false);
    setRenaming(null);
    setRemovingId('');
  }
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

  async function handleSignOutOthers() {
    setSigningOutOthers(true);
    try {
      const res = await apiFetch<{ signedOut: number }>('/api/auth/sessions/sign-out-others', { method: 'POST' });
      setConfirmSignOutOthers(false);
      onToast(
        res.signedOut === 0
          ? 'No other devices were signed in'
          : `Signed out on ${res.signedOut} other device${res.signedOut === 1 ? '' : 's'}`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not sign out other devices');
    } finally {
      setSigningOutOthers(false);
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
      setRenaming((current) => current === renaming ? null : current);
      onToast('Passkey renamed');
      await onRefreshAccount();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not rename the passkey');
    }
  }

  // Keep focus in the popup when the key that was pressed leaves with its view.
  useEffect(() => {
    if (passkeysOpen) passkeysHeading.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [passkeysOpen, removingId]);

  async function handleDeletePasskey(id: string) {
    setRemoveBusy(true);
    try {
      await apiFetch(`/api/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
      playClick(320);
      onToast('Passkey removed');
      await onRefreshAccount();
      setRemovingId('');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Cannot remove passkey');
    } finally {
      setRemoveBusy(false);
    }
  }

  // The popup keeps its words while it closes.
  const lastUnsent = useRef({ words: '', one: false });
  if (unsentOnLogout > 0) {
    const one = unsentOnLogout === 1;
    lastUnsent.current = {
      one,
      words: hasDraftEdits()
        ? one ? '1 draft is' : `${unsentOnLogout} items, with drafts, are`
        : one ? '1 answer is' : `${unsentOnLogout} answers are`,
    };
  }
  const unsent = lastUnsent.current;
  const removing = passkeys.find((pk) => pk.id === removingId);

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
    { id: 'settings-trash', label: 'History and Trash' },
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
            <div className="text-sm font-semibold">Sound Effects</div>
            <Select
              ariaLabel="Sound Effects"
              value={preferences.soundPack}
              onChange={(v) => {
                const pack = v as SoundPack;
                if (pack !== 'off') playPaperFlip(pack);
                onUpdatePreferences({ soundPack: pack, sound: pack !== 'off' });
              }}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'paper', label: 'Paper' },
                { value: 'chime', label: 'Chime' },
                { value: 'droplet', label: 'Droplet' },
                { value: 'mechanical', label: 'Mechanical' },
                { value: 'wood', label: 'Wood' },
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
      <Connections user={user} toast={onToast} mcp={mcp} stacks={stacks} />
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
            <button className="t-btn" aria-haspopup="dialog" onClick={() => setConfirmSignOutOthers(true)}>
              Sign Out Others…
            </button>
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
            <Members user={user} list={adminUsers} mcp={mcp} onChanged={onRefreshAccount} toast={onToast} />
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

      <SheetModal open={passkeysOpen} ariaLabel={removing ? 'Remove Passkey' : 'Passkeys'} onClose={closePasskeys} maxWidthClass="max-w-lg">
        <Swap id={removing ? 'ask' : 'list'}>
          {removing ? (
            <Warning
              heading={passkeysHeading}
              title={`Remove “${removing.deviceLabel}”?`}
              action={removeBusy ? 'Removing…' : 'Remove Passkey'}
              busy={removeBusy}
              onCancel={() => setRemovingId('')}
              onConfirm={() => void handleDeletePasskey(removing.id)}
            >
              You can no longer sign in with this passkey. Delete it on your device too.
            </Warning>
          ) : (
            <>
              <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
                <h2 ref={passkeysHeading} className="text-lg font-bold">Passkeys</h2>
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
                                  className="t-btn small-key"
                                  aria-label={`Edit ${pk.deviceLabel}`}
                                  onClick={() => setRenaming({ id: pk.id, value: pk.deviceLabel })}
                                >
                                  Edit
                                </button>
                                {passkeys.length > 1 && (
                                  <button className="t-btn small-key" aria-label={`Remove ${pk.deviceLabel}`} onClick={() => setRemovingId(pk.id)}>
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
            </>
          )}
        </Swap>
      </SheetModal>

      <SheetModal
        open={unsentOnLogout > 0}
        ariaLabel="Sign Out"
        noFields
        onClose={() => !signingOut && setUnsentOnLogout(0)}
        maxWidthClass="max-w-sm"
      >
        <Warning
          title="Sign out now?"
          action={signingOut ? 'Signing Out…' : 'Sign Out'}
          busy={signingOut}
          onCancel={() => setUnsentOnLogout(0)}
          onConfirm={async () => {
            setSigningOut(true);
            await onLogout(true).finally(() => setSigningOut(false));
          }}
        >
          {unsent.words} not saved yet. <b style={{ color: 'var(--ink)' }}>If you sign out now, {unsent.one ? 'it is' : 'they are'} lost.</b>
        </Warning>
      </SheetModal>

      <SheetModal
        open={confirmSignOutOthers}
        ariaLabel="Sign Out Others"
        noFields
        onClose={() => setConfirmSignOutOthers(false)}
        maxWidthClass="max-w-sm"
      >
        <Warning
          title="Sign out on your other devices?"
          action={signingOutOthers ? 'Signing Out…' : 'Sign Out Others'}
          busy={signingOutOthers}
          onCancel={() => setConfirmSignOutOthers(false)}
          onConfirm={() => void handleSignOutOthers()}
        >
          You stay signed in here. The other devices need your passkey to sign in again.
        </Warning>
      </SheetModal>
    </section>
  );
}

