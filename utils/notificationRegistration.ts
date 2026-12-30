import { Capacitor } from '@capacitor/core';
import { registerPushDevice } from './pushDevice';
import { resetNativePushToken, setAndroidPushMuted } from './nativeBridge';
import { PushNotifications } from '@capacitor/push-notifications';
import { doc, setDoc } from 'firebase/firestore';
import { deleteToken, getToken, onMessage, type MessagePayload, type Messaging } from 'firebase/messaging';
import { db, getFCM } from '../firebaseConfig';
import { createNativeNotificationRegistrationService, type NativePushPlugin } from './notificationNative';
import { registerLogoutCleanup } from './deviceStatePolicy';
import { createPushRelease } from './pushRelease';
import { FCM_OWNER_UID_KEY, FCM_OWNER_VERSION, FCM_OWNER_VERSION_KEY } from './notificationOwnership';
import {
  readNotificationPlatformEnv,
  resolveNotificationPath,
  type NotificationPath,
  type NotificationPlatformEnv,
} from './notificationPlatform';

export type NotificationCapability =
  | 'supported'
  | 'ios_install_required'
  | 'ios_native_unavailable'
  | 'unsupported';
export type NotificationPermissionState = NotificationPermission | 'unavailable';
export type NotificationRegistrationState = 'not_registered' | 'registered' | 'failed';

export interface NotificationRuntimeState {
  capability: NotificationCapability;
  permission: NotificationPermissionState;
  registration: NotificationRegistrationState;
}

export interface NotificationPlatformInput {
  notificationAvailable: boolean;
  serviceWorkerAvailable: boolean;
  pushManagerAvailable: boolean;
  standalone: boolean;
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
}

export interface NotificationRegistrationDependencies {
  getPlatform: () => NotificationCapability;
  getPermission: () => NotificationPermissionState;
  requestPermission: () => Promise<NotificationPermission>;
  getMessaging: () => Promise<unknown | null>;
  getToken: (messaging: unknown, options?: { vapidKey: string }) => Promise<string>;
  deleteToken: (messaging: unknown) => Promise<boolean>;
  /** Drops this browser's push subscription, with no network. */
  unsubscribe?: () => Promise<unknown>;
  writePreferences: (uid: string, values: { fcmToken: string; notificationsEnabled?: true }) => Promise<void>;
  getLocal: (key: string) => string | null;
  setLocal: (key: string, value: string) => void;
  onMessage: (messaging: unknown, handler: (payload: unknown) => void) => () => void;
  vapidKey?: string;
}

export { FCM_OWNER_UID_KEY, FCM_OWNER_VERSION, FCM_OWNER_VERSION_KEY } from './notificationOwnership';

export const writeNotificationPreferences = async (
  uid: string,
  values: { fcmToken: string; notificationsEnabled?: true },
) => {
  await setDoc(doc(db, 'users', uid, 'private', 'preferences'), values, { merge: true });
  // Also list this phone on the account. The token saved above still delivers if this fails.
  const platform = Capacitor.getPlatform();
  void registerPushDevice(uid, values.fcmToken, platform === 'android' || platform === 'ios' ? platform : 'web')
    .catch(() => {});
};

export function detectNotificationPlatform(input: NotificationPlatformInput): NotificationCapability {
  const iosDevice = /iPad|iPhone|iPod/i.test(input.userAgent)
    || (input.platform === 'MacIntel' && input.maxTouchPoints > 1);

  if (iosDevice && !input.standalone) return 'ios_install_required';
  if (!input.notificationAvailable || !input.serviceWorkerAvailable || !input.pushManagerAvailable) {
    return 'unsupported';
  }
  return 'supported';
}

export function inspectBrowserNotificationPlatform(
  env: NotificationPlatformEnv = readNotificationPlatformEnv(),
): NotificationCapability {
  // The installed Capacitor shell has an iPhone user agent and is not a
  // standalone PWA. Classify it before the Safari Home Screen heuristic.
  if (env.isNative && env.platform === 'ios') return 'ios_native_unavailable';
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'unsupported';
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return detectNotificationPlatform({
    notificationAvailable: 'Notification' in window,
    serviceWorkerAvailable: 'serviceWorker' in navigator,
    pushManagerAvailable: 'PushManager' in window,
    standalone,
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
  });
}

const stateFor = (
  capability: NotificationCapability,
  permission: NotificationPermissionState,
  registration: NotificationRegistrationState = 'not_registered',
): NotificationRuntimeState => ({ capability, permission, registration });

export function createNotificationRegistrationService(deps: NotificationRegistrationDependencies) {
  let cachedMessaging: unknown | null | undefined;

  const getMessaging = async () => {
    if (cachedMessaging !== undefined) return cachedMessaging;
    try {
      cachedMessaging = await deps.getMessaging();
    } catch {
      cachedMessaging = null;
    }
    return cachedMessaging;
  };

  const inspect = async (): Promise<NotificationRuntimeState> => {
    const capability = deps.getPlatform();
    if (capability !== 'supported') return stateFor(capability, 'unavailable');
    const messaging = await getMessaging();
    if (!messaging) return stateFor('unsupported', 'unavailable');
    return stateFor('supported', deps.getPermission());
  };

  // Dropping the subscription is what stops delivery here, so that alone settles the debt. The server's copy
  // of the token is deleted when it can be, and FCM reports it dead otherwise.
  let deleting: Promise<unknown> = Promise.resolve();
  const release = createPushRelease({
    quiet: async () => { await deps.unsubscribe?.(); },
    invalidate: async () => {
      await deps.unsubscribe?.();
      deleting = getMessaging().then(messaging => messaging && deps.deleteToken(messaging)).catch(() => undefined);
    },
    restore: async () => undefined,
    getLocal: deps.getLocal,
    setLocal: deps.setLocal,
  });

  const releaseForeignToken = async (uid: string): Promise<void> => {
    await release.settle();
    const owner = deps.getLocal(FCM_OWNER_UID_KEY);
    if (owner === null || owner === uid) return;
    await release.release();
    if (await release.settle()) deps.setLocal(FCM_OWNER_UID_KEY, uid);
  };

  /** No one is signed in. A token registered on this install must stop, however that session ended. */
  const releaseSignedOut = async (): Promise<void> => {
    if (deps.getLocal(FCM_OWNER_UID_KEY) === null) await release.settle();
    else await release.release();
  };

  const register = async (
    uid: string,
    enablePreference: boolean,
  ): Promise<NotificationRuntimeState> => {
    const messaging = await getMessaging();
    if (!messaging) return stateFor('unsupported', 'unavailable');

    try {
      if (!await release.settle()) return stateFor('supported', 'granted', 'failed');
      await deleting;
      if (release.stopped()) return stateFor('supported', 'granted');
      const asked = release.mark();
      const abandoned = () => release.mark() !== asked;
      const storedOwnerUid = deps.getLocal(FCM_OWNER_UID_KEY);
      const ownerMismatch = storedOwnerUid !== null && storedOwnerUid !== uid;
      const legacyInstall = storedOwnerUid === null
        && deps.getLocal(FCM_OWNER_VERSION_KEY) !== FCM_OWNER_VERSION;
      if (ownerMismatch || legacyInstall) await deps.deleteToken(messaging);

      const vapidKey = deps.vapidKey?.trim();
      const token = vapidKey
        ? await deps.getToken(messaging, { vapidKey })
        : await deps.getToken(messaging);
      if (!token) return stateFor('supported', 'granted', 'failed');

      // Logged out while this was running: take the browser off push again.
      if (!abandoned()) {
        await deps.writePreferences(uid, {
          fcmToken: token,
          ...(enablePreference ? { notificationsEnabled: true as const } : {}),
        });
      }
      if (abandoned()) {
        await release.release();
        return stateFor('supported', 'granted');
      }
      deps.setLocal(FCM_OWNER_UID_KEY, uid);
      deps.setLocal(FCM_OWNER_VERSION_KEY, FCM_OWNER_VERSION);
      return stateFor('supported', 'granted', 'registered');
    } catch (error) {
      console.warn('FCM setup error', error);
      return stateFor('supported', 'granted', 'failed');
    }
  };

  const enable = async (uid: string): Promise<NotificationRuntimeState> => {
    const capability = deps.getPlatform();
    if (capability !== 'supported') return stateFor(capability, 'unavailable');

    const currentPermission = deps.getPermission();
    if (currentPermission === 'denied') return stateFor('supported', 'denied');
    if (currentPermission === 'unavailable') return stateFor('unsupported', 'unavailable');

    // Keep this call before the first await. Browsers require the permission
    // request to remain directly attached to the user's Enable click.
    const permissionPromise = currentPermission === 'default'
      ? deps.requestPermission()
      : Promise.resolve(currentPermission);
    const permission = await permissionPromise;
    if (permission !== 'granted') return stateFor('supported', permission);
    return register(uid, true);
  };

  const refreshGranted = async (
    uid: string,
    productPreferenceEnabled: boolean,
  ): Promise<NotificationRuntimeState> => {
    const current = await inspect();
    if (!productPreferenceEnabled || current.capability !== 'supported' || current.permission !== 'granted') {
      return current;
    }
    return register(uid, false);
  };

  const subscribeForeground = async (
    uid: string,
    handler: (payload: unknown) => void,
  ): Promise<() => void> => {
    if (deps.getPlatform() !== 'supported') return () => {};
    const messaging = await getMessaging();
    if (!messaging) return () => {};
    return deps.onMessage(messaging, payload => {
      const data = typeof payload === 'object' && payload !== null
        ? (payload as { data?: { finderId?: string } }).data
        : undefined;
      if (data?.finderId === uid) return;
      handler(payload);
    });
  };

  const subscribeOpen = async (_handler: (payload: unknown) => void): Promise<() => void> => () => {};

  return {
    inspect,
    enable,
    refreshGranted,
    releaseForeignToken,
    releaseSignedOut,
    releaseDevicePush: release.release,
    stopDevicePush: release.stop,
    finishRelease: async () => { await release.settle(); },
    subscribeForeground,
    subscribeOpen,
    getVapidStatus: () => deps.vapidKey?.trim() ? 'configured' as const : 'missing' as const,
  };
}

export type NotificationRegistrationService = ReturnType<typeof createNotificationRegistrationService>;

const configuredVapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined;

const browserLocalStorage = {
  getLocal: (key: string) => localStorage.getItem(key),
  setLocal: (key: string, value: string) => localStorage.setItem(key, value),
};

/** Every push subscription of this origin is the app's own messaging one. */
const unsubscribeBrowserPush = async (): Promise<void> => {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker?.getRegistrations) return;
  for (const registration of await navigator.serviceWorker.getRegistrations()) {
    const subscription = await registration.pushManager?.getSubscription();
    if (subscription) await subscription.unsubscribe();
  }
};

export function createParQueenNotificationRegistration(
  path: NotificationPath = resolveNotificationPath(),
  nativePlugin: NativePushPlugin = PushNotifications,
  platformEnv?: NotificationPlatformEnv,
): NotificationRegistrationService {
  if (path === 'native') {
    return createNativeNotificationRegistrationService({
      plugin: nativePlugin,
      discardToken: resetNativePushToken,
      setMuted: setAndroidPushMuted,
      unregisterStopsDelivery: Capacitor.getPlatform() === 'ios',
      writePreferences: writeNotificationPreferences,
      ...browserLocalStorage,
    });
  }

  return createNotificationRegistrationService({
    getPlatform: () => inspectBrowserNotificationPlatform(platformEnv ?? readNotificationPlatformEnv()),
    getPermission: () => typeof Notification === 'undefined' ? 'unavailable' : Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    getMessaging: getFCM,
    getToken: (messaging, options) => getToken(messaging as Messaging, options),
    deleteToken: messaging => deleteToken(messaging as Messaging),
    unsubscribe: unsubscribeBrowserPush,
    writePreferences: writeNotificationPreferences,
    getLocal: browserLocalStorage.getLocal,
    setLocal: browserLocalStorage.setLocal,
    onMessage: (messaging, handler) => onMessage(
      messaging as Messaging,
      payload => handler(payload as MessagePayload),
    ),
    vapidKey: configuredVapidKey,
  });
}

export const notificationRegistration = createParQueenNotificationRegistration();

// Log out and account deletion take this phone off push, whether or not the server could be told.
registerLogoutCleanup('push-token', () => notificationRegistration.releaseDevicePush?.());
if (typeof window !== 'undefined') {
  window.addEventListener?.('online', () => { void notificationRegistration.finishRelease?.(); });
}
