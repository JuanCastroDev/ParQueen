import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Android 15+ and iOS draw the page under the status bar; a fixed top padding puts the header there.
describe('page headers keep clear of the status bar', () => {
  it.each(['Activities', 'ContactUs', 'EditProfile', 'LanguageSettings', 'LocationSettings',
    'NotificationsSettings', 'PrivacyPolicy', 'TermsOfUse', 'Settings', 'BlockedUsers'])('%sView', (name) => {
    const source = readFileSync(path.resolve(__dirname, `../views/${name}View.tsx`), 'utf8');
    expect(source).toContain('mobile-safe-top');
    expect(source).not.toMatch(/min-h-full bg-\[var\(--color-bg\)\] text-\[var\(--color-text\)\] pt-4/);
  });
});
