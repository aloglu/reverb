import { useNotifications } from './lib/notifications';
import { DraftsScreen, useBatches } from './components/Library';
import { ReviewBatch } from './screens/CreateScreen';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  APPEARANCES,
  DEFAULT_USER_PREFERENCES,
  isOneOf,
  REDUCED_MOTIONS,
  THEME_IDS,
  currentThemeId,
  type UserPreferences,
} from '@reverb/shared';
import {
  apiFetch,
  ApiError,
  type AdminUserItem,
  type AuthStatus,
  type PasskeyItem,
  type StackSummary, type TodaySummary,
} from './lib/api';
import { clearPendingReviews, flushPendingReviews, getPendingReviewCount } from './lib/offlineQueue';
import { playClick, setSoundPack } from './lib/sound';
import { forgetClips, unlockSpeechAudio } from './lib/speech';
import { buildRoutePath, parseRoute, type ParsedRoute } from './lib/router';
import { afterPaint, motionReduced } from './lib/presence';
import { openDialog } from './components/ModalPortal';
import type { ToastAction } from './lib/toast';
import { count } from './lib/words';
import { deviceVoiceOnly, forgetSettings, loadSpeechSettings, prefetchSettings, settingsData } from './lib/settingsData';
import { forgetStats, prefetchStats, prefetchStatsSoon } from './lib/statsData';
import {draftsChanged, forgetBoard, saveBoard, hasDraftEdits} from './lib/draftBoard';

import { TopBar, type ScreenName } from './components/TopBar';
import { BottomBar } from './components/BottomBar';
import { NewStackSheet } from './components/NewStackSheet';
import { ScreenStage } from './components/ScreenStage';
import { StackSaveToast, type StackSaveToastState } from './components/StackSaveToast';
import { ApprovalScreen } from './screens/ApprovalScreen';
import { ConnectScreen } from './screens/ConnectScreen';
import { AuthScreen } from './screens/AuthScreen';
import { UnreachableScreen } from './screens/UnreachableScreen';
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
      const theme = currentThemeId(parsed.theme);
      return {
        ...DEFAULT_USER_PREFERENCES,
        ...(isOneOf(THEME_IDS, theme) ? { theme } : {}),
        ...(isOneOf(APPEARANCES, parsed.appearance) ? { appearance: parsed.appearance } : {}),
        ...(isOneOf(REDUCED_MOTIONS, parsed.reducedMotion) ? { reducedMotion: parsed.reducedMotion } : {}),
      };
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_USER_PREFERENCES;
}

/**
 * True if the system moved the page itself (swipe-back): a second motion after it would look
 * like a refresh. Touch devices go back with a swipe, and not every one of them says so.
 */
function systemMovedPage(e: PopStateEvent): boolean {
  return e.hasUAVisualTransition !== false || window.matchMedia('(pointer: coarse)').matches;
}

export function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  /** The first data did not arrive: no connection, or the server is off. */
  const [unreachable, setUnreachable] = useState(false);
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

  // Both assistant handoffs need sign-in and the account theme without loading the library.
  const approving = window.location.pathname === '/approve';
  const connecting = approving || window.location.pathname === '/connect';
  const notifications = useNotifications(status ? status.user?.id ?? null : undefined, stacksLoaded ? totalDue : undefined);
  const activeScreen = route.screen;
  const activeScreenRef = useRef(activeScreen);
  activeScreenRef.current = activeScreen;
  // The screen currently occupying the viewport (lags behind activeScreen while the old screen exits).
  const [displayedScreen, setDisplayedScreen] = useState<ScreenName | null>(activeScreen);
  // Saved scroll positions by URL path, restored on Back.
  const savedScrollRef = useRef<Map<string, number>>(new Map());
  /** How the last page change was made. `instant`: with no motion, because the system showed its own. */
  const navRef = useRef<{ back: boolean; instant: boolean; scrollY: number }>({ back: false, instant: false, scrollY: 0 });
  const lastDeskColorRef = useRef<string | null>(null);
  const [newStackOpen, setNewStackOpen] = useState(false);
  const preferenceSave = useRef<Promise<UserPreferences> | null>(null);
  const totalCards = stacks.reduce((sum, s) => sum + s.totalCards, 0);

  const stackRequest = useRef(0);
  const [stackRevision, setStackRevision] = useState<string | null>();
  const loadStacks = useCallback(async () => {
    const request = ++stackRequest.current;
    const data = await apiFetch<{
      stacks: StackSummary[];
      totalDue: number;
      today: TodaySummary;
      libraryRevision: string | null;
    }>('/api/stacks');
    if (request !== stackRequest.current) return;
    setStackRevision(data.libraryRevision);
    setStacks(data.stacks);
    setTotalDue(data.totalDue);
    setToday(data.today);
    setStacksLoaded(true);
    // During study the answers change the numbers all the time: they load when the session ends.
    if (activeScreenRef.current !== 'study') prefetchStatsSoon();
  }, []);

  const inbox = useBatches(connecting ? undefined : status?.user?.id, async (revision) => {
    if (activeScreen === 'study' || stackRevision === undefined) return;
    if (stackRevision !== revision) await loadStacks();
  });
  const draftCount = inbox.batches.reduce((n, b) => n + b.count, 0);

  const navigateTo = useCallback(
    (screen: ScreenName, stackSlug: string | null = null, replace = false, back = false) => {
      const nextPath = buildRoutePath(screen, stackSlug);
      const currentFull = `${window.location.pathname}${window.location.search}`;
      savedScrollRef.current.set(currentFull, window.scrollY);
      navRef.current = { back, instant: false, scrollY: back ? savedScrollRef.current.get(nextPath) ?? 0 : 0 };
      if (currentFull !== nextPath) {
        if (replace) {
          window.history.replaceState(null, '', nextPath);
        } else {
          window.history.pushState(null, '', nextPath);
        }
      }
      if (screen !== 'study') setPracticeStart(false);
      setRoute(parseRoute(window.location.pathname,window.location.search));
    },
    [],
  );

  useEffect(() => {
    if ('scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
    const onPopState = (e: PopStateEvent) => {
      const nextFull = `${window.location.pathname}${window.location.search}`;
      const nextRoute = parseRoute(window.location.pathname, window.location.search);
      navRef.current = { back: true, instant: systemMovedPage(e), scrollY: savedScrollRef.current.get(nextFull) ?? 0 };
      if (nextRoute.screen !== 'study') setPracticeStart(false);
      setTokenPath(parseTokenFromPath());
      setRoute(nextRoute);
      // After a study session, the effect that watches for its end loads the stacks.
      if (nextRoute.screen === 'box' && activeScreenRef.current !== 'study') loadStacks().catch(() => {});
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [loadStacks]);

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
    toastTimerRef.current = window.setTimeout(hideToast, action ? 5000 : 2600);
  }, [hideToast]);
  // First drawn hidden, then shown: so its entry always plays.
  useEffect(() => (toast ? afterPaint(() => setToastVisible(true)) : undefined), [toast]);

  useEffect(() => {
    let remountRaf = 0;
    const apply = () => {
      // A newer server can send a theme that this copy of the app does not have yet.
      document.documentElement.dataset.surface = isOneOf(THEME_IDS, preferences.theme) ? preferences.theme : DEFAULT_USER_PREFERENCES.theme;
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

  // Counts during a study session: each answer changes them, but nobody needs them after each
  // answer. They load when the session is near its end (`soon`), or at most every 15 seconds.
  const answersTimer = useRef<number | null>(null);
  const refreshAfterAnswer = useCallback(
    (soon: boolean) => {
      if (answersTimer.current !== null && !soon) return;
      if (answersTimer.current !== null) window.clearTimeout(answersTimer.current);
      answersTimer.current = null;
      if (soon) {
        loadStacks().catch(() => {});
        return;
      }
      answersTimer.current = window.setTimeout(() => {
        answersTimer.current = null;
        loadStacks().catch(() => {});
      }, 15_000);
    },
    [loadStacks],
  );
  const wasStudying = useRef(false);
  useEffect(() => {
    if (activeScreen === 'study') {
      wasStudying.current = true;
      return;
    }
    if (!wasStudying.current) return;
    wasStudying.current = false;
    if (answersTimer.current !== null) window.clearTimeout(answersTimer.current);
    answersTimer.current = null;
    loadStacks().catch(() => {});
    prefetchStats();
  }, [activeScreen, loadStacks]);

  /** Send the answers that wait on this device, and say what happened to them. */
  const sendKeptAnswers = useCallback(async (userId: string) => {
    const { sent, refused } = await flushPendingReviews(userId);
    if (refused > 0) {
      showToast(`${count(refused, 'kept answer')} could not be saved: the card was deleted`, 'error');
    } else if (sent > 0) {
      showToast(`Synced ${count(sent, 'offline review')}`, 'success');
    }
    return sent;
  }, [showToast]);

  const loadAccount = useCallback(async () => {
    const data = await apiFetch<AuthStatus>('/api/auth/status');
    // A session can expire or be revoked while the app is closed.
    if (!data.user) forgetClips();
    setStatus(data);
    setUnreachable(false);
    if (data.user) {
      if (parseTokenFromPath()) {
        setTokenPath(null);
        window.history.replaceState(null, '', '/');
        setRoute({ screen: 'box', stackSlug: null });
      }
      setPreferences(data.user.preferences);
      if (connecting) return;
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
      await sendKeptAnswers(data.user.id);
      const admin = data.user.role === 'admin';
      const cache = settingsData();
      // What Settings needs loads after Today's stacks, tied to this session.
      const loadRest = async () => {
        if (cache !== settingsData()) return;
        void prefetchSettings(admin);
        void loadSpeechSettings(admin).catch(() => {});
        await Promise.all([
          apiFetch<{ passkeys: PasskeyItem[] }>('/api/auth/passkeys').then((pk) => {
            if (cache === settingsData()) setPasskeys(pk.passkeys);
          }),
          admin &&
            apiFetch<{ users: AdminUserItem[] }>('/api/admin/users').then((adm) => {
              if (cache === settingsData()) setAdminUsers(adm.users);
            }),
        ]);
      };
      try {
        await loadStacks();
      } catch (err) {
        // Say at once that the server does not answer: do not wait for the rest.
        void loadRest().catch(() => {});
        throw err;
      }
      await loadRest();
    }
  }, [connecting, loadStacks, sendKeptAnswers]);

  /** Load everything. Without an answer from the server, say so: that is not the same as signed out. */
  const openApp = useCallback(() => loadAccount().catch(() => setUnreachable(true)), [loadAccount]);
  useEffect(() => {
    void openApp();
  }, [openApp]);

  // The connection is back, or the app is on screen again: send what waits on this device.
  const waitingForServer = unreachable && !stacksLoaded;
  useEffect(() => {
    const onBack = () => {
      if (document.visibilityState === 'hidden') return;
      if (waitingForServer) return void openApp();
      if (connecting || !status?.user) return;
      if (getPendingReviewCount(status.user.id) === 0) {
        if (notifications.enabled && activeScreenRef.current !== 'study') loadStacks().catch(() => {});
        return;
      }
      void sendKeptAnswers(status.user.id).then((sent) => {
        if (sent > 0) loadStacks().catch(() => {});
      });
    };
    window.addEventListener('online', onBack);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      window.removeEventListener('online', onBack);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [connecting, loadStacks, notifications.enabled, openApp, sendKeptAnswers, status?.user, waitingForServer]);

  /** The server says that the session has ended: go to sign-in. Answers on this device wait there. */
  const handleSignedOut = useCallback(() => {
    stackRequest.current++;
    setStackRevision(undefined);
    setStacks([]);
    setStacksLoaded(false);
    setPasskeys([]);
    setAdminUsers([]);
    preferenceSave.current = null;
    forgetSettings();
    forgetStats();
    forgetClips();
    forgetBoard();
    setUnreachable(false);
    setStatus({ initialized: true, user: null });
  }, []);

  // Phones: the bottom tab bar, except where the screen has its own Back (study and Create).
  const showBottomBar = Boolean(status?.user) && !tokenPath && !connecting && activeScreen !== 'study' && activeScreen !== 'create' && activeScreen !== 'batch';
  // Keep bottom padding on `main` tied to the currently displayed screen so a scrolled page
  // (like Today) does not shrink by ~96px and jump upward while playing its exit animation.
  const spaceScreen = displayedScreen ?? activeScreen;
  const hasBottomBarSpace = Boolean(status?.user) && !tokenPath && !connecting && spaceScreen !== 'study' && spaceScreen !== 'create' && spaceScreen !== 'batch';
  useLayoutEffect(() => {
    document.body.classList.toggle('has-bottom-bar', hasBottomBarSpace);
    return () => document.body.classList.remove('has-bottom-bar');
  }, [hasBottomBarSpace]);

  function handleNavigate(next: ScreenName) {
    if (next === activeScreen && !route.stackSlug) {
      if (next === 'drafts') draftsChanged();
      return;
    }
    if (next === 'study' && totalCards === 0) {
      playClick(260, 0.02);
      showToast('Add cards first to start studying', 'info');
      return;
    }
    playClick(320, 0.024);
    if (next === 'box') draftsChanged();
    navigateTo(next, null);
  }

  function openNewStack() {
    playClick(320, 0.024);
    setNewStackOpen(true);
  }

  function openCreateForStack(stackSlug:string,returnScreen:ScreenName='box') {
    setCreateReturnTo({screen:returnScreen,stackSlug:returnScreen==='box'?null:stackSlug});
    navigateTo('create',stackSlug);
  }

  async function handleUpdatePreferences(patch: Partial<UserPreferences>) {
    if (patch.soundPack !== undefined) setSoundPack(patch.soundPack);
    setPreferences((current) => ({ ...current, ...patch }));
    if (patch.soundPack === undefined && patch.speechVoice === undefined) playClick(380, 0.024);

    // Keep rapid changes in order. Only the last reply can replace the optimistic choices.
    const cache = settingsData();
    const previous = preferenceSave.current ?? Promise.resolve(preferences);
    const save = previous.then(async (saved) => {
      if (cache !== settingsData()) return saved;
      try {
        const res = await apiFetch<{ preferences: UserPreferences }>('/api/me/preferences', {
          method: 'PATCH',
          body: JSON.stringify(patch),
        });
        return res.preferences;
      } catch {
        if (cache === settingsData()) showToast('Failed to save preference');
        return saved;
      }
    });
    preferenceSave.current = save;
    const saved = await save;
    if (preferenceSave.current !== save) return;
    preferenceSave.current = null;
    if (cache === settingsData()) setPreferences(saved);
  }

  /**
   * Sign out. Queued offline answers are sent first. If some cannot be sent,
   * nothing happens and their count is returned, so the user can choose;
   * `force` signs out anyway and drops them. Returns -1 when the server cannot
   * be reached: only the server can end the session, so the user stays signed in.
   */
  async function handleLogout(force = false): Promise<number> {
    if (!status?.user) return 0;
    const userId = status.user.id;
    await flushPendingReviews(userId);
    await saveBoard();
    const pending = getPendingReviewCount(userId) + Number(hasDraftEdits());
    if (pending > 0 && !force) return pending;
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        showToast('Could not sign out. Connect to the internet and try again.', 'error');
        return -1;
      }
    }
    preferenceSave.current = null;
    forgetSettings();
    forgetStats();
    forgetClips();
    clearPendingReviews(userId);
    forgetBoard();
    stackRequest.current++;
    setStackRevision(undefined);
    setStacks([]);
    setStacksLoaded(false);
    setTotalDue(0);
    setPasskeys([]);
    setAdminUsers([]);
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
            onReviewAll={() => {
              setPracticeStart(false);
              if (preferences.textToSpeech) unlockSpeechAudio(deviceVoiceOnly());
              handleNavigate('study');
            }}
            onPractice={() => {
              if (totalCards === 0) return;
              if (preferences.textToSpeech) unlockSpeechAudio(deviceVoiceOnly());
              playClick(320, 0.024);
              setPracticeStart(true);
              navigateTo('study');
            }}
            onAddCards={() => stacks[0] && openCreateForStack(stacks[0].slug)}
            onNewStack={openNewStack}
            onStudyStack={(id) => {
              const target = stacks.find((s) => s.id === id);
              if (!target) return;
              if (target.totalCards === 0) {
                openCreateForStack(target.slug);
                return;
              }
              setPracticeStart(false);
              if (preferences.textToSpeech) unlockSpeechAudio(deviceVoiceOnly());
              navigateTo('study', target.slug);
            }}
            onPracticeStack={(stk) => {
              if (preferences.textToSpeech) unlockSpeechAudio(deviceVoiceOnly());
              playClick(320, 0.024);
              setPracticeStart(true);
              navigateTo('study', stk.slug);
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
            userId={status.user.id}
            stackId={stk?.id ?? null}
            stackName={stk?.name ?? null}
            defaultRecall={preferences.defaultRecall}
            showIntervals={preferences.showIntervals}
            textToSpeech={preferences.textToSpeech}
            reducedMotion={reducedMotionActive}
            learnAheadMinutes={preferences.learnAheadMinutes}
            startInPractice={practiceStart}
            dueHere={stk ? stk.dueCount : totalDue}
            totalDue={totalDue}
            onStudyAll={() => navigateTo('study')}
            onDone={() => navigateTo('box', null, false, true)}
            onReviewed={refreshAfterAnswer}
            onSignedOut={handleSignedOut}
            onToast={showToast}
          />
        )}

        {screen === 'index' && stk && (
          <IndexScreen
            key={stk.id}
            stack={stk}
            libraryRevision={stackRevision}
            allStacks={stacks}
            onBack={() => navigateTo('box', null, false, true)}
            onAddCards={() => openCreateForStack(stk.slug, 'index')}
            onStudy={() => navigateTo('study', stk.slug)}
            onSlugChanged={(nextSlug) => navigateTo('index', nextSlug, true)}
            onChanged={loadStacks}
            onToast={showToast}
          />
        )}

        {screen === 'stats' && (
          <StatsScreen
            libraryRevision={stackRevision}
            onStudyStack={(id) => {
              const target = stacks.find((s) => s.id === id);
              if (!target) return;
              if (target.totalCards === 0) {
                openCreateForStack(target.slug);
                return;
              }
              navigateTo('study', target.slug);
            }}
          />
        )}

        {screen==='drafts' && <DraftsScreen {...inbox} stacks={stacks} onOpen={id=>navigateTo('batch',id)} toast={showToast}/>}
        {screen==='batch' && <ReviewBatch id={route.batchId} stacks={stacks} onBack={()=>navigateTo('drafts',null,false,true)} onDone={()=>navigateTo('drafts',null,true,true)} onCardAdded={loadStacks} onToast={showToast} onStackToast={updateStackToast}/>}
        {screen === 'create' && (
          <CreateScreen
            stacks={stacks}
            initialStackId={stk?.id ?? null}
            onBack={() => navigateTo(createReturnTo.screen, createReturnTo.stackSlug, false, true)}
            onStackToast={updateStackToast}
            onCardAdded={loadStacks}
            onToast={showToast}
          />
        )}

        {screen === 'settings' && (
          <SettingsScreen
            notifications={notifications}
            onRestore={loadStacks}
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

  if (waitingForServer) return <UnreachableScreen onRetry={openApp} />;

  if (!status) {
    return (
      <div className="min-h-dvh flex items-center justify-center text-sm" style={{ color: 'var(--ink-2)' }}>
        Loading reverb…
      </div>
    );
  }

  if (!status.user || tokenPath) {
    return <AuthScreen initialized={status.initialized} tokenPath={tokenPath} onAuthenticated={openApp} />;
  }

  if (connecting) {
    const request = new URLSearchParams(window.location.search).get(approving ? 'approval' : 'authorize') ?? '';
    if (approving) return <ApprovalScreen key={request} request={request} user={status.user} />;
    return <ConnectScreen key={request} request={request} user={status.user} />;
  }

  return (
    <div className="min-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom))] flex flex-col">
      <TopBar activeScreen={activeScreen} dueCount={totalDue} totalCards={totalCards} onNavigate={handleNavigate} draftCount={draftCount} />
      <BottomBar
        open={showBottomBar}
        instant={navRef.current.instant}
        activeScreen={activeScreen}
        dueCount={totalDue}
        totalCards={totalCards}
        onNavigate={handleNavigate}
        draftCount={draftCount}
      />

      <main className="flex-1 flex flex-col pt-3 sm:pt-0">
        {/* One page at a time: the old page leaves, then the new one comes in (components/ScreenStage.tsx). */}
        <ScreenStage
          screen={activeScreen}
          stack={matchedStack}
          back={navRef.current.back}
          instant={navRef.current.instant}
          restoreScrollY={navRef.current.scrollY}
          onDisplayScreenChange={setDisplayedScreen}
          render={renderScreen}
        />
      </main>

      <NewStackSheet open={newStackOpen} onClose={() => setNewStackOpen(false)} onCreated={loadStacks} onToast={showToast} />
      <StackSaveToast state={stackToast} />

      {/* Keep the live region mounted so screen readers hear new messages. */}
      {
        createPortal(
          <div
            role="status"
            aria-live="polite"
            className="toast-pill fixed left-1/2 -translate-x-1/2 z-[60] min-h-[34px] py-1.5 px-3 rounded-[10px] text-[13px] font-semibold shadow-lg inline-flex items-center gap-2 max-w-[90vw] text-center"
            data-state={toastVisible ? 'open' : 'closed'}
            style={
              !toast ? undefined : toast.tone === 'success'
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
            <span>{toast?.msg}</span>
            {toast?.action && (
              <button
                type="button"
                className="toast-act"
                tabIndex={toastVisible ? 0 : -1}
                onFocus={() => window.clearTimeout(toastTimerRef.current ?? undefined)}
                onBlur={() => { toastTimerRef.current = window.setTimeout(hideToast, 5000); }}
                onClick={() => {
                  const run = toast.action?.run;
                  openDialog()?.focus({ preventScroll: true });
                  hideToast();
                  run?.();
                }}
              >
                {toast.action.label}
              </button>
            )}
          </div>,
          document.body,
        )
      }
    </div>
  );
}
