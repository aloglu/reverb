import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_USER_PREFERENCES, type UserPreferences } from '@reverb/shared';
import {
  apiFetch,
  type AdminUserItem,
  type AuthStatus,
  type PasskeyItem,
  type StackSummary,
} from './lib/api';
import { flushPendingReviews } from './lib/offlineQueue';
import { playClick, setSoundPack } from './lib/sound';
import { TopBar, type ScreenName } from './components/TopBar';
import { AuthScreen } from './screens/AuthScreen';
import { BoxScreen } from './screens/BoxScreen';
import { StudyScreen } from './screens/StudyScreen';
import { IndexScreen } from './screens/IndexScreen';
import { CreateScreen } from './screens/CreateScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { StatsScreen } from './screens/StatsScreen';
import { HelpScreen } from './screens/HelpScreen';

function parseTokenFromPath(): { type: 'invite' | 'recovery'; token: string } | null {
  const path = window.location.pathname;
  const inviteMatch = path.match(/^\/invite\/([^/]+)$/);
  if (inviteMatch) return { type: 'invite', token: decodeURIComponent(inviteMatch[1]) };
  const recoverMatch = path.match(/^\/recover\/([^/]+)$/);
  if (recoverMatch) return { type: 'recovery', token: decodeURIComponent(recoverMatch[1]) };
  return null;
}

function resolveAppearance(pref: UserPreferences['appearance']): 'light' | 'dark' {
  if (pref !== 'system') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function inferToastTone(msg: string): 'info' | 'success' | 'error' {
  const lower = msg.toLowerCase();
  if (
    lower.includes('failed') ||
    lower.includes('could not') ||
    lower.includes('cannot') ||
    lower.includes('error') ||
    lower.includes('invalid') ||
    lower.includes('enter ') ||
    lower.includes('paste ') ||
    lower.includes('offline') ||
    lower.includes('limit') ||
    lower.includes('create another')
  ) {
    return 'error';
  }
  if (
    lower.includes('saved') ||
    lower.includes('added') ||
    lower.includes('created') ||
    lower.includes('updated') ||
    lower.includes('copied') ||
    lower.includes('enabled') ||
    lower.includes('imported') ||
    lower.includes('synced') ||
    lower.includes('up to date') ||
    lower.includes('drafted') ||
    lower.includes('set $') ||
    lower.includes('pasted')
  ) {
    return 'success';
  }
  return 'info';
}

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_USER_PREFERENCES);
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [totalDue, setTotalDue] = useState(0);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [adminUsers, setAdminUsers] = useState<AdminUserItem[]>([]);
  const [activeScreen, setActiveScreen] = useState<ScreenName>('box');
  const [helpReturnTo, setHelpReturnTo] = useState<'box' | 'settings'>('settings');
  const [studyStackId, setStudyStackId] = useState<string | null>(null);
  const [createStackId, setCreateStackId] = useState<string | null>(null);
  const [createMode, setCreateMode] = useState<'manual' | 'ai'>('manual');
  const [indexStack, setIndexStack] = useState<StackSummary | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: 'info' | 'success' | 'error' } | null>(null);
  const [tokenPath, setTokenPath] = useState(parseTokenFromPath);
  const toastTimerRef = useRef<number | null>(null);

  const totalCards = stacks.reduce((sum, s) => sum + s.totalCards, 0);

  const showToast = useCallback((msg: string, tone?: 'info' | 'success' | 'error') => {
    setToast({ msg, tone: tone ?? inferToastTone(msg) });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.surface = preferences.theme;
    document.documentElement.dataset.theme = resolveAppearance(preferences.appearance);
    setSoundPack(preferences.soundPack);
  }, [preferences]);

  const loadStacks = useCallback(async () => {
    const data = await apiFetch<{ stacks: StackSummary[]; totalDue: number }>('/api/stacks');
    setStacks(data.stacks);
    setTotalDue(data.totalDue);
  }, []);

  const loadAccount = useCallback(async () => {
    const data = await apiFetch<AuthStatus>('/api/auth/status');
    setStatus(data);
    if (data.user) {
      setTokenPath(null);
      setPreferences(data.user.preferences);
      await loadStacks();
      const pk = await apiFetch<{ passkeys: PasskeyItem[] }>('/api/auth/passkeys');
      setPasskeys(pk.passkeys);
      if (data.user.role === 'admin') {
        const adm = await apiFetch<{ users: AdminUserItem[] }>('/api/admin/users');
        setAdminUsers(adm.users);
      }
    }
  }, [loadStacks]);

  useEffect(() => {
    loadAccount().catch(() => setStatus({ initialized: true, user: null }));
  }, [loadAccount]);

  useEffect(() => {
    const onOnline = () => {
      flushPendingReviews().then((n) => {
        if (n > 0) {
          showToast(`Synced ${n} offline review${n === 1 ? '' : 's'}`);
          loadStacks().catch(() => {});
        }
      });
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [loadStacks, showToast]);

  function handleNavigate(next: ScreenName) {
    if (next === activeScreen) return;
    if (next === 'study' && totalCards === 0) {
      playClick(260, 0.02);
      showToast('Add cards first to start studying', 'info');
      return;
    }
    playClick(320, 0.024);
    if (next === 'study') setStudyStackId(null);
    if (next === 'create') {
      setCreateStackId(null);
      setCreateMode('manual');
    }
    setActiveScreen(next);
  }

  function openCreateForStack(stackId: string | null, mode: 'manual' | 'ai' = 'manual') {
    setCreateStackId(stackId);
    setCreateMode(mode);
    setActiveScreen('create');
  }

  async function handleUpdatePreferences(patch: Partial<UserPreferences>) {
    const optimistic = { ...preferences, ...patch };
    if (patch.soundPack !== undefined) {
      setSoundPack(patch.soundPack);
    }
    setPreferences(optimistic);
    if (patch.soundPack === undefined) {
      playClick(380, 0.024);
    }
    try {
      const res = await apiFetch<{ preferences: UserPreferences }>('/api/me/preferences', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setPreferences(res.preferences);
    } catch {
      showToast('Failed to save preference');
    }
  }

  async function handleLogout() {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    setStacks([]);
    setTotalDue(0);
    setActiveScreen('box');
    await loadAccount();
  }

  if (!status) {
    return (
      <div className="min-h-dvh flex items-center justify-center text-sm" style={{ color: 'var(--ink-2)' }}>
        Loading reverb…
      </div>
    );
  }

  if (!status.user || tokenPath) {
    return <AuthScreen initialized={status.initialized} tokenPath={tokenPath} onAuthenticated={loadAccount} />;
  }

  return (
    <div className="min-h-dvh flex flex-col">
      <TopBar activeScreen={activeScreen} dueCount={totalDue} totalCards={totalCards} onNavigate={handleNavigate} />

      <main className="flex-1 flex flex-col">
        {activeScreen === 'box' && (
          <BoxScreen
            stacks={stacks}
            onStudyStack={(id) => {
              const target = stacks.find((s) => s.id === id);
              if (target && target.totalCards === 0) {
                openCreateForStack(id, 'manual');
                return;
              }
              setStudyStackId(id);
              setActiveScreen('study');
            }}
            onOpenIndex={(stk) => {
              setIndexStack(stk);
              setActiveScreen('index');
            }}
            onOpenHelp={() => {
              setHelpReturnTo('box');
              setActiveScreen('help');
            }}
            onStacksChanged={loadStacks}
            onToast={showToast}
          />
        )}

        {activeScreen === 'study' && (
          <StudyScreen
            stackId={studyStackId}
            stackName={studyStackId ? stacks.find((s) => s.id === studyStackId)?.name ?? null : null}
            defaultRecall={preferences.defaultRecall}
            showIntervals={preferences.showIntervals}
            onDone={() => {
              loadStacks();
              setActiveScreen('box');
            }}
            onReviewed={() => {
              loadStacks();
            }}
            onToast={showToast}
          />
        )}

        {activeScreen === 'index' && indexStack && (
          <IndexScreen
            stack={indexStack}
            allStacks={stacks}
            onBack={() => setActiveScreen('box')}
            onAddCards={() => openCreateForStack(indexStack.id, 'manual')}
            onChanged={loadStacks}
            onToast={showToast}
          />
        )}

        {activeScreen === 'stats' && (
          <StatsScreen
            stacks={stacks}
            onStudyStack={(id) => {
              setStudyStackId(id);
              setActiveScreen('study');
            }}
          />
        )}

        {activeScreen === 'create' && (
          <CreateScreen
            stacks={stacks}
            initialStackId={createStackId}
            initialMode={createMode}
            aiEnabled={status.user.aiAccessMode !== 'off'}
            onBack={() => setActiveScreen('box')}
            onCardAdded={loadStacks}
            onToast={showToast}
          />
        )}

        {activeScreen === 'settings' && (
          <SettingsScreen
            user={status.user}
            preferences={preferences}
            stacks={stacks}
            passkeys={passkeys}
            adminUsers={adminUsers}
            onUpdatePreferences={handleUpdatePreferences}
            onStacksChanged={loadStacks}
            onRefreshAccount={loadAccount}
            onOpenHelp={() => {
              setHelpReturnTo('settings');
              setActiveScreen('help');
            }}
            onLogout={handleLogout}
            onToast={showToast}
          />
        )}

        {activeScreen === 'help' && (
          <HelpScreen
            onBack={() => {
              playClick(320, 0.024);
              setActiveScreen(helpReturnTo);
            }}
          />
        )}
      </main>

      {toast && (
        <div
          className="panel-in fixed bottom-6 left-1/2 -translate-x-1/2 z-50 h-[34px] px-3 rounded-[10px] text-[13px] font-semibold shadow-lg inline-flex items-center gap-2 max-w-[90vw] whitespace-nowrap"
          style={
            toast.tone === 'success'
              ? {
                  background: 'color-mix(in srgb, var(--c-good) 16%, var(--surface))',
                  color: 'var(--c-good)',
                  border: '1px solid color-mix(in srgb, var(--c-good) 45%, transparent)',
                }
              : toast.tone === 'error'
                ? {
                    background: 'color-mix(in srgb, var(--c-again) 16%, var(--surface))',
                    color: 'var(--c-again)',
                    border: '1px solid color-mix(in srgb, var(--c-again) 45%, transparent)',
                  }
                : {
                    background: 'var(--surface)',
                    color: 'var(--ink)',
                    border: '1px solid var(--line-strong)',
                  }
          }
        >
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
}
