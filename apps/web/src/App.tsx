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
import { playClick, setSoundEnabled } from './lib/sound';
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
  const [indexStack, setIndexStack] = useState<StackSummary | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [tokenPath, setTokenPath] = useState(parseTokenFromPath);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2400);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.surface = preferences.theme;
    document.documentElement.dataset.theme = resolveAppearance(preferences.appearance);
    setSoundEnabled(preferences.sound);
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
    playClick(320, 0.024);
    if (next === 'study') setStudyStackId(null);
    setActiveScreen(next);
  }

  async function handleUpdatePreferences(patch: Partial<UserPreferences>) {
    const optimistic = { ...preferences, ...patch };
    setPreferences(optimistic);
    playClick(380, 0.024);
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
      <TopBar activeScreen={activeScreen} dueCount={totalDue} onNavigate={handleNavigate} />

      <main className="flex-1 flex flex-col">
        {activeScreen === 'box' && (
          <BoxScreen
            stacks={stacks}
            onStudyStack={(id) => {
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
            passkeys={passkeys}
            adminUsers={adminUsers}
            onUpdatePreferences={handleUpdatePreferences}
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

      {toastMsg && (
        <div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl text-xs font-semibold shadow-lg"
          style={{ background: 'var(--ink)', color: 'var(--surface)' }}
        >
          {toastMsg}
        </div>
      )}
    </div>
  );
}
