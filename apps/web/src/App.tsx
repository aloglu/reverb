import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  appearanceSchema,
  DEFAULT_USER_PREFERENCES,
  reducedMotionSchema,
  themeIdSchema,
  type UserPreferences,
} from '@reverb/shared';
import {
  apiFetch,
  type AdminUserItem,
  type AuthStatus,
  type PasskeyItem,
  type StackSummary, type TodaySummary,
} from './lib/api';
import { clearPendingReviews, flushPendingReviews, getPendingReviewCount } from './lib/offlineQueue';
import { playClick, setSoundPack } from './lib/sound';
import { buildRoutePath, parseRoute, type ParsedRoute } from './lib/router';
import { motionReduced } from './lib/presence';
import type { ToastAction } from './lib/toast';
import { forgetSettings, prefetchSettings } from './lib/settingsData';
import { forgetStats, prefetchStats } from './lib/statsData';

import { TopBar, type ScreenName } from './components/TopBar';
import { BottomBar } from './components/BottomBar';
import { NewStackSheet } from './components/NewStackSheet';
import { ScreenStage } from './components/ScreenStage';
import { StackSaveToast, type StackSaveToastState } from './components/StackSaveToast';
import { AuthScreen } from './screens/AuthScreen';
import { BoxScreen } from './screens/BoxScreen';
import { StudyScreen } from './screens/StudyScreen';
import { IndexScreen } from './screens/IndexScreen';
import { CreateScreen } from './screens/CreateScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { StatsScreen } from './screens/StatsScreen';
import { HelpScreen } from './screens/HelpScreen';

function safeDecodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseTokenFromPath(): { type: 'invite' | 'recovery'; token: string } | null {
  const path = window.location.pathname;
  const inviteMatch = path.match(/^\/invite\/([^/]+)$/);
  if (inviteMatch) return { type: 'invite', token: safeDecodeSegment(inviteMatch[1]) };
  const recoverMatch = path.match(/^\/recover\/([^/]+)$/);
  if (recoverMatch) return { type: 'recovery', token: safeDecodeSegment(recoverMatch[1]) };
  return null;
}

function resolveAppearance(pref: UserPreferences['appearance']): 'light' | 'dark' {
  if (pref !== 'system') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function resolveReducedMotion(pref: UserPreferences['reducedMotion']): boolean {
  if (pref === 'on') return true;
  if (pref === 'off') return false;
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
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

function loadCachedPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem('reverb.theme');
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const theme = themeIdSchema.safeParse(parsed.theme);
      const appearance = appearanceSchema.safeParse(parsed.appearance);
      const reducedMotion = reducedMotionSchema.safeParse(parsed.reducedMotion);
      return {
        ...DEFAULT_USER_PREFERENCES,
        ...(theme.success ? { theme: theme.data } : {}),
        ...(appearance.success ? { appearance: appearance.data } : {}),
        ...(reducedMotion.success ? { reducedMotion: reducedMotion.data } : {}),
      };
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_USER_PREFERENCES;
}

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [preferences, setPreferences] = useState<UserPreferences>(loadCachedPreferences);
  const [reducedMotionActive, setReducedMotionActive] = useState<boolean>(() =>
    resolveReducedMotion(loadCachedPreferences().reducedMotion),
  );
  const [stacks, setStacks] = useState<StackSummary[]>([]);
  const [stacksLoaded, setStacksLoaded] = useState(false);
  const [totalDue, setTotalDue] = useState(0);
  const [today, setToday] = useState<TodaySummary | null>(null);
  /** Study opens in Free Practice (from "Practice Anyway"). */
  const [practiceStart, setPracticeStart] = useState(false);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [adminUsers, setAdminUsers] = useState<AdminUserItem[]>([]);
  const [route, setRoute] = useState<ParsedRoute>(() =>
    parseRoute(window.location.pathname, window.location.search),
  );
  const [helpReturnTo, setHelpReturnTo] = useState<'box' | 'settings'>('settings');
  const [helpTopic, setHelpTopic] = useState<string | null>(null);
  const [createReturnTo, setCreateReturnTo] = useState<{ screen: ScreenName; stackSlug: string | null }>({
    screen: 'box',
    stackSlug: null,
  });
  const [createMode, setCreateMode] = useState<'manual' | 'ai'>('manual');
  const [toast, setToast] = useState<{ msg: string; tone: 'info' | 'success' | 'error'; action?: ToastAction } | null>(null);
  const [toastVisible, setToastVisible] = useState(false);
  const [tokenPath, setTokenPath] = useState(parseTokenFromPath);
  const toastTimerRef = useRef<number | null>(null);
  const toastUnmountRef = useRef<number | null>(null);
  const [stackToast, setStackToast] = useState<StackSaveToastState | null>(null);
  const stackToastTimerRef = useRef<number | null>(null);

  const updateStackToast = useCallback((next: StackSaveToastState | null, autoHideMs?: number) => {
    if (stackToastTimerRef.current) {
      window.clearTimeout(stackToastTimerRef.current);
      stackToastTimerRef.current = null;
    }
    setStackToast(next);
    if (next && autoHideMs) {
      stackToastTimerRef.current = window.setTimeout(() => {
        stackToastTimerRef.current = null;
        setStackToast(null);
      }, autoHideMs);
    }
  }, []);

  const activeScreen = route.screen;
  // The screen currently occupying the viewport (lags behind activeScreen while the old screen exits).
  const [displayedScreen, setDisplayedScreen] = useState<ScreenName | null>(activeScreen);
  // Saved scroll positions by URL path, restored on both Back button and swipe-back.
  const savedScrollRef = useRef<Map<string, number>>(new Map());
  const instantNavRef = useRef<{ instant: boolean; scrollY: number }>({ instant: false, scrollY: 0 });
  const lastDeskColorRef = useRef<string | null>(null);
  const [newStackOpen, setNewStackOpen] = useState(false);
  const totalCards = stacks.reduce((sum, s) => sum + s.totalCards, 0);

  const navigateTo = useCallback(
    (screen: ScreenName, stackSlug: string | null = null, replace = false, instant = false) => {
      const nextPath = buildRoutePath(screen, stackSlug);
      const currentFull = `${window.location.pathname}${window.location.search}`;
      savedScrollRef.current.set(currentFull, window.scrollY);
      instantNavRef.current = instant
        ? { instant: true, scrollY: savedScrollRef.current.get(nextPath) ?? 0 }
        : { instant: false, scrollY: 0 };
      if (currentFull !== nextPath) {
        if (replace) {
          window.history.replaceState(null, '', nextPath);
        } else {
          window.history.pushState(null, '', nextPath);
        }
      }
      if (screen !== 'study') setPracticeStart(false);
      setRoute({ screen, stackSlug });
    },
    [],
  );

  useEffect(() => {
    if ('scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
    const onPopState = () => {
      const nextFull = `${window.location.pathname}${window.location.search}`;
      const nextRoute = parseRoute(window.location.pathname, window.location.search);
      instantNavRef.current = { instant: true, scrollY: savedScrollRef.current.get(nextFull) ?? 0 };
      setTokenPath(parseTokenFromPath());
      setRoute(nextRoute);
      if (nextRoute.screen === 'box') {
        apiFetch<{ stacks: StackSummary[]; totalDue: number; today: TodaySummary }>('/api/stacks')
          .then((data) => {
            setStacks(data.stacks);
            setTotalDue(data.totalDue);
            setToday(data.today);
          })
          .catch(() => {});
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const hideToast = useCallback(() => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToastVisible(false);
    toastUnmountRef.current = window.setTimeout(() => setToast(null), motionReduced() ? 0 : 250);
  }, []);
  /** A short message at the bottom. With an action (Undo), it stays longer, so there is time to tap it. */
  const showToast = useCallback((msg: string, tone?: 'info' | 'success' | 'error', action?: ToastAction) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    if (toastUnmountRef.current) window.clearTimeout(toastUnmountRef.current);
    setToast({ msg, tone: tone ?? inferToastTone(msg), action });
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => setToastVisible(true));
    });
    toastTimerRef.current = window.setTimeout(() => {
      setToastVisible(false);
      toastUnmountRef.current = window.setTimeout(() => setToast(null), motionReduced() ? 0 : 250);
    }, action ? 5000 : 2600);
  }, []);

  useEffect(() => {
    let remountRaf = 0;
    const apply = () => {
      document.documentElement.dataset.surface = preferences.theme;
      document.documentElement.dataset.theme = resolveAppearance(preferences.appearance);
      const isReduced = resolveReducedMotion(preferences.reducedMotion);
      document.documentElement.dataset.motion = isReduced ? 'reduced' : 'full';
      setReducedMotionActive(isReduced);
      const deskColor = getComputedStyle(document.documentElement).getPropertyValue('--desk').trim();
      if (!deskColor) return;

      const prevColor = lastDeskColorRef.current;
      lastDeskColorRef.current = deskColor;

      if (prevColor === null) {
        // First sync: keep the existing nodes in place and only ensure meta matches.
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta && meta.getAttribute('content') !== deskColor) meta.setAttribute('content', deskColor);
        return;
      }

      if (prevColor === deskColor) return;

      // Remove and re-insert theme-color and .status-shield across an animation frame so iOS WebKit
      // sees a fresh fixed top element and re-samples the status bar color even within Light mode.
      if (remountRaf) window.cancelAnimationFrame(remountRaf);
      document.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
      document.querySelectorAll('.status-shield').forEach((el) => el.remove());
      remountRaf = window.requestAnimationFrame(() => {
        remountRaf = 0;
        const freshMeta = document.createElement('meta');
        freshMeta.setAttribute('name', 'theme-color');
        freshMeta.setAttribute('content', deskColor);
        document.head.appendChild(freshMeta);

        const freshShield = document.createElement('div');
        freshShield.className = 'status-shield';
        freshShield.setAttribute('aria-hidden', 'true');
        document.body.prepend(freshShield);
      });
    };
    apply();
    setSoundPack(preferences.soundPack);
    try {
      localStorage.setItem(
        'reverb.theme',
        JSON.stringify({
          theme: preferences.theme,
          appearance: preferences.appearance,
          reducedMotion: preferences.reducedMotion,
        }),
      );
    } catch {
      // Ignore storage errors in private browsing
    }
    const cleanups: (() => void)[] = [];
    if (preferences.appearance === 'system' && window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      mq.addEventListener('change', apply);
      cleanups.push(() => mq.removeEventListener('change', apply));
    }
    if (preferences.reducedMotion === 'system' && window.matchMedia) {
      const mqMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
      mqMotion.addEventListener('change', apply);
      cleanups.push(() => mqMotion.removeEventListener('change', apply));
    }
    return () => {
      if (remountRaf) {
        window.cancelAnimationFrame(remountRaf);
        // Never leave the document without theme-color or .status-shield if cleaned up mid-frame.
        if (!document.querySelector('meta[name="theme-color"]') && lastDeskColorRef.current) {
          const meta = document.createElement('meta');
          meta.setAttribute('name', 'theme-color');
          meta.setAttribute('content', lastDeskColorRef.current);
          document.head.appendChild(meta);
        }
        if (!document.querySelector('.status-shield')) {
          const shield = document.createElement('div');
          shield.className = 'status-shield';
          shield.setAttribute('aria-hidden', 'true');
          document.body.prepend(shield);
        }
      }
      for (const cleanup of cleanups) cleanup();
    };
  }, [preferences]);

  const loadStacks = useCallback(async () => {
    const data = await apiFetch<{ stacks: StackSummary[]; totalDue: number; today: TodaySummary }>('/api/stacks');
    setStacks(data.stacks);
    setTotalDue(data.totalDue);
    setToday(data.today);
    setStacksLoaded(true);
    prefetchStats();
  }, []);

  const loadAccount = useCallback(async () => {
    const data = await apiFetch<AuthStatus>('/api/auth/status');
    setStatus(data);
    if (data.user) {
      if (parseTokenFromPath()) {
        setTokenPath(null);
        window.history.replaceState(null, '', '/');
        setRoute({ screen: 'box', stackSlug: null });
      }
      setPreferences(data.user.preferences);
      // The study day starts at 4 AM local time, so the server needs this device's time zone.
      const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (deviceZone && deviceZone !== data.user.preferences.timeZone) {
        await apiFetch<{ preferences: UserPreferences }>('/api/me/preferences', {
          method: 'PATCH',
          body: JSON.stringify({ timeZone: deviceZone }),
        })
          .then((res) => setPreferences(res.preferences))
          .catch(() => {});
      }
      await flushPendingReviews().catch(() => 0);
      // Settings data loads now, so Settings later opens complete.
      void prefetchSettings();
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

  // Phones: the bottom tab bar, except where the screen has its own Back (study and Create).
  const showBottomBar = Boolean(status?.user) && !tokenPath && activeScreen !== 'study' && activeScreen !== 'create';
  // Keep bottom padding on `main` tied to the currently displayed screen so a scrolled page
  // (like Today) does not shrink by ~96px and jump upward while playing its exit animation.
  const spaceScreen = displayedScreen ?? activeScreen;
  const hasBottomBarSpace = Boolean(status?.user) && !tokenPath && spaceScreen !== 'study' && spaceScreen !== 'create';
  useLayoutEffect(() => {
    document.body.classList.toggle('has-bottom-bar', hasBottomBarSpace);
    return () => document.body.classList.remove('has-bottom-bar');
  }, [hasBottomBarSpace]);

  function handleNavigate(next: ScreenName) {
    if (next === activeScreen && !route.stackSlug) return;
    if (next === 'study' && totalCards === 0) {
      playClick(260, 0.02);
      showToast('Add cards first to start studying', 'info');
      return;
    }
    playClick(320, 0.024);
    if (next === 'create') {
      setCreateMode('manual');
      const contextualSlug =
        (activeScreen === 'index' || activeScreen === 'study') && route.stackSlug ? route.stackSlug : null;
      setCreateReturnTo(
        contextualSlug
          ? { screen: activeScreen, stackSlug: contextualSlug }
          : { screen: 'box', stackSlug: null },
      );
      navigateTo('create', contextualSlug);
      return;
    }
    navigateTo(next, null);
  }

  function openNewStack() {
    playClick(320, 0.024);
    setNewStackOpen(true);
  }

  function openCreateForStack(
    stackSlug: string | null,
    mode: 'manual' | 'ai' = 'manual',
    returnScreen: ScreenName = 'box',
  ) {
    setCreateMode(mode);
    setCreateReturnTo({ screen: returnScreen, stackSlug: returnScreen === 'box' ? null : stackSlug });
    navigateTo('create', stackSlug);
  }

  async function handleUpdatePreferences(patch: Partial<UserPreferences>) {
    const previous = preferences;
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
      setPreferences(previous);
      setSoundPack(previous.soundPack);
      showToast('Failed to save preference');
    }
  }

  /**
   * Sign out. Queued offline answers are sent first. If some cannot be sent,
   * nothing happens and their count is returned, so the user can choose;
   * `force` signs out anyway and drops them. Returns -1 when the server cannot
   * be reached: only the server can end the session, so the user stays signed in.
   */
  async function handleLogout(force = false): Promise<number> {
    await flushPendingReviews().catch(() => 0);
    const pending = getPendingReviewCount();
    if (pending > 0 && !force) return pending;
    forgetSettings();
    forgetStats();
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // fetch() throws TypeError when there is no connection. An HTTP error
      // (for example an expired session) still means that we can sign out here.
      if (err instanceof TypeError) {
        showToast('Could not sign out. Connect to the internet and try again.', 'error');
        return -1;
      }
    }
    clearPendingReviews();
    setStacks([]);
    setStacksLoaded(false);
    setTotalDue(0);
    navigateTo('box', null, true);
    await loadAccount().catch(() => setStatus({ initialized: true, user: null }));
    return 0;
  }

  const matchedStack = route.stackSlug
    ? stacks.find((s) => s.slug === route.stackSlug || s.id === route.stackSlug) ?? null
    : null;
  useEffect(() => {
    if (!stacksLoaded || !status?.user) return;
    if (activeScreen === 'index' && !matchedStack) {
      navigateTo('box', null, true);
    } else if (activeScreen === 'study' && (totalCards === 0 || (route.stackSlug && !matchedStack))) {
      navigateTo('box', null, true);
    }
  }, [activeScreen, matchedStack, navigateTo, route.stackSlug, stacksLoaded, status?.user, totalCards]);

  /** One screen. `screen` and `stk` may be a leaving screen's, kept for its exit. */
  function renderScreen(screen: ScreenName, stk: StackSummary | null) {
    if (!status?.user) return null;
    return (
      <>
        {screen === 'box' && (
          <BoxScreen
            stacks={stacks}
            loaded={stacksLoaded}
            totalDue={totalDue}
            today={today}
            onReviewAll={() => handleNavigate('study')}
            onPractice={() => {
              if (totalCards === 0) return;
              playClick(320, 0.024);
              setPracticeStart(true);
              navigateTo('study');
            }}
            onAddCards={() => handleNavigate('create')}
            onNewStack={openNewStack}
            onStudyStack={(id) => {
              const target = stacks.find((s) => s.id === id);
              if (!target) return;
              if (target.totalCards === 0) {
                openCreateForStack(target.slug, 'manual');
                return;
              }
              navigateTo('study', target.slug);
            }}
            onOpenIndex={(stk) => {
              navigateTo('index', stk.slug);
            }}
            onOpenHelp={() => {
              setHelpReturnTo('box');
              setHelpTopic(null);
              navigateTo('help');
            }}
          />
        )}

        {screen === 'study' && (!route.stackSlug || (stacksLoaded && stk)) && (
          <StudyScreen
            stackId={stk?.id ?? null}
            stackName={stk?.name ?? null}
            defaultRecall={preferences.defaultRecall}
            showIntervals={preferences.showIntervals}
            reducedMotion={reducedMotionActive}
            learnAheadMinutes={preferences.learnAheadMinutes}
            startInPractice={practiceStart}
            dueHere={stk ? stk.dueCount : totalDue}
            totalDue={totalDue}
            onStudyAll={() => navigateTo('study')}
            onDone={() => {
              loadStacks();
              navigateTo('box', null, false, true);
            }}
            onReviewed={() => {
              loadStacks();
            }}
            onToast={showToast}
          />
        )}

        {screen === 'index' && stk && (
          <IndexScreen
            key={stk.id}
            stack={stk}
            allStacks={stacks}
            onBack={() => navigateTo('box', null, false, true)}
            onAddCards={() => openCreateForStack(stk.slug, 'manual', 'index')}
            onStudy={() => navigateTo('study', stk.slug)}
            onSlugChanged={(nextSlug) => navigateTo('index', nextSlug, true)}
            onChanged={loadStacks}
            onToast={showToast}
          />
        )}

        {screen === 'stats' && (
          <StatsScreen
            stacks={stacks}
            onStudyStack={(id) => {
              const target = stacks.find((s) => s.id === id);
              if (!target) return;
              if (target.totalCards === 0) {
                openCreateForStack(target.slug, 'manual');
                return;
              }
              navigateTo('study', target.slug);
            }}
          />
        )}

        {screen === 'create' && (
          <CreateScreen
            stacks={stacks}
            initialStackId={stk?.id ?? null}
            initialMode={createMode}
            aiEnabled={status.user.aiAccessMode !== 'off'}
            onBack={() => navigateTo(createReturnTo.screen, createReturnTo.stackSlug, false, true)}
            onAiSaved={() => navigateTo('box', null)}
            onStackToast={updateStackToast}
            onCardAdded={loadStacks}
            onToast={showToast}
          />
        )}

        {screen === 'settings' && (
          <SettingsScreen
            user={status.user}
            preferences={preferences}
            stacks={stacks}
            passkeys={passkeys}
            adminUsers={adminUsers}
            onUpdatePreferences={handleUpdatePreferences}
            onRefreshAccount={loadAccount}
            onOpenHelp={(topic) => {
              setHelpReturnTo('settings');
              setHelpTopic(topic ?? null);
              navigateTo('help');
            }}
            onLogout={handleLogout}
            onToast={showToast}
          />
        )}

        {screen === 'help' && (
          <HelpScreen
            topic={helpTopic}
            onBack={() => {
              playClick(320, 0.024);
              navigateTo(helpReturnTo, null, false, true);
            }}
          />
        )}
      </>
    );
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
    <div className="min-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom))] flex flex-col">
      <TopBar activeScreen={activeScreen} dueCount={totalDue} totalCards={totalCards} onNavigate={handleNavigate} onNewStack={openNewStack} />
      <BottomBar
        open={showBottomBar}
        instant={instantNavRef.current.instant}
        activeScreen={activeScreen}
        dueCount={totalDue}
        totalCards={totalCards}
        onNavigate={handleNavigate}
        onNewStack={openNewStack}
      />

      <main className="flex-1 flex flex-col pt-3 sm:pt-0">
        {/* One page at a time: the old page leaves, then the new one comes in (components/ScreenStage.tsx). */}
        <ScreenStage
          screen={activeScreen}
          stack={matchedStack}
          instant={instantNavRef.current.instant}
          restoreScrollY={instantNavRef.current.scrollY}
          onDisplayScreenChange={setDisplayedScreen}
          render={renderScreen}
        />
      </main>

      <NewStackSheet open={newStackOpen} onClose={() => setNewStackOpen(false)} onCreated={loadStacks} onToast={showToast} />
      <StackSaveToast state={stackToast} />

      {toast &&
        createPortal(
          <div
            className="toast-pill fixed bottom-[calc(var(--bottom-bar-space,0px)+max(1.5rem,env(safe-area-inset-bottom)))] left-1/2 -translate-x-1/2 z-[60] min-h-[34px] py-1.5 px-3 rounded-[10px] text-[13px] font-semibold shadow-lg inline-flex items-center gap-2 max-w-[90vw] text-center"
            data-state={toastVisible ? 'open' : 'closed'}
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
            {toast.action && (
              <button
                type="button"
                className="toast-act"
                onClick={() => {
                  const run = toast.action?.run;
                  hideToast();
                  run?.();
                }}
              >
                {toast.action.label}
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
