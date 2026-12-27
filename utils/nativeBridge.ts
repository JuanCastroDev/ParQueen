import { App } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';

/**
 * Small questions the app asks the phone. Every call returns null on the web, and also when the
 * phone cannot answer, so callers show "unknown" instead of guessing.
 */
export type DevicePermission = 'granted' | 'denied' | 'prompt';
export interface LocationPermission {
  state: DevicePermission;
  /** false when the user allowed only an approximate position. */
  precise: boolean;
}
export interface AppInfo { version: string; build: string }
export interface MapApps { google: boolean; waze: boolean; apple: boolean }

interface DeviceSettingsPlugin {
  openAppSettings(): Promise<void>;
  getMapApps(): Promise<MapApps>;
  resetPushToken(): Promise<void>;
  setPushMuted(options: { muted: boolean }): Promise<void>;
}
const DeviceSettings = registerPlugin<DeviceSettingsPlugin>('DeviceSettings');

export const isNativeApp = (): boolean => Capacitor.isNativePlatform();

async function ask<T>(question: () => Promise<T>): Promise<T | null> {
  if (!isNativeApp()) return null;
  try { return await question(); } catch { return null; }
}

const toPermission = (value: string): DevicePermission =>
  value === 'granted' || value === 'denied' ? value : 'prompt';

/** Opens ParQueen's own page in the phone's Settings. true once it opened, null if it could not. */
export const openAppSettings = () => ask(async () => { await DeviceSettings.openAppSettings(); return true; });

export const getNotificationPermission = () =>
  ask(async () => toPermission((await LocalNotifications.checkPermissions()).display));

/** null on the web, and on a phone whose location services are switched off altogether. */
export const getLocationPermission = () => ask(async (): Promise<LocationPermission> => {
  const { location, coarseLocation } = await Geolocation.checkPermissions();
  if (location === 'granted') return { state: 'granted', precise: true };
  if (coarseLocation === 'granted') return { state: 'granted', precise: false };
  return { state: toPermission(location), precise: false };
});

export const getAppInfo = () => ask(async (): Promise<AppInfo> => {
  const { version, build } = await App.getInfo();
  return { version, build };
});

/**
 * Deletes this phone's Firebase push token. Unlike the questions above, this rejects when it fails.
 * false where there is no native app.
 */
export const resetNativePushToken = async (): Promise<boolean> => {
  if (!isNativeApp()) return false;
  await DeviceSettings.resetPushToken();
  return true;
};

/** Android only: stops or resumes showing pushes on this phone, with no network. */
export const setAndroidPushMuted = async (muted: boolean): Promise<void> => {
  if (Capacitor.getPlatform() !== 'android') return;
  await DeviceSettings.setPushMuted({ muted });
};

/** Which known maps apps are installed, for the "Open in…" choices. */
export const getInstalledMapApps = () => ask(() => DeviceSettings.getMapApps());
