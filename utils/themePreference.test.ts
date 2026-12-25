import { describe, expect, it } from 'vitest';
import { readThemePreference, resolveTheme } from './themePreference';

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
