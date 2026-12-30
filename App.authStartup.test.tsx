import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: vi.fn(() => { store.clear(); }),
    key: () => null,
    get length() { return store.size; },
  };
  const listeners: Array<(user: unknown) => Promise<void> | void> = [];
  const unsubscribers: Array<ReturnType<typeof vi.fn>> = [];
  const onAuthStateChanged = vi.fn((_auth: unknown, callback: (user: unknown) => void) => {
    listeners.push(callback);
    const unsubscribe = vi.fn();
    unsubscribers.push(unsubscribe);
    return unsubscribe;
  });
  const signOut = vi.fn();
  const getDoc = vi.fn();
  const snapshotCallbacks = new Map<string, (snapshot: any) => void>();
  const onSnapshot = vi.fn((ref: { __path?: string }, ...args: any[]) => {
    const callback = typeof args[0] === 'function' ? args[0] : args[1];
    snapshotCallbacks.set(ref.__path ?? '', callback);
    return vi.fn();
  });
  const notificationInspect = vi.fn(async () => ({ capability: 'supported' as const, permission: 'granted' as const, registration: 'not_registered' as const }));
  const notificationRefreshGranted = vi.fn(async () => ({ capability: 'supported' as const, permission: 'granted' as const, registration: 'registered' as const }));
  const foregroundUnsubscribers: Array<ReturnType<typeof vi.fn>> = [];
  const notificationSubscribeForeground = vi.fn(async (_uid: string, _arrive: (payload: unknown) => void) => {
    const unsubscribe = vi.fn();
    foregroundUnsubscribers.push(unsubscribe);
    return unsubscribe;
  });
  const notificationSubscribeOpen = vi.fn(async (_open: (payload: unknown) => void) => () => {});
  const notificationEnable = vi.fn(async () => ({ capability: 'supported' as const, permission: 'granted' as const, registration: 'registered' as const }));
  const releaseSignedOut = vi.fn(async () => {});
  const stopDevicePush = vi.fn(async () => {});
  const deleteUser = vi.fn();
  const unlinkBeforeDeletion = vi.fn();
  const checkAccountDeletion = vi.fn();
  const startReauth = vi.fn();
  const finishAccountDeletion = vi.fn(async () => {});
  const settingsProps: any[] = [];
  const renderedUsers: any[] = [];
  const renderedMapProps: any[] = [];
  const receiveAnalyticsConsentSnapshot = vi.fn();
  const reconcilePendingAnalyticsOptOut = vi.fn(async () => {});
  const captureClientException = vi.fn();
  const reload = vi.fn();
  const documentListeners = new Map<string, Set<() => void>>();
  const documentMock = {
    documentElement: {
      lang: 'en',
      classList: { add() {}, remove() {} },
    },
    addEventListener: (event: string, listener: () => void) => {
      const listenersForEvent = documentListeners.get(event) ?? new Set();
      listenersForEvent.add(listener);
      documentListeners.set(event, listenersForEvent);
    },
    removeEventListener: (event: string, listener: () => void) => {
      documentListeners.get(event)?.delete(listener);
    },
    visibilityState: 'visible',
  };
  (globalThis as any).localStorage = localStorage;
  (globalThis as any).window = {
    location: { hostname: 'localhost', search: '', hash: '', href: 'http://localhost/', reload },
    history: { replaceState() {}, pushState() {} },
    document: documentMock,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  (globalThis as any).document = documentMock;
  return {
    store,
    localStorage,
    listeners,
    unsubscribers,
    onAuthStateChanged,
    signOut,
    getDoc,
    snapshotCallbacks,
    onSnapshot,
    notificationInspect,
    notificationRefreshGranted,
    notificationSubscribeForeground,
    notificationSubscribeOpen,
    notificationEnable,
    releaseSignedOut,
    stopDevicePush,
    deleteUser,
    unlinkBeforeDeletion,
    checkAccountDeletion,
    startReauth,
    finishAccountDeletion,
    settingsProps,
    foregroundUnsubscribers,
    renderedUsers,
    renderedMapProps,
    receiveAnalyticsConsentSnapshot,
    reconcilePendingAnalyticsOptOut,
    captureClientException,
    reload,
    documentListeners,
  };
});

const versionGate = vi.hoisted(() => ({ required: false }));
vi.mock('./utils/appVersionGate', () => ({ isUpdateRequired: async () => versionGate.required }));
const ageRange = vi.hoisted(() => ({ mustAsk: false, ask: vi.fn(async (_onAsking?: () => void): Promise<string> => 'adult') }));
vi.mock('./utils/ageRange', () => ({ mustAskAgeRange: () => ageRange.mustAsk, askAgeRange: ageRange.ask }));
vi.mock('./firebaseConfig', () => ({
  auth: { name: 'auth' },
  db: { name: 'db' },
}));
vi.mock('./firebase', () => ({
  auth: { name: 'auth' },
  db: { name: 'db' },
}));
vi.mock('firebase/auth', () => ({
  onAuthStateChanged: harness.onAuthStateChanged,
  signOut: harness.signOut,
  sendPasswordResetEmail: vi.fn(),
  RecaptchaVerifier: class {},
}));
vi.mock('firebase/firestore', () => ({
  doc: vi.fn((_db: unknown, ...path: string[]) => ({ __path: path.join('/') })),
  getDoc: harness.getDoc,
  onSnapshot: harness.onSnapshot,
  updateDoc: vi.fn(async () => {}),
  deleteField: vi.fn(),
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  serverTimestamp: () => 'server-time',
  runTransaction: (_db: unknown, body: (tx: unknown) => Promise<unknown>) => body(storedPlace),
}));
const storedPlace = vi.hoisted(() => ({
  get: vi.fn(async (_ref: unknown) => ({ data: () => ({ lastGeohash: 'dr5ru7k' }) })),
  set: vi.fn(),
}));
vi.mock('firebase/functions', () => ({
  getFunctions: vi.fn(),
  httpsCallable: vi.fn(),
}));
vi.mock('firebase/app', () => ({ getApp: vi.fn() }));
vi.mock('./utils/errorReporting', () => ({
  captureClientException: harness.captureClientException,
}));
vi.mock('./utils/analyticsConsentSession', () => ({
  beginAnalyticsConsentSession: vi.fn(),
  receiveAnalyticsConsentSnapshot: harness.receiveAnalyticsConsentSnapshot,
  invalidateAnalyticsConsent: vi.fn(),
}));
vi.mock('./utils/analyticsConsentReconciliation', () => ({
  observePendingAnalyticsOptOut: vi.fn(() => () => {}),
  reconcilePendingAnalyticsOptOut: harness.reconcilePendingAnalyticsOptOut,
}));
vi.mock('./utils/geolocation', () => ({
  checkLocationPermission: vi.fn(async () => ({ status: 'granted', locationServicesEnabled: true })),
  requestLocationPermission: vi.fn(),
}));
vi.mock('./views/StreetParkingView', () => ({
  MapView: (props: { user: unknown }) => {
    harness.renderedUsers.push(props.user);
    harness.renderedMapProps.push(props);
    return null;
  },
}));
const messagesHarness = vi.hoisted(() => ({ renderedProps: [] as any[] }));
vi.mock('./views/MessagesView', () => ({
  MessagesView: (props: unknown) => {
    messagesHarness.renderedProps.push(props);
    return null;
  },
}));
vi.mock('./views/street-parking/useUnreadMessages', () => ({
  useUnreadMessages: vi.fn(() => 0),
}));
vi.mock('./utils/notificationRegistration', () => ({
  notificationRegistration: {
    inspect: harness.notificationInspect,
    refreshGranted: harness.notificationRefreshGranted,
    subscribeForeground: harness.notificationSubscribeForeground,
    subscribeOpen: harness.notificationSubscribeOpen,
    enable: harness.notificationEnable,
    releaseSignedOut: harness.releaseSignedOut,
    stopDevicePush: harness.stopDevicePush,
  },
}));
vi.mock('./database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteUser: harness.deleteUser,
  unlinkFcmTokenBeforeDeletion: harness.unlinkBeforeDeletion,
  checkAccountDeletion: harness.checkAccountDeletion,
  finishAccountDeletion: harness.finishAccountDeletion,
}));
vi.mock('./utils/phoneReauth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  startPhoneReauthentication: harness.startReauth,
}));
vi.mock('./views/CreateAccountView', () => ({ CreateAccountView: () => 'PHONE_NUMBER_SCREEN' }));
vi.mock('./views/SettingsView', () => ({
  SettingsView: (props: unknown) => {
    harness.settingsProps.push(props);
    return null;
  },
}));

import App from './App';
import { auth } from './firebaseConfig';
import { checkLocationPermission } from './utils/geolocation';
import { t } from './i18n';
import { AUTH_INITIAL_STATE_TIMEOUT_MS } from './utils/authBootstrap';
import { AGE_RANGE_SHEET_WAIT_MS, AGE_RANGE_WAIT_MS } from './hooks/useAgeRangeGate';
import { AppView } from './types';

const treeText = (renderer: TestRenderer.ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const hasLoading = (renderer: TestRenderer.ReactTestRenderer) => (
  renderer.root.findAll((node) => node.props?.['aria-label'] === 'Loading ParQueen').length > 0
);
const hasStartupError = (renderer: TestRenderer.ReactTestRenderer) => (
  renderer.root.findAll((node) => node.props?.role === 'alert').length > 0
);
const latestRenderedUser = () => harness.renderedUsers[harness.renderedUsers.length - 1];
const emitVisible = async () => {
  await act(async () => {
    for (const listener of harness.documentListeners.get('visibilitychange') ?? []) listener();
  });
};

const emitSnapshot = async (
  path: string,
  data: Record<string, unknown>,
  metadata = { fromCache: false, hasPendingWrites: false },
) => {
  const callback = harness.snapshotCallbacks.get(path);
  expect(callback, `snapshot listener for ${path}`).toBeTypeOf('function');
  await act(async () => {
    callback!({
      id: path.split('/')[1],
      exists: () => true,
      data: () => data,
      metadata,
    });
  });
};
const emitMissingSnapshot = async (
  path: string,
  metadata = { fromCache: false, hasPendingWrites: false },
) => {
  const callback = harness.snapshotCallbacks.get(path);
  expect(callback, `snapshot listener for ${path}`).toBeTypeOf('function');
  await act(async () => {
    callback!({
      id: path.split('/')[1],
      exists: () => false,
      data: () => ({}),
      metadata,
    });
  });
};

describe('auth startup watchdog', () => {
  beforeEach(() => {
    harness.store.clear();
    harness.listeners.length = 0;
    harness.unsubscribers.length = 0;
    harness.onAuthStateChanged.mockClear();
    harness.signOut.mockClear();
    harness.getDoc.mockReset();
    harness.snapshotCallbacks.clear();
    harness.onSnapshot.mockClear();
    harness.foregroundUnsubscribers.length = 0;
    harness.notificationInspect.mockReset().mockResolvedValue({ capability: 'supported', permission: 'granted', registration: 'not_registered' });
    harness.notificationRefreshGranted.mockReset().mockResolvedValue({ capability: 'supported', permission: 'granted', registration: 'registered' });
    harness.notificationSubscribeForeground.mockReset().mockImplementation(async () => {
      const unsubscribe = vi.fn();
      harness.foregroundUnsubscribers.push(unsubscribe);
      return unsubscribe;
    });
    harness.releaseSignedOut.mockClear();
    harness.notificationEnable.mockReset().mockResolvedValue({ capability: 'supported', permission: 'granted', registration: 'registered' });
    harness.renderedUsers.length = 0;
    harness.renderedMapProps.length = 0;
    harness.receiveAnalyticsConsentSnapshot.mockClear();
    harness.reconcilePendingAnalyticsOptOut.mockClear();
    harness.captureClientException.mockClear();
    harness.localStorage.clear.mockClear();
    harness.reload.mockClear();
    harness.documentListeners.clear();
    (window.location as any).hostname = 'localhost';
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a recoverable startup error when the first auth callback never arrives', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    expect(hasLoading(renderer!)).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTH_INITIAL_STATE_TIMEOUT_MS);
    });

    expect(hasLoading(renderer!)).toBe(false);
    expect(hasStartupError(renderer!)).toBe(true);
    expect(treeText(renderer!)).toContain('ParQueen couldn’t finish starting.');
    expect(treeText(renderer!)).toContain('Check your connection and try again.');
    expect(treeText(renderer!)).toContain('Try Again');
    expect(treeText(renderer!)).not.toContain('Get Started');
    expect(harness.signOut).not.toHaveBeenCalled();
    expect(harness.localStorage.clear).not.toHaveBeenCalled();
    expect(harness.getDoc).not.toHaveBeenCalled();
    expect(harness.onSnapshot).not.toHaveBeenCalled();
    expect(harness.captureClientException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'auth_initial_state_timeout' }),
      expect.objectContaining({
        component: 'App',
        route: 'auth_initial_state_timeout',
        timeoutMs: AUTH_INITIAL_STATE_TIMEOUT_MS,
      }),
    );
    const reported = JSON.stringify(harness.captureClientException.mock.calls[0]);
    expect(reported).not.toMatch(/phone|email|uid|token|apiKey|AIza/i);

    const retry = renderer!.root.findByProps({ children: 'Try Again' });
    await act(async () => {
      retry.props.onClick();
    });
    expect(harness.reload).toHaveBeenCalledTimes(1);
  });

  it('cancels the watchdog and shows onboarding when auth settles logged out', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });

    await act(async () => {
      await harness.listeners[0](null);
    });

    expect(hasStartupError(renderer!)).toBe(false);
    expect(hasLoading(renderer!)).toBe(false);
    expect(treeText(renderer!)).toContain('Get Started');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTH_INITIAL_STATE_TIMEOUT_MS);
    });

    expect(hasStartupError(renderer!)).toBe(false);
    expect(harness.captureClientException).not.toHaveBeenCalled();
    expect(treeText(renderer!)).toContain('Get Started');
  });

  // A revoked or expired session reaches App only as "no user": no Log out runs.
  it('releases push when auth reports no one, and not before auth has answered', async () => {
    await act(async () => { TestRenderer.create(<App />); });
    expect(harness.releaseSignedOut).not.toHaveBeenCalled();

    await act(async () => { await harness.listeners[0]({ uid: 'user-a', getIdTokenResult: vi.fn(async () => ({ claims: {} })) }); });
    expect(harness.releaseSignedOut).not.toHaveBeenCalled();

    await act(async () => { await harness.listeners[0](null); });
    expect(harness.releaseSignedOut).toHaveBeenCalledTimes(1);
  });

  it('lets a late auth callback replace the startup error with normal logged-out routing', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTH_INITIAL_STATE_TIMEOUT_MS);
    });
    expect(hasStartupError(renderer!)).toBe(true);

    await act(async () => {
      await harness.listeners[0](null);
    });

    expect(hasStartupError(renderer!)).toBe(false);
    expect(hasLoading(renderer!)).toBe(false);
    expect(treeText(renderer!)).toContain('Get Started');
    expect(harness.signOut).not.toHaveBeenCalled();
  });

  it('cancels the timer and unsubscribes on unmount', async () => {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    expect(harness.onAuthStateChanged).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer.unmount();
    });

    expect(harness.unsubscribers[0]).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTH_INITIAL_STATE_TIMEOUT_MS);
      await harness.listeners[0](null);
    });
    expect(harness.captureClientException).not.toHaveBeenCalled();
    expect(harness.signOut).not.toHaveBeenCalled();
    expect(harness.localStorage.clear).not.toHaveBeenCalled();
    expect(harness.getDoc).not.toHaveBeenCalled();
  });

  it('keeps notification lifecycle unresolved when account snapshots are unavailable', async () => {
    harness.getDoc.mockRejectedValue({ code: 'unavailable' });
    const authUser = (uid: string) => ({
      uid,
      getIdTokenResult: vi.fn(async () => ({ claims: {} })),
    });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });

    await act(async () => {
      await harness.listeners[0](authUser('user-a'));
    });
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      await harness.listeners[0](authUser('user-b'));
    });
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('does not seed the consumer notification lifecycle for an authenticated admin-domain user', async () => {
    (window.location as any).hostname = 'admin.parqueen.app';
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });

    await act(async () => {
      await harness.listeners[0]({
        uid: 'admin-user',
        getIdTokenResult: vi.fn(async () => ({ claims: { role: 'admin' } })),
      });
    });

    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();
    expect(harness.onSnapshot).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it.each([['on the map', true], ['on a screen before the map, which checks no permission', false]])(
    'cuts the stored area when location was turned off and the app opens %s', async (_name, hasProfile) => {
      storedPlace.set.mockClear();
      harness.localStorage.setItem('locationAccessChoice', 'granted');
      harness.getDoc.mockResolvedValue({ exists: () => hasProfile });
      const uid = `off-${hasProfile}`;
      Object.assign(auth, { currentUser: { uid } });
      vi.mocked(checkLocationPermission).mockResolvedValue({ status: 'denied', locationServicesEnabled: true } as never);
      let renderer: TestRenderer.ReactTestRenderer;
      await act(async () => { renderer = TestRenderer.create(<App />); });
      await act(async () => {
        await harness.listeners[0]({ uid, getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect(harness.renderedMapProps.length > 0).toBe(hasProfile);
      expect(storedPlace.set.mock.calls).toEqual([
        [{ __path: `userLocations/${uid}` }, { lastGeohash: 'd', lastGeohashUpdatedAt: 'server-time' }, { merge: true }],
      ]);
      expect(harness.localStorage.getItem('locationAccessChoice')).toBe('denied');

      await act(async () => { renderer!.unmount(); });
      delete (auth as { currentUser?: unknown }).currentUser;
      vi.mocked(checkLocationPermission).mockResolvedValue({ status: 'granted', locationServicesEnabled: true } as never);
    });

  it('waits for trusted explicit consent and keeps exactly one enabled foreground listener', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });

    await emitSnapshot('users/user-a', { displayName: 'Alex' });
    await emitSnapshot('users/user-a', { displayName: 'Alex Updated' });
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: true, hasPendingWrites: false },
    );
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: true, hasPendingWrites: true },
    );
    expect(latestRenderedUser().notificationPreferenceStatus).toBeUndefined();
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(latestRenderedUser().notificationPreferenceStatus).toBe('enabled');
    expect(harness.notificationRefreshGranted).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).toHaveBeenLastCalledWith('user-a', true);
    expect(harness.notificationSubscribeForeground).toHaveBeenCalledTimes(1);

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(harness.notificationRefreshGranted).toHaveBeenCalledTimes(1);
    expect(harness.notificationSubscribeForeground).toHaveBeenCalledTimes(1);

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: false },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(latestRenderedUser().notificationPreferenceStatus).toBe('disabled');
    expect(harness.foregroundUnsubscribers[0]).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).toHaveBeenLastCalledWith('user-a', false);
    expect(harness.notificationSubscribeForeground).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('returns enabled notification consent to unresolved when preferences disappear', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(harness.notificationSubscribeForeground).toHaveBeenCalledTimes(1);

    harness.notificationInspect.mockClear();
    harness.notificationRefreshGranted.mockClear();
    await emitMissingSnapshot('users/user-a/private/preferences');

    expect(latestRenderedUser().notificationPreferenceStatus).toBeUndefined();
    expect(harness.foregroundUnsubscribers[0]).toHaveBeenCalledTimes(1);
    expect(harness.notificationInspect).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('blocks a superseded enabled account from installing a late foreground listener', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    let resolveAccountA!: (value: {
      capability: 'supported';
      permission: 'granted';
      registration: 'registered';
    }) => void;
    harness.notificationRefreshGranted.mockImplementationOnce(() => new Promise(resolve => {
      resolveAccountA = resolve;
    }));
    const authUser = (uid: string) => ({
      uid,
      getIdTokenResult: vi.fn(async () => ({ claims: {} })),
    });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0](authUser('user-a'));
    });
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(harness.notificationRefreshGranted).toHaveBeenCalledWith('user-a', true);

    await act(async () => {
      await harness.listeners[0](authUser('user-b'));
    });
    expect(latestRenderedUser()).toEqual({ id: 'user-b' });
    await act(async () => {
      resolveAccountA({ capability: 'supported', permission: 'granted', registration: 'registered' });
      await Promise.resolve();
    });
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await emitSnapshot(
      'users/user-b/private/preferences',
      { notificationsEnabled: false },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(harness.notificationRefreshGranted).toHaveBeenLastCalledWith('user-b', false);
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('gates resume refresh by resolved preference state', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });

    harness.notificationInspect.mockClear();
    harness.notificationRefreshGranted.mockClear();
    await emitVisible();
    expect(harness.notificationInspect).not.toHaveBeenCalled();
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: false },
      { fromCache: false, hasPendingWrites: false },
    );
    harness.notificationInspect.mockClear();
    harness.notificationRefreshGranted.mockClear();
    await emitVisible();
    expect(harness.notificationInspect).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).toHaveBeenCalledWith('user-a', false);
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );
    harness.notificationInspect.mockClear();
    harness.notificationRefreshGranted.mockClear();
    harness.notificationSubscribeForeground.mockClear();
    await emitVisible();
    expect(harness.notificationInspect).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).toHaveBeenCalledWith('user-a', true);
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('drops a resume inspection after the authenticated account changes', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    const authUser = (uid: string) => ({
      uid,
      getIdTokenResult: vi.fn(async () => ({ claims: {} })),
    });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0](authUser('user-a'));
    });
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );

    let resolveInspection!: (value: {
      capability: 'supported';
      permission: 'granted';
      registration: 'not_registered';
    }) => void;
    harness.notificationInspect.mockImplementationOnce(() => new Promise(resolve => {
      resolveInspection = resolve;
    }));
    harness.notificationRefreshGranted.mockClear();
    await emitVisible();
    await act(async () => {
      await harness.listeners[0](authUser('user-b'));
    });
    await act(async () => {
      resolveInspection({ capability: 'supported', permission: 'granted', registration: 'not_registered' });
      await Promise.resolve();
    });

    expect(latestRenderedUser()).toEqual({ id: 'user-b' });
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalledWith('user-a', true);

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('keeps explicit Enable gesture-bound while automatic consent is unresolved', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    await import('./views/NotificationsSettingsView');
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      harness.renderedMapProps[harness.renderedMapProps.length - 1].setView(AppView.NOTIFICATIONS_SETTINGS);
      await Promise.resolve();
    });
    const enableButton = renderer!.root.findByProps({ 'data-notification-action': 'enable' });
    await act(async () => {
      enableButton.props.onClick();
    });
    expect(harness.notificationEnable).toHaveBeenCalledWith('user-a');
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: true },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(harness.notificationRefreshGranted).toHaveBeenCalledWith('user-a', true);
    expect(harness.notificationSubscribeForeground).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('rechecks unresolved preferences without attempting registration', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    harness.notificationInspect.mockResolvedValue({ capability: 'supported', permission: 'denied', registration: 'not_registered' } as any);
    await import('./views/NotificationsSettingsView');
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });
    await act(async () => {
      harness.renderedMapProps[harness.renderedMapProps.length - 1].setView(AppView.NOTIFICATIONS_SETTINGS);
      await Promise.resolve();
    });

    harness.notificationInspect.mockClear();
    const recheckButton = renderer!.root.findByProps({ 'data-notification-action': 'recheck' });
    await act(async () => {
      recheckButton.props.onClick();
    });

    expect(harness.notificationInspect).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).not.toHaveBeenCalled();
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('rechecks an opt-out without registering or installing a listener', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    harness.notificationRefreshGranted.mockResolvedValueOnce({ capability: 'supported', permission: 'denied', registration: 'not_registered' } as any);
    await import('./views/NotificationsSettingsView');
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationsEnabled: false },
      { fromCache: false, hasPendingWrites: false },
    );
    await act(async () => {
      harness.renderedMapProps[harness.renderedMapProps.length - 1].setView(AppView.NOTIFICATIONS_SETTINGS);
      await Promise.resolve();
    });

    harness.notificationInspect.mockClear();
    harness.notificationRefreshGranted.mockClear();
    const recheckButton = renderer!.root.findByProps({ 'data-notification-action': 'recheck' });
    await act(async () => {
      recheckButton.props.onClick();
    });

    expect(harness.notificationInspect).toHaveBeenCalledTimes(1);
    expect(harness.notificationRefreshGranted).toHaveBeenCalledWith('user-a', false);
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('preserves private opt-outs and radius authority through real App snapshot ordering', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    const authUser = {
      uid: 'user-a',
      getIdTokenResult: vi.fn(async () => ({ claims: {} })),
    };
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0](authUser);
    });

    await emitSnapshot('users/user-a', {
      displayName: 'Alex',
      notificationRadius: 5,
      notificationsEnabled: true,
      sharePreciseLocation: true,
    });
    expect(latestRenderedUser()).toMatchObject({ id: 'user-a', displayName: 'Alex' });
    expect(latestRenderedUser().notificationRadius).toBeUndefined();
    expect(latestRenderedUser().notificationsEnabled).toBeUndefined();
    expect(latestRenderedUser().sharePreciseLocation).toBeUndefined();

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationRadius: 2, notificationsEnabled: false, sharePreciseLocation: false },
      { fromCache: true, hasPendingWrites: false },
    );
    expect(latestRenderedUser()).toMatchObject({
      id: 'user-a',
      notificationRadius: 2,
      notificationsEnabled: false,
      sharePreciseLocation: false,
    });
    expect(harness.notificationRefreshGranted).toHaveBeenLastCalledWith('user-a', false);
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();
    const lifecycleCallsAfterOptOut = harness.notificationRefreshGranted.mock.calls.length;

    await emitSnapshot('users/user-a', {
      displayName: 'Alex Updated',
      notificationRadius: 5,
      notificationsEnabled: true,
      sharePreciseLocation: true,
    });
    await act(async () => {
      harness.snapshotCallbacks.get('users/user-a')!({
        id: 'user-a',
        exists: () => false,
        data: () => ({}),
        metadata: { fromCache: false, hasPendingWrites: false },
      });
    });
    expect(latestRenderedUser()).toMatchObject({
      id: 'user-a',
      notificationRadius: 2,
      notificationsEnabled: false,
      sharePreciseLocation: false,
    });
    await emitSnapshot('users/user-a', { displayName: 'Alex Final' });
    expect(latestRenderedUser()).toMatchObject({
      id: 'user-a',
      displayName: 'Alex Final',
      notificationRadius: 2,
      notificationsEnabled: false,
      sharePreciseLocation: false,
    });
    expect(harness.notificationRefreshGranted).toHaveBeenCalledTimes(lifecycleCallsAfterOptOut);

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationRadius: 5, notificationsEnabled: false, sharePreciseLocation: false },
      { fromCache: true, hasPendingWrites: true },
    );
    expect(latestRenderedUser().notificationRadius).toBe(2);

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationRadius: 2, notificationsEnabled: false, sharePreciseLocation: false },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(latestRenderedUser().notificationRadius).toBe(2);
    expect(harness.renderedUsers.some(user => user?.notificationRadius === 5)).toBe(false);

    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationRadius: 5, notificationsEnabled: false, sharePreciseLocation: false },
      { fromCache: true, hasPendingWrites: true },
    );
    expect(latestRenderedUser().notificationRadius).toBe(2);
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationRadius: 5, notificationsEnabled: false, sharePreciseLocation: false },
      { fromCache: false, hasPendingWrites: false },
    );
    expect(latestRenderedUser().notificationRadius).toBe(5);
    expect(harness.receiveAnalyticsConsentSnapshot).toHaveBeenCalledTimes(5);
    expect(harness.reconcilePendingAnalyticsOptOut).toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('isolates private preferences across accounts, stale callbacks, and logout', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    harness.getDoc.mockResolvedValue({ exists: () => true });
    const authUser = (uid: string) => ({
      uid,
      getIdTokenResult: vi.fn(async () => ({ claims: {} })),
    });
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0](authUser('user-a'));
    });
    await emitSnapshot('users/user-a', { displayName: 'Alex' });
    await emitSnapshot(
      'users/user-a/private/preferences',
      { notificationRadius: 2, notificationsEnabled: false, sharePreciseLocation: false },
      { fromCache: false, hasPendingWrites: false },
    );
    const staleProfileA = harness.snapshotCallbacks.get('users/user-a')!;
    const stalePreferencesA = harness.snapshotCallbacks.get('users/user-a/private/preferences')!;

    await act(async () => {
      await harness.listeners[0](authUser('user-b'));
    });
    expect(latestRenderedUser()).toEqual({ id: 'user-b' });

    await emitSnapshot(
      'users/user-b/private/preferences',
      { notificationRadius: 3, notificationsEnabled: true, sharePreciseLocation: true },
      { fromCache: true, hasPendingWrites: false },
    );
    expect(latestRenderedUser()).toMatchObject({
      id: 'user-b',
      notificationRadius: 3,
      notificationsEnabled: true,
      sharePreciseLocation: true,
    });
    await emitSnapshot('users/user-b', {
      displayName: 'Blair',
      notificationRadius: 1,
      notificationsEnabled: false,
      sharePreciseLocation: false,
    });
    expect(latestRenderedUser()).toMatchObject({
      id: 'user-b',
      displayName: 'Blair',
      notificationRadius: 3,
      notificationsEnabled: true,
      sharePreciseLocation: true,
    });

    await act(async () => {
      staleProfileA({
        id: 'user-a',
        exists: () => true,
        data: () => ({ displayName: 'Stale Alex' }),
        metadata: { fromCache: false, hasPendingWrites: false },
      });
      stalePreferencesA({
        id: 'preferences',
        exists: () => true,
        data: () => ({ notificationRadius: 5, notificationsEnabled: false, sharePreciseLocation: false }),
        metadata: { fromCache: false, hasPendingWrites: false },
      });
    });
    expect(latestRenderedUser()).toMatchObject({
      id: 'user-b',
      displayName: 'Blair',
      notificationRadius: 3,
      notificationsEnabled: true,
      sharePreciseLocation: true,
    });

    await act(async () => {
      await harness.listeners[0](null);
    });
    expect(harness.notificationSubscribeForeground).not.toHaveBeenCalled();

    await act(async () => {
      await harness.listeners[0](authUser('user-c'));
    });
    expect(latestRenderedUser()).toEqual({ id: 'user-c' });

    await act(async () => {
      renderer!.unmount();
    });
  });
});

describe('opening a chat from a Ping', () => {
  beforeEach(() => {
    harness.store.clear();
    harness.listeners.length = 0;
    harness.snapshotCallbacks.clear();
    harness.getDoc.mockReset().mockResolvedValue({ exists: () => true });
    harness.renderedMapProps.length = 0;
    messagesHarness.renderedProps.length = 0;
  });

  it('opens Messages for the counterpart without writing who or what to the console', async () => {
    harness.localStorage.setItem('locationAccessChoice', 'granted');
    const consoleSpies = (['log', 'info', 'debug', 'warn', 'error'] as const)
      .map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await harness.listeners[0]({
        uid: 'user-a',
        getIdTokenResult: vi.fn(async () => ({ claims: {} })),
      });
    });
    for (const spy of consoleSpies) spy.mockClear();

    // The exact shape SpotDetailsCard sends: counterpart uid, "<verb> by <display name>", Ping id.
    await act(async () => {
      harness.renderedMapProps[harness.renderedMapProps.length - 1]
        .onMessageUser('partner-uid-SYNTH-41', 'Spot pinged by SYNTH_NAME_Q9', 'ping-SYNTH-7');
      await import('./views/MessagesView');
      await Promise.resolve();
    });

    const opened = messagesHarness.renderedProps[messagesHarness.renderedProps.length - 1];
    expect(opened?.activeChatContext).toEqual({ userId: 'partner-uid-SYNTH-41', context: 'Spot pinged by SYNTH_NAME_Q9' });
    const written = consoleSpies.flatMap(spy => spy.mock.calls).map(args => args.map(String).join(' ')).join('\n');
    expect(written).not.toContain('partner-uid-SYNTH-41');
    expect(written).not.toContain('SYNTH_NAME_Q9');
    expect(written).not.toContain('ping-SYNTH-7');
    expect(written).not.toMatch(/Starting chat/);

    // Messages is in front: the map layer underneath is hidden from assistive tech.
    const hiddenMapLayers = () => renderer!.root.findAll(node => node.type === 'div' && node.props['aria-hidden'] === true).length;
    expect(hiddenMapLayers()).toBe(1);
    // Back returns to the map.
    const rendersBeforeBack = messagesHarness.renderedProps.length;
    await act(async () => {
      opened.onBack();
      await Promise.resolve();
    });
    expect(hiddenMapLayers()).toBe(0);
    expect(messagesHarness.renderedProps.length).toBe(rendersBeforeBack);

    for (const spy of consoleSpies) spy.mockRestore();
    await act(async () => {
      renderer!.unmount();
    });
  });
});

describe('account deletion after the phone code', () => {
  const click = async (renderer: TestRenderer.ReactTestRenderer, label: string) => {
    const button = renderer.root.findAll(node => node.type === 'button' && node.props.children === label);
    expect(button, label).toHaveLength(1);
    await act(async () => { await button[0].props.onClick(); });
  };

  // The first request is refused until the driver confirms the phone number again.
  const openCodeEntry = async () => {
    harness.deleteUser.mockRejectedValueOnce({ code: 'functions/failed-precondition' });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(<App />); });
    await act(async () => {
      await harness.listeners[0]({ uid: 'user-a', getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
    });
    await act(async () => {
      harness.renderedMapProps[harness.renderedMapProps.length - 1].setView(AppView.SETTINGS);
      await import('./views/SettingsView');
      await Promise.resolve();
    });
    await act(async () => { harness.settingsProps[harness.settingsProps.length - 1].onDeleteAccount(); });
    await click(renderer, t('settings.delete_account'));
    await click(renderer, t('settings.delete_reauth_send_code'));
    await act(async () => {
      renderer.root.findByProps({ autoComplete: 'one-time-code' }).props.onChange({ target: { value: '123456' } });
    });
    return renderer;
  };

  beforeEach(() => {
    harness.store.clear();
    harness.store.set('locationAccessChoice', 'granted');
    harness.listeners.length = 0;
    harness.getDoc.mockReset().mockResolvedValue({ exists: () => true });
    harness.signOut.mockClear();
    harness.settingsProps.length = 0;
    harness.renderedMapProps.length = 0;
    harness.finishAccountDeletion.mockClear();
    harness.localStorage.clear.mockClear();
    harness.deleteUser.mockReset();
    harness.unlinkBeforeDeletion.mockReset().mockResolvedValue(undefined);
    harness.checkAccountDeletion.mockReset().mockResolvedValue('not_started');
    harness.startReauth.mockReset().mockResolvedValue({ confirm: vi.fn(async () => {}) });
    Object.assign(auth, { currentUser: { uid: 'user-a', phoneNumber: '+15555550100' } });
  });

  afterEach(() => {
    delete (auth as { currentUser?: unknown }).currentUser;
  });

  it.each([
    ['partial', 'settings.delete_partial'],
    ['not_started', 'settings.delete_failed'],
    ['unknown', 'settings.delete_unknown'],
  ] as const)('reports a %s deletion instead of staying on Deleting', async (outcome, message) => {
    const renderer = await openCodeEntry();
    harness.deleteUser.mockRejectedValueOnce({ code: 'functions/internal' });
    harness.checkAccountDeletion.mockResolvedValue(outcome);

    await click(renderer, t('settings.delete_reauth_verify'));

    expect(harness.deleteUser).toHaveBeenCalledTimes(2);
    expect(treeText(renderer)).toContain(t(message));
    expect(treeText(renderer)).not.toContain(t('settings.delete_deleting'));
    await act(async () => { renderer.unmount(); });
  });

  it('lets someone under 18 delete from the age notice, and brings the notice back on Cancel', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(<App />); });
    await act(async () => {
      await harness.listeners[0]({ uid: 'user-a', getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
    });
    const dialogs = (title: string) => renderer.root.findAllByProps({ role: 'dialog', 'aria-label': t(title) }).length;
    const openDelete = () => act(async () => { renderer.root.findByProps({ 'data-age': 'delete' }).props.onClick(); });
    expect([dialogs('age.title') > 0, dialogs('settings.delete_confirm_title') > 0]).toEqual([true, false]);

    await openDelete();
    expect([dialogs('age.title') > 0, dialogs('settings.delete_confirm_title') > 0]).toEqual([false, true]);
    await click(renderer, t('settings.delete_cancel'));
    expect([dialogs('age.title') > 0, dialogs('settings.delete_confirm_title') > 0]).toEqual([true, false]);
    expect(harness.deleteUser).not.toHaveBeenCalled();

    harness.deleteUser.mockResolvedValueOnce(undefined);
    await openDelete();
    await click(renderer, t('settings.delete_account'));
    expect(harness.deleteUser).toHaveBeenCalledTimes(1);
    await act(async () => { renderer.unmount(); });
  });

  // The update screen lies on top of everything. A tap on it reached the hidden buttons, "Delete account" among them.
  it.each([false, true])('shows neither the age notice nor the deletion under the update screen (required: %s)', async required => {
    versionGate.required = required;
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => { renderer = TestRenderer.create(<App />); });
      await act(async () => {
        await harness.listeners[0]({ uid: 'user-a', getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
      });
      expect(renderer.root.findAllByProps({ role: 'alertdialog' }).length > 0).toBe(required);
      expect(renderer.root.findAllByProps({ 'data-age': 'delete' }).length > 0).toBe(!required);
    } finally {
      versionGate.required = false;
      await act(async () => { renderer.unmount(); });
    }
  });

  it('reports a failed push unlink, without requesting the deletion', async () => {
    const renderer = await openCodeEntry();
    harness.unlinkBeforeDeletion.mockRejectedValueOnce(new Error('offline'));

    await click(renderer, t('settings.delete_reauth_verify'));

    expect(harness.deleteUser).toHaveBeenCalledTimes(1);
    expect(treeText(renderer)).toContain(t('settings.delete_failed'));
    expect(treeText(renderer)).not.toContain(t('settings.delete_deleting'));
    await act(async () => { renderer.unmount(); });
  });

  it('finishes on Retry after a deletion that stopped partway', async () => {
    const renderer = await openCodeEntry();
    harness.deleteUser.mockRejectedValueOnce({ code: 'functions/internal' });
    harness.checkAccountDeletion.mockResolvedValue('partial');
    await click(renderer, t('settings.delete_reauth_verify'));

    harness.deleteUser.mockResolvedValueOnce(undefined);
    await click(renderer, t('settings.delete_retry'));

    expect(harness.deleteUser).toHaveBeenCalledTimes(3);
    expect(renderer.root.findAllByProps({ role: 'dialog', 'aria-label': t('settings.delete_confirm_title') })).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  // The connection dropped mid-request: nothing is claimed until the server answers.
  it('finishes on Check again when the lost request turns out to have completed', async () => {
    const renderer = await openCodeEntry();
    harness.deleteUser.mockRejectedValueOnce({ code: 'functions/unavailable' });
    harness.checkAccountDeletion.mockResolvedValueOnce('unknown').mockResolvedValueOnce('complete');
    await click(renderer, t('settings.delete_reauth_verify'));
    expect(treeText(renderer)).toContain(t('settings.delete_unknown'));
    harness.store.set('pq_messages_v1_user-a', '{}');

    await click(renderer, t('settings.delete_check_again'));

    expect(harness.finishAccountDeletion).toHaveBeenCalledTimes(1);
    expect(harness.localStorage.clear).toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ role: 'dialog', 'aria-label': t('settings.delete_confirm_title') })).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  it('shows no late failure once the session has ended', async () => {
    const renderer = await openCodeEntry();
    let fail!: (reason: unknown) => void;
    harness.deleteUser.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    // Not awaited: the request is still open when the session ends.
    await act(async () => {
      renderer.root.findAll(node => node.type === 'button' && node.props.children === t('settings.delete_reauth_verify'))[0].props.onClick();
    });

    await act(async () => { await harness.listeners[0](null); });
    await act(async () => { fail({ code: 'functions/internal' }); await Promise.resolve(); });

    // Unproven, so nothing is cleaned up and the signed-out screen is told nothing.
    expect(harness.finishAccountDeletion).not.toHaveBeenCalled();
    expect(treeText(renderer)).not.toContain(t('settings.delete_failed'));
    expect(treeText(renderer)).not.toContain(t('settings.delete_deleting'));
    await act(async () => { renderer.unmount(); });
  });
});

describe('Apple age range at start', () => {
  const start = async (answer: Promise<string>, mustAsk = true) => {
    ageRange.mustAsk = mustAsk;
    ageRange.ask.mockReset().mockReturnValue(answer);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(<App />); });
    return renderer;
  };
  const authSays = (user: { uid: string } | null) => act(async () => {
    await harness.listeners[0](user && { ...user, getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
  });
  const buttons = (renderer: TestRenderer.ReactTestRenderer) => renderer.root.findAllByType('button').map(button => button.props.children);
  const refusals = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root.findAll(node => node.type === 'div' && node.props.role === 'dialog' && node.props['aria-label'] === t('age.refused_title')).length;
  const press = (renderer: TestRenderer.ReactTestRenderer, action: string) =>
    act(async () => { await renderer.root.findByProps({ 'data-age-refused': action }).props.onClick(); });

  beforeEach(() => {
    harness.store.clear();
    harness.store.set('locationAccessChoice', 'granted');
    harness.listeners.length = 0;
    harness.getDoc.mockReset().mockResolvedValue({ exists: () => true });
    harness.signOut.mockReset().mockResolvedValue(undefined);
    harness.deleteUser.mockReset().mockResolvedValue(undefined);
    harness.renderedMapProps.length = 0;
    for (const call of [harness.stopDevicePush, harness.unlinkBeforeDeletion, harness.notificationInspect, harness.notificationRefreshGranted, harness.notificationSubscribeForeground]) call.mockClear();
    harness.foregroundUnsubscribers.length = 0;
    Object.assign(auth, { currentUser: { uid: 'user-a', phoneNumber: '+15555550100' } });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (auth as { currentUser?: unknown }).currentUser;
    ageRange.mustAsk = false;
    ageRange.ask.mockReset().mockResolvedValue('adult');
  });

  it('asks once per start, and not before the first screen is there', async () => {
    const renderer = await start(Promise.resolve('adult'));
    expect(hasLoading(renderer)).toBe(true);
    expect(ageRange.ask).not.toHaveBeenCalled();
    await authSays(null);
    expect(ageRange.ask).toHaveBeenCalledTimes(1);
    await authSays({ uid: 'user-a' });
    await authSays(null);
    expect(ageRange.ask).toHaveBeenCalledTimes(1);
    await act(async () => { renderer.unmount(); });
  });

  // Nothing to use and nothing to press, whoever signs in or out meanwhile.
  const held = (renderer: TestRenderer.ReactTestRenderer) => (
    { loading: hasLoading(renderer), maps: harness.renderedMapProps.length, buttons: buttons(renderer), refusals: refusals(renderer) });
  const HELD = { loading: true, maps: 0, buttons: [], refusals: 0 };

  it('opens no ordinary screen before the answer, also when the account changes meanwhile', async () => {
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    for (const user of [null, { uid: 'user-a' }, null, { uid: 'user-b' }]) {
      await authSays(user);
      expect(held(renderer)).toEqual(HELD);
    }
    await act(async () => { answer('adult'); });
    expect(hasLoading(renderer)).toBe(false);
    expect(harness.renderedMapProps.length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ 'data-age': 'confirm' })).toHaveLength(1);
    expect(ageRange.ask).toHaveBeenCalledTimes(1);
    await act(async () => { renderer.unmount(); });
  });

  it('waits a limited time, and an answer that comes later still counts', async () => {
    vi.useFakeTimers();
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    await authSays({ uid: 'user-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_WAIT_MS - 1); });
    expect(held(renderer)).toEqual(HELD);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(hasLoading(renderer)).toBe(false);
    expect(harness.renderedMapProps.length).toBeGreaterThan(0);

    const maps = harness.renderedMapProps.length;
    await act(async () => { answer('under18'); });
    expect([refusals(renderer), buttons(renderer)]).toEqual([1, [t('age.logout'), t('settings.delete_account')]]);
    expect(harness.renderedMapProps).toHaveLength(maps);
    await act(async () => { renderer.unmount(); });
  });

  it('gives somebody who reads Apple’s sheet a minute, and starts nothing behind it', async () => {
    vi.useFakeTimers();
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    await authSays({ uid: 'user-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_WAIT_MS - 1); });
    await act(async () => { ageRange.ask.mock.calls[0][0]!(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_SHEET_WAIT_MS - 1); });
    expect(held(renderer)).toEqual(HELD);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(harness.renderedMapProps.length).toBeGreaterThan(0);
    await act(async () => { answer('under18'); });
    expect(refusals(renderer)).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_SHEET_WAIT_MS); });
    expect(refusals(renderer)).toBe(1);
    await act(async () => { renderer.unmount(); });
  });

  it.each([
    ['asks once more when the network is back, and then refuses', false, 'under18', 2, 1],
    ['asks once more when the network is back, and then goes on', false, 'adult', 2, 0],
    ['asks only once when there was a network', true, 'under18', 1, 0],
  ] as const)('after a start without an answer: %s', async (_name, onLine, later, questions, refused) => {
    vi.stubGlobal('navigator', { ...globalThis.navigator, onLine });
    const online: Array<() => void> = [];
    const listen = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
      if (type === 'online') online.push(listener as () => void);
    });
    const renderer = await start(Promise.resolve('unavailable'));
    await authSays({ uid: 'user-a' });
    expect(harness.renderedMapProps.length).toBeGreaterThan(0);
    ageRange.ask.mockResolvedValue(later);
    vi.stubGlobal('navigator', { ...globalThis.navigator, onLine: true });
    await act(async () => { online.forEach(back => back()); });
    expect([ageRange.ask.mock.calls.length, refusals(renderer)]).toEqual([questions, refused]);
    await act(async () => { renderer.unmount(); });
    listen.mockRestore();
    vi.unstubAllGlobals();
  });

  // The screens were open already: a slow check, or a start without a network. Apple's sheet must not open over them.
  it.each([
    ['the check took longer than the wait', true],
    ['the network came back', false],
  ] as const)('takes the screens away again before a sheet that comes late: %s', async (_name, onLine) => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { ...globalThis.navigator, onLine });
    const online: Array<() => void> = [];
    const listen = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
      if (type === 'online') online.push(listener as () => void);
    });
    let answer!: (given: string) => void;
    const late = new Promise<string>(resolve => { answer = resolve; });
    const renderer = await start(onLine ? late : Promise.resolve('unavailable'));
    await authSays({ uid: 'user-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_WAIT_MS); });
    expect([hasLoading(renderer), renderer.root.findAllByProps({ 'data-age': 'confirm' }).length]).toEqual([false, 1]);
    if (!onLine) {
      ageRange.ask.mockReturnValue(late);
      vi.stubGlobal('navigator', { ...globalThis.navigator, onLine: true });
      await act(async () => { online.forEach(back => back()); });
    }

    await act(async () => { ageRange.ask.mock.calls.at(-1)![0]!(); });
    const maps = harness.renderedMapProps.length;
    // Nor does another account on the phone get past it.
    for (const user of [{ uid: 'user-a' }, null, { uid: 'user-b' }]) {
      if (user?.uid !== 'user-a') await authSays(user);
      expect(held(renderer)).toEqual({ ...HELD, maps });
    }
    await act(async () => { answer('under18'); });
    expect([refusals(renderer), buttons(renderer)]).toEqual([1, [t('age.logout'), t('settings.delete_account')]]);
    expect([harness.renderedMapProps.length, ageRange.ask.mock.calls.length]).toEqual([maps, onLine ? 1 : 2]);
    await act(async () => { renderer.unmount(); });
    listen.mockRestore();
    vi.unstubAllGlobals();
  });

  it('is not undone by the end of the wait once somebody is refused', async () => {
    vi.useFakeTimers();
    const renderer = await start(Promise.resolve('under18'));
    await authSays({ uid: 'user-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_WAIT_MS * 2); });
    expect([refusals(renderer), harness.renderedMapProps.length]).toEqual([1, 0]);
    await act(async () => { renderer.unmount(); });
  });

  it('holds back nothing where there is no question: web, Android, and an iPhone that was asked before', async () => {
    const renderer = await start(new Promise(() => {}), false);
    await authSays({ uid: 'user-a' });
    expect(harness.renderedMapProps.length).toBeGreaterThan(0);
    expect(ageRange.ask).not.toHaveBeenCalled();
    await act(async () => { renderer.unmount(); });
  });

  it.each([[false, 1], [true, 0]] as const)('keeps a tapped notification until the answer (refused: %s)', async (refused, opened) => {
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    await authSays({ uid: 'user-a' });
    const tap = harness.notificationSubscribeOpen.mock.calls.at(-1)![0];
    await act(async () => { tap({ data: { spotId: 'spot-1' } }); });
    expect(held(renderer)).toEqual(HELD);
    await act(async () => { answer(refused ? 'under18' : 'adult'); });
    expect(harness.renderedMapProps.filter(props => props.pendingSpotId === 'spot-1').length > 0 ? 1 : 0).toBe(opened);
    expect(refusals(renderer)).toBe(refused ? 1 : 0);
    await act(async () => { renderer.unmount(); });
  });

  const alertsOn = async () => {
    await emitSnapshot('users/user-a', { displayName: 'Alex' });
    await emitSnapshot('users/user-a/private/preferences', { notificationsEnabled: true });
  };
  const appResumes = () => act(async () => { harness.documentListeners.get('visibilitychange')!.forEach(resume => resume()); });
  /** What this phone did about pushes: signed up for them, stopped them, took itself off which account's list. */
  const pushes = () => ({
    signedUp: harness.notificationRefreshGranted.mock.calls.length > 0,
    stopped: harness.stopDevicePush.mock.calls.length > 0,
    unlinked: [...new Set(harness.unlinkBeforeDeletion.mock.calls.map(([uid]) => uid))],
  });

  it.each([
    ['adult', { signedUp: true, stopped: false, unlinked: [] }],
    ['declined', { signedUp: true, stopped: false, unlinked: [] }],
    ['under18', { signedUp: false, stopped: true, unlinked: ['user-a'] }],
  ] as const)('signs the phone up for pushes only after the answer (%s)', async (given, expected) => {
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    await authSays({ uid: 'user-a' });
    await alertsOn();
    await appResumes();
    expect(pushes()).toEqual({ signedUp: false, stopped: false, unlinked: [] });
    await act(async () => { answer(given); });
    await appResumes();
    expect(pushes()).toEqual(expected);
    await act(async () => { renderer.unmount(); });
  });

  it('leaves the pushes alone where there is no question', async () => {
    const renderer = await start(new Promise(() => {}), false);
    await authSays({ uid: 'user-a' });
    await alertsOn();
    expect(pushes()).toEqual({ signedUp: true, stopped: false, unlinked: [] });
    await act(async () => { renderer.unmount(); });
  });

  it('stops the pushes of a session that was open already when the refusal came late', async () => {
    vi.useFakeTimers();
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    await authSays({ uid: 'user-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_WAIT_MS); });
    await alertsOn();
    expect(pushes()).toEqual({ signedUp: true, stopped: false, unlinked: [] });

    await act(async () => { answer('under18'); });
    expect(pushes()).toEqual({ signedUp: true, stopped: true, unlinked: ['user-a'] });
    expect(harness.foregroundUnsubscribers.at(-1)).toHaveBeenCalled();
    harness.notificationRefreshGranted.mockClear();
    harness.notificationInspect.mockClear();
    await alertsOn();
    await appResumes();
    expect([harness.notificationRefreshGranted.mock.calls, harness.notificationInspect.mock.calls]).toEqual([[], []]);
    await act(async () => { renderer.unmount(); });
  });

  it('takes no account off the list when nobody is signed in', async () => {
    const renderer = await start(Promise.resolve('under18'));
    Object.assign(auth, { currentUser: null });
    await authSays(null);
    expect(pushes()).toEqual({ signedUp: false, stopped: true, unlinked: [] });
    await act(async () => { renderer.unmount(); });
  });

  it('shows a refused person no message that arrives while the app is open', async () => {
    vi.useFakeTimers();
    let answer!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { answer = resolve; }));
    await authSays({ uid: 'user-a' });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGE_RANGE_WAIT_MS); });
    await alertsOn();
    const arrive = harness.notificationSubscribeForeground.mock.calls.at(-1)![1];
    await act(async () => { answer('under18'); }); // the message is on its way already
    await act(async () => { arrive({ data: { spotId: 'spot-1', title: 'A spot opened', body: 'Nearby' } }); });
    expect([refusals(renderer), buttons(renderer)]).toEqual([1, [t('age.logout'), t('settings.delete_account')]]);
    await act(async () => { renderer.unmount(); });
  });

  it('leaves a refused person who is signed out nothing to go on with, for the whole session', async () => {
    harness.store.set('hasSeenOnboarding', '1'); // the phone-number screen would come first
    let refuse!: (given: string) => void;
    const renderer = await start(new Promise(resolve => { refuse = resolve; }));
    await authSays(null);
    await act(async () => { await import('./views/CreateAccountView'); await Promise.resolve(); });
    expect(treeText(renderer)).not.toContain('PHONE_NUMBER_SCREEN');

    await act(async () => { refuse('under18'); });
    for (let round = 0; round < 2; round++) {
      expect([refusals(renderer), buttons(renderer)]).toEqual([1, []]);
      expect(treeText(renderer)).not.toContain('PHONE_NUMBER_SCREEN');
      await authSays(null);
    }
    await act(async () => { renderer.unmount(); });
  });

  it('lets a refused person who is signed in only log out or delete the account', async () => {
    const renderer = await start(Promise.resolve('under18'));
    await authSays({ uid: 'user-a' });
    const choices = [t('age.logout'), t('settings.delete_account')];
    expect([refusals(renderer), buttons(renderer)]).toEqual([1, choices]);
    expect(renderer.root.findAllByProps({ 'data-age': 'confirm' })).toEqual([]);

    // Cancelling the deletion leads back here and nowhere else.
    await press(renderer, 'delete');
    expect([refusals(renderer), buttons(renderer)]).toEqual([0, [t('settings.delete_cancel'), t('settings.delete_account')]]);
    await act(async () => { renderer.root.findAllByType('button')[0].props.onClick(); });
    expect([refusals(renderer), buttons(renderer)]).toEqual([1, choices]);

    await press(renderer, 'logout');
    expect(harness.signOut).toHaveBeenCalledTimes(1);
    Object.assign(auth, { currentUser: null });
    await authSays(null);
    expect([refusals(renderer), buttons(renderer)]).toEqual([1, []]);
    await act(async () => { renderer.unmount(); });
  });

  it('deletes the account of a refused person', async () => {
    const renderer = await start(Promise.resolve('under18'));
    await authSays({ uid: 'user-a' });
    await press(renderer, 'delete');
    await act(async () => { await renderer.root.findAllByType('button')[1].props.onClick(); });
    expect(harness.deleteUser).toHaveBeenCalledWith('user-a');
    await act(async () => { renderer.unmount(); });
  });
});

// Deletion is for the account that asked for it, whoever is signed in by the time each step runs.
describe('account deletion stays with the original account', () => {
  const driverA = { uid: 'user-a', phoneNumber: '+15555550100' };
  const driverB = { uid: 'user-b', phoneNumber: '+15555550199' };
  const sheet = (renderer: TestRenderer.ReactTestRenderer) => (
    renderer.root.findAllByProps({ role: 'dialog', 'aria-label': t('settings.delete_confirm_title') })
  );
  const press = async (renderer: TestRenderer.ReactTestRenderer, label: string) => {
    const button = renderer.root.findAll(node => node.type === 'button' && node.props.children === label);
    expect(button, label).toHaveLength(1);
    // Not awaited: some steps are left open while the session changes under them.
    await act(async () => { void button[0].props.onClick(); });
  };
  const held = () => {
    let settle!: { resolve: (value?: unknown) => void; reject: (reason: unknown) => void };
    const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    return { promise, ...settle };
  };
  const settle = async (work: () => void) => { await act(async () => { work(); await new Promise(r => setTimeout(r, 0)); }); };
  // Another account takes over the session. `notified` is false while the app has not heard of it yet.
  const switchToB = async (notified = true) => {
    Object.assign(auth, { currentUser: driverB });
    if (notified) {
      await act(async () => {
        await harness.listeners[0]({ uid: 'user-b', getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
      });
    }
  };
  const openSheet = async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(<App />); });
    await act(async () => {
      await harness.listeners[0]({ uid: 'user-a', getIdTokenResult: vi.fn(async () => ({ claims: {} })) });
    });
    await act(async () => {
      harness.renderedMapProps[harness.renderedMapProps.length - 1].setView(AppView.SETTINGS);
      await import('./views/SettingsView');
      await Promise.resolve();
    });
    await act(async () => { harness.settingsProps[harness.settingsProps.length - 1].onDeleteAccount(); });
    return renderer;
  };
  const openPhoneStep = async () => {
    harness.deleteUser.mockRejectedValueOnce({ code: 'functions/failed-precondition' });
    const renderer = await openSheet();
    await press(renderer, t('settings.delete_account'));
    return renderer;
  };
  const openCodeStep = async () => {
    const renderer = await openPhoneStep();
    await press(renderer, t('settings.delete_reauth_send_code'));
    await act(async () => {
      renderer.root.findByProps({ autoComplete: 'one-time-code' }).props.onChange({ target: { value: '123456' } });
    });
    return renderer;
  };
  // What driver B has on this phone.
  const keepsB = () => {
    expect(harness.localStorage.clear).not.toHaveBeenCalled();
    expect(harness.store.get('pq_saved_spot')).toBe('driver-b');
    expect(harness.signOut).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    harness.store.clear();
    harness.store.set('locationAccessChoice', 'granted');
    harness.listeners.length = 0;
    harness.getDoc.mockReset().mockResolvedValue({ exists: () => true });
    harness.settingsProps.length = 0;
    harness.renderedMapProps.length = 0;
    harness.signOut.mockClear();
    harness.localStorage.clear.mockClear();
    harness.finishAccountDeletion.mockReset().mockResolvedValue(undefined);
    harness.deleteUser.mockReset().mockResolvedValue(undefined);
    harness.unlinkBeforeDeletion.mockReset().mockResolvedValue(undefined);
    harness.checkAccountDeletion.mockReset().mockResolvedValue('not_started');
    harness.startReauth.mockReset().mockResolvedValue({ confirm: vi.fn(async () => {}) });
    Object.assign(auth, { currentUser: driverA });
  });

  afterEach(() => {
    delete (auth as { currentUser?: unknown }).currentUser;
  });

  it.each([[true], [false]])('does not delete the account that signed in over the confirmation (heard: %s)', async (heard) => {
    const renderer = await openSheet();
    await switchToB(heard);
    if (sheet(renderer).length) await press(renderer, t('settings.delete_account'));

    expect(harness.unlinkBeforeDeletion).not.toHaveBeenCalled();
    expect(harness.deleteUser).not.toHaveBeenCalled();
    expect(sheet(renderer)).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  it('asks the server to delete the account it was asked for, by name', async () => {
    const renderer = await openSheet();
    await press(renderer, t('settings.delete_account'));
    await settle(() => {});

    expect(harness.unlinkBeforeDeletion).toHaveBeenCalledWith('user-a');
    expect(harness.deleteUser).toHaveBeenCalledWith('user-a');
    await act(async () => { renderer.unmount(); });
  });

  it.each([[true], [false]])('requests no deletion once the session changes during push removal (heard: %s)', async (heard) => {
    const unlink = held();
    harness.unlinkBeforeDeletion.mockReturnValueOnce(unlink.promise);
    const renderer = await openSheet();
    await press(renderer, t('settings.delete_account'));
    await switchToB(heard);
    harness.store.set('pq_saved_spot', 'driver-b');
    harness.deleteUser.mockRejectedValue(new Error('deletion_account_not_signed_in'));
    await settle(() => unlink.resolve());

    for (const [uid] of harness.deleteUser.mock.calls) expect(uid).toBe('user-a');
    expect(sheet(renderer)).toHaveLength(0);
    keepsB();
    await act(async () => { renderer.unmount(); });
  });

  it('does not text a code to the account that signed in over the phone step', async () => {
    const renderer = await openPhoneStep();
    await switchToB(false);
    await press(renderer, t('settings.delete_reauth_send_code'));

    expect(harness.startReauth).not.toHaveBeenCalled();
    expect(sheet(renderer)).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  it('leaves the new account alone when the session changes after the code was accepted', async () => {
    const unlink = held();
    const renderer = await openCodeStep();
    harness.unlinkBeforeDeletion.mockReturnValueOnce(unlink.promise);
    await press(renderer, t('settings.delete_reauth_verify'));
    await switchToB(false);
    harness.store.set('pq_saved_spot', 'driver-b');
    harness.deleteUser.mockRejectedValue(new Error('deletion_account_not_signed_in'));
    await settle(() => unlink.resolve());

    for (const [uid] of harness.deleteUser.mock.calls) expect(uid).toBe('user-a');
    expect(sheet(renderer)).toHaveLength(0);
    keepsB();
    await act(async () => { renderer.unmount(); });
  });

  it.each([[true], [false]])('does not retry a stopped deletion on another account (heard: %s)', async (heard) => {
    harness.deleteUser.mockRejectedValueOnce({ code: 'functions/internal' });
    harness.checkAccountDeletion.mockResolvedValue('partial');
    const renderer = await openSheet();
    await press(renderer, t('settings.delete_account'));
    await settle(() => {});
    await switchToB(heard);
    if (sheet(renderer).length) await press(renderer, t('settings.delete_retry'));

    expect(harness.deleteUser).toHaveBeenCalledTimes(1);
    expect(sheet(renderer)).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });

  it.each([[true], [false]])('keeps the new account\'s phone data when the old deletion succeeds late (heard: %s)', async (heard) => {
    const request = held();
    harness.deleteUser.mockReturnValueOnce(request.promise);
    const renderer = await openSheet();
    await press(renderer, t('settings.delete_account'));
    await switchToB(heard);
    harness.store.set('pq_saved_spot', 'driver-b');
    await settle(() => request.resolve());

    expect(sheet(renderer)).toHaveLength(0);
    keepsB();
    await act(async () => { renderer.unmount(); });
  });

  it.each([['complete'], ['not_started'], ['unknown']] as const)(
    'checks the original account, and shows the new one nothing, when the answer is %s',
    async (outcome) => {
      const request = held();
      harness.deleteUser.mockReturnValueOnce(request.promise);
      harness.checkAccountDeletion.mockResolvedValue(outcome);
      const renderer = await openSheet();
      await press(renderer, t('settings.delete_account'));
      await switchToB();
      harness.store.set('pq_saved_spot', 'driver-b');
      await settle(() => request.reject({ code: 'functions/unavailable' }));

      expect(harness.checkAccountDeletion).toHaveBeenCalledWith(driverA);
      expect(sheet(renderer)).toHaveLength(0);
      if (outcome === 'complete') expect(harness.finishAccountDeletion).toHaveBeenCalledWith('user-a');
      keepsB();
      await act(async () => { renderer.unmount(); });
    },
  );

  // The server removed the account, the answer was lost and Firebase signed the phone out by itself.
  it('cleans up a deletion proven complete after its own session ended', async () => {
    const request = held();
    const renderer = await openCodeStep();
    harness.deleteUser.mockReturnValueOnce(request.promise);
    harness.checkAccountDeletion.mockResolvedValue('complete');
    await press(renderer, t('settings.delete_reauth_verify'));
    Object.assign(auth, { currentUser: null });
    await act(async () => { await harness.listeners[0](null); });
    harness.store.set('pq_saved_spot', 'driver-a');
    await settle(() => request.reject({ code: 'functions/internal' }));

    expect(harness.checkAccountDeletion).toHaveBeenCalledWith(driverA);
    expect(harness.finishAccountDeletion).toHaveBeenCalledWith('user-a');
    expect(harness.localStorage.clear).toHaveBeenCalled();
    expect(sheet(renderer)).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });
});

