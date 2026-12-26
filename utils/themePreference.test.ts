import { describe, expect, it } from 'vitest';
import { barsOverDarkWindow, lightBarIcons, readThemePreference, resolveTheme } from './themePreference';

const stored = (value: string | null) => ({ getItem: () => value });

describe('appearance preference', () => {
  it('matches the phone on a new install and keeps what an existing install already shows', () => {
    expect(readThemePreference(stored(null))).toBe('system');
    expect(readThemePreference(stored('dark'))).toBe('dark');
    expect(readThemePreference(stored('light'))).toBe('light');
    expect(readThemePreference(stored('system'))).toBe('system');
    expect(readThemePreference({ getItem() { throw new Error('blocked'); } })).toBe('system');
  });

  it('follows the phone only when asked to', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });
});

describe('lightBarIcons', () => {
  const current = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36';

  it('keeps light icons over a night screen while the app is in light appearance', () => {
    expect(lightBarIcons(false, true, 'android', current)).toBe(true);
    expect(lightBarIcons(false, true, 'ios', 'unknown')).toBe(true);
    expect(lightBarIcons(false, false, 'android', current)).toBe(false);
    expect(lightBarIcons(true, false, 'android', current)).toBe(true);
  });
});

describe('barsOverDarkWindow', () => {
  const ua = (major: number) => `Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/${major}.0.0.0 Mobile Safari/537.36`;

  it('is true only for an Android WebView that is padded inside the bars', () => {
    expect(barsOverDarkWindow('android', ua(113))).toBe(true);
    expect(barsOverDarkWindow('android', ua(139))).toBe(true);
    expect(barsOverDarkWindow('android', ua(140))).toBe(false);
    expect(barsOverDarkWindow('ios', ua(113))).toBe(false);
    expect(barsOverDarkWindow('android', 'unknown')).toBe(false);
  });
});
