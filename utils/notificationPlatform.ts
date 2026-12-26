import { Capacitor } from '@capacitor/core';
import { streetIntelQaBuild } from './demoFirebase';

export type NotificationPath = 'native' | 'browser';

export interface NotificationPlatformEnv {
  isNative: boolean;
  platform: string;
}

export const readNotificationPlatformEnv = (): NotificationPlatformEnv => ({
  isNative: Capacitor.isNativePlatform(),
  platform: Capacitor.getPlatform(),
});

/**
 * Web/PWA keep Firebase Web Messaging. The Android and iOS apps use the official
 * `@capacitor/push-notifications` plugin; on iOS the AppDelegate hands it the FCM token.
 */
export const resolveNotificationPath = (
  env: NotificationPlatformEnv = readNotificationPlatformEnv(),
): NotificationPath => {
  if (streetIntelQaBuild()) return 'browser';
  return env.isNative && (env.platform === 'android' || env.platform === 'ios') ? 'native' : 'browser';
};
