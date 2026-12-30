import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Android 15+ and iOS draw the page under the status bar; a fixed top padding puts the header there.
describe('page headers keep clear of the status bar', () => {
  // legal/LegalPage draws both the Privacy Policy and the Terms.
  it.each(['ActivitiesView', 'ContactUsView', 'EditProfileView', 'LanguageSettingsView', 'LocationSettingsView',
    'NotificationsSettingsView', 'legal/LegalPage', 'SettingsView', 'BlockedUsersView'])('%s', (name) => {
    const source = readFileSync(path.resolve(__dirname, `../views/${name}.tsx`), 'utf8');
    expect(source).toContain('mobile-safe-top');
    expect(source).not.toMatch(/min-h-full bg-\[var\(--color-bg\)\] text-\[var\(--color-text\)\] pt-4/);
  });
});

describe('messages pinned to the top keep clear of the status bar', () => {
  it.each(['views/StreetParkingView.tsx', 'views/street-parking/ActiveClaimRecovery.tsx', 'components/ForegroundNotificationToast.tsx'])('%s', (file) => {
    const source = readFileSync(path.resolve(__dirname, '..', file), 'utf8');
    expect(source).toContain('top-[calc(env(safe-area-inset-top,0px)+1rem)]');
    expect(source).not.toMatch(/(absolute|fixed) top-4 left-/);
  });
});
