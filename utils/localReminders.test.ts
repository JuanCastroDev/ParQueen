import { beforeEach, describe, expect, it, vi } from 'vitest';

const phone = vi.hoisted(() => ({
  native: true,
  listener: null as null | ((action: unknown) => void),
  removed: 0,
  display: 'granted',
  asked: 0,
  pending: new Set<number>(),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => phone.native, getPlatform: () => 'android' } }));
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    checkPermissions: async () => ({ display: phone.display }),
    requestPermissions: async () => { phone.asked += 1; return { display: phone.display }; },
    listChannels: async () => ({ channels: [] }),
    createChannel: async () => undefined,
    getPending: async () => ({ notifications: [...phone.pending].map(id => ({ id, extra: { kind: 'parking-timer' } })) }),
    schedule: async ({ notifications }: { notifications: { id: number }[] }) => { notifications.forEach(n => phone.pending.add(n.id)); },
    addListener: async (event: string, listener: (action: unknown) => void) => {
      if (event === 'localNotificationActionPerformed') phone.listener = listener;
      return { remove: async () => { phone.removed += 1; } };
    },
  },
}));
vi.mock('../i18n', () => ({ t: (key: string) => key }));

import { parkingTimerArmed, subscribeReminderTaps } from './localReminders';

const tap = (extra?: unknown) => phone.listener?.({ actionId: 'tap', notification: { id: 1, extra } });

beforeEach(() => {
  phone.native = true;
  phone.listener = null;
  phone.removed = 0;
  phone.display = 'granted';
  phone.asked = 0;
  phone.pending.clear();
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

describe('parkingTimerArmed', () => {
  const soon = () => Date.now() + 60_000;

  it('says no, without asking, while notifications are not allowed', async () => {
    phone.display = 'denied';
    expect(await parkingTimerArmed(soon())).toBe(false);
    expect(phone.asked).toBe(0);
    expect(phone.pending.size).toBe(0);
  });

  it('schedules the alert once the user has allowed notifications', async () => {
    expect(await parkingTimerArmed(soon())).toBe(true);
    expect([...phone.pending]).toEqual([1]);
  });
});
