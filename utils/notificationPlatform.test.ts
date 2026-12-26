import { describe, expect, it } from 'vitest';
import { resolveNotificationPath } from './notificationPlatform';

describe('resolveNotificationPath', () => {
  it('selects the browser Firebase Messaging path for Web and PWA', () => {
    expect(resolveNotificationPath({ isNative: false, platform: 'web' })).toBe('browser');
  });

  it.each(['android', 'ios'])('selects the native Capacitor path in the %s app', (platform) => {
    expect(resolveNotificationPath({ isNative: true, platform })).toBe('native');
  });
});
