import { beforeEach, describe, expect, it, vi } from 'vitest';

const phone = vi.hoisted(() => ({
  native: true,
  listener: null as null | ((action: unknown) => void),
  removed: 0,
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => phone.native, getPlatform: () => 'android' } }));
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    addListener: async (event: string, listener: (action: unknown) => void) => {
      if (event === 'localNotificationActionPerformed') phone.listener = listener;
      return { remove: async () => { phone.removed += 1; } };
    },
  },
}));
vi.mock('../i18n', () => ({ t: (key: string) => key }));

import { subscribeReminderTaps } from './localReminders';

const tap = (extra?: unknown) => phone.listener?.({ actionId: 'tap', notification: { id: 1, extra } });

beforeEach(() => {
  phone.native = true;
  phone.listener = null;
  phone.removed = 0;
});

describe('subscribeReminderTaps', () => {
  it('reports a tap on either kind of ParQueen reminder and nothing else', async () => {
    const onTap = vi.fn();
    const unsubscribe = subscribeReminderTaps(onTap);
    tap({ kind: 'parking-timer' });
    tap({ kind: 'scanner' });
    tap({ kind: 'other' });
    tap();
    expect(onTap).toHaveBeenCalledTimes(2);
    unsubscribe();
    await vi.waitFor(() => expect(phone.removed).toBe(1));
  });

  it('does nothing on the web', () => {
    phone.native = false;
    subscribeReminderTaps(() => {})();
    expect(phone.listener).toBeNull();
  });
});
