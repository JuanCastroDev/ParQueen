import { describe, expect, it, vi } from 'vitest';
import { createNotificationLifecycle } from './notificationLifecycle';
import { createNativeNotificationRegistrationService, type NativePushPlugin } from './notificationNative';
import { FCM_OWNER_UID_KEY } from './notificationOwnership';

// One phone, two accounts, and a push service that only delivers to tokens still alive. The real
// registration service and lifecycle run against it; only the plugin and the server list are fakes.
function phone(platform: 'ios' | 'android') {
  let issued = 0;
  let token: string | null = null;
  const alive = new Set<string>();
  const serverList = new Map<string, Set<string>>();
  const local = new Map<string, string>();
  const listeners = new Map<string, (event: { value?: string }) => void>();
  const deleteToken = () => { if (token) alive.delete(token); token = null; };

  const plugin: NativePushPlugin = {
    checkPermissions: async () => ({ receive: 'granted' }),
    requestPermissions: async () => ({ receive: 'granted' }),
    register: async () => {
      if (!token) { token = `token-${++issued}`; alive.add(token); }
      listeners.get('registration')?.({ value: token });
    },
    // Capacitor deletes the Firebase token here on Android and keeps it on iPhone.
    unregister: async () => { if (platform === 'android') deleteToken(); },
    createChannel: async () => undefined,
    addListener: async (name, listener) => {
      listeners.set(name, listener);
      return { remove: async () => { listeners.delete(name); } };
    },
  };
  const service = createNativeNotificationRegistrationService({
    plugin,
    // The app's own delete: the Firebase token on either platform.
    discardToken: async () => { deleteToken(); return true; },
    writePreferences: async (uid, { fcmToken }) => {
      serverList.set(uid, (serverList.get(uid) ?? new Set()).add(fcmToken));
    },
    getLocal: (key) => local.get(key) ?? null,
    setLocal: (key, value) => { local.set(key, value); },
  });
  const lifecycle = createNotificationLifecycle(service, { onState: vi.fn(), onPayload: vi.fn() });
  const reaches = (uid: string) => [...(serverList.get(uid) ?? [])].some((t) => alive.has(t));
  return { service, lifecycle, reaches, local };
}

describe.each(['ios', 'android'] as const)('account switching on one %s phone', (platform) => {
  // The first driver's log out never reached the server, so their token is still on their list.
  async function firstDriverLeavesOffline() {
    const device = phone(platform);
    await device.service.enable('driver-a');
    expect(device.reaches('driver-a')).toBe(true);
    await device.lifecycle.setUser(null);
    return device;
  }

  it.each([
    ['has alerts off', false],
    ['has not chosen about alerts', null],
  ])('stops delivering to the first driver when the next one %s', async (_case, preference) => {
    const device = await firstDriverLeavesOffline();

    await device.lifecycle.setUser({ uid: 'driver-b', productPreferenceEnabled: preference });

    expect(device.reaches('driver-a')).toBe(false);
    expect(device.reaches('driver-b')).toBe(false);
  });

  it('gives the next driver their own token when they turn alerts on', async () => {
    const device = await firstDriverLeavesOffline();

    await device.lifecycle.setUser({ uid: 'driver-b', productPreferenceEnabled: true });

    expect(device.reaches('driver-a')).toBe(false);
    expect(device.reaches('driver-b')).toBe(true);
    expect(device.local.get(FCM_OWNER_UID_KEY)).toBe('driver-b');
  });

  it('keeps the same driver reachable when they sign back in', async () => {
    const device = await firstDriverLeavesOffline();

    await device.lifecycle.setUser({ uid: 'driver-a', productPreferenceEnabled: true });

    expect(device.reaches('driver-a')).toBe(true);
  });
});
