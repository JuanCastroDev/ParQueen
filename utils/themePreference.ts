import { useEffect, useState } from 'react';
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { THEME_KEY } from './deviceStatePolicy';

/**
 * Appearance of this phone (Profile & Settings D-25). With nothing stored ParQueen matches the phone.
 * Earlier versions stored 'light' or 'dark' on every start, so an existing install keeps what it already shows.
 */
export type ThemePreference = 'system' | 'light' | 'dark';

export function readThemePreference(storage: Pick<Storage, 'getItem'> = localStorage): ThemePreference {
  try {
    const stored = storage.getItem(THEME_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
}

export function storeThemePreference(preference: ThemePreference, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try { storage.setItem(THEME_KEY, preference); } catch { /* storage unavailable: applies until the app closes */ }
}

export function resolveTheme(preference: ThemePreference, phoneIsDark: boolean): 'light' | 'dark' {
  if (preference === 'system') return phoneIsDark ? 'dark' : 'light';
  return preference;
}

/**
 * Android WebViews older than 140 are padded inside the system bars, so the bars sit on the native
 * window, which is dark in both appearances (Capacitor SystemBars uses the same threshold).
 */
export function barsOverDarkWindow(platform: string, userAgent: string): boolean {
  const major = /Chrome\/(\d+)/.exec(userAgent)?.[1];
  return platform === 'android' && !!major && Number(major) < 140;
}

/** Light icons in dark appearance, on a screen that is dark in either appearance, and over the dark native window. */
export function lightBarIcons(dark: boolean, darkScreen: boolean, platform: string, userAgent: string): boolean {
  return dark || darkScreen || barsOverDarkWindow(platform, userAgent);
}

const phoneScheme = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null);

/**
 * Applies the preference to the document and follows the phone while it is set to match it.
 * `darkScreen` is true while the screen on top keeps its night palette whatever the appearance.
 */
export function useThemePreference(darkScreen = false): [ThemePreference, (next: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference());
  useEffect(() => {
    const scheme = phoneScheme();
    const apply = () => {
      const dark = resolveTheme(preference, scheme?.matches ?? true) === 'dark';
      const root = window.document.documentElement;
      if (dark) root.classList.add('dark');
      else root.classList.remove('dark');
      // The system bars follow the app's appearance, not the phone's, or their icons disappear into the map.
      if (Capacitor.isNativePlatform()) {
        const lightIcons = lightBarIcons(dark, darkScreen, Capacitor.getPlatform(), navigator.userAgent);
        void SystemBars.setStyle({ style: lightIcons ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {});
      }
    };
    apply();
    if (preference !== 'system' || !scheme) return undefined;
    scheme.addEventListener?.('change', apply);
    return () => scheme.removeEventListener?.('change', apply);
  }, [preference, darkScreen]);
  return [preference, next => { storeThemePreference(next); setPreference(next); }];
}
