import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { t } from '../i18n';

/**
 * The only module that schedules notifications on the phone itself. The text is fixed and neutral
 * because it can appear on a lock screen: no address, no sign text, no rule.
 *
 * Alarms are inexact on purpose. An exact alarm needs a special Android permission that a parking
 * reminder does not justify; the phone may deliver a few minutes late, and the UI says so.
 */
export type ReminderDelivery = 'scheduled' | 'notifications-off' | 'failed';
type ReminderKind = 'scanner' | 'parking-timer';

/** One parking timer exists at a time, so scheduling it again replaces it. */
export const PARKING_TIMER_NOTIFICATION_ID = 1;
const CHANNEL_ID = 'parqueen_reminders';

// One job at a time: "schedule then cancel" must reach the phone in that order.
let queue: Promise<unknown> = Promise.resolve();
export function inReminderQueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

export async function notificationsAllowed(request = false): Promise<boolean> {
  let { display } = await LocalNotifications.checkPermissions();
  if (request && display !== 'granted' && display !== 'denied') {
    ({ display } = await LocalNotifications.requestPermissions());
  }
  if (display !== 'granted') return false;
  if (Capacitor.getPlatform() !== 'android') return true;
  const { channels } = await LocalNotifications.listChannels();
  return channels.find(c => c.id === CHANNEL_ID)?.importance !== 0; // 0: the user switched this channel off
}

/** Ids the phone still holds for one kind of reminder. */
export async function pendingReminderIds(kind: ReminderKind): Promise<Set<number>> {
  const { notifications } = await LocalNotifications.getPending();
  return new Set(notifications.filter(n => n.extra?.kind === kind).map(n => n.id));
}

/** Call inside inReminderQueue. "scheduled" only when the phone lists the notification afterwards. */
export async function scheduleOnPhone(id: number, at: number, kind: ReminderKind): Promise<ReminderDelivery> {
  try {
    if (Capacitor.getPlatform() === 'android') {
      await LocalNotifications.createChannel({
        id: CHANNEL_ID, name: t('reminder.channel'), importance: 4, visibility: 0, vibration: true,
      });
    }
    if (!await notificationsAllowed(true)) return 'notifications-off';
    if (at <= Date.now()) return 'failed'; // the time passed while the permission question was open
    await LocalNotifications.schedule({
      notifications: [{
        id,
        title: t('reminder.os_title'),
        body: t(kind === 'scanner' ? 'reminder.os_body_sign' : 'reminder.os_body_timer'),
        channelId: CHANNEL_ID,
        schedule: { at: new Date(at), allowWhileIdle: true },
        isExactNotification: false,
        extra: { kind },
      }],
    });
    return (await pendingReminderIds(kind)).has(id) ? 'scheduled' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Call inside inReminderQueue. true only when the phone no longer holds the notification. */
export async function cancelOnPhone(id: number, kind: ReminderKind): Promise<boolean> {
  try {
    await LocalNotifications.cancel({ notifications: [{ id }] });
    return !(await pendingReminderIds(kind)).has(id);
  } catch {
    return false;
  }
}

export const scheduleParkingTimer = (at: number) =>
  inReminderQueue(() => scheduleOnPhone(PARKING_TIMER_NOTIFICATION_ID, at, 'parking-timer'));
export const cancelParkingTimer = () =>
  inReminderQueue(() => cancelOnPhone(PARKING_TIMER_NOTIFICATION_ID, 'parking-timer'));

/**
 * Whether the phone will alert for the running parking timer. Never asks for permission; if the user
 * allowed notifications after the timer started, it is scheduled now.
 */
export const parkingTimerArmed = (at: number) => inReminderQueue(async () => {
  try {
    if (!await notificationsAllowed()) return false;
    if ((await pendingReminderIds('parking-timer')).has(PARKING_TIMER_NOTIFICATION_ID)) return true;
    return await scheduleOnPhone(PARKING_TIMER_NOTIFICATION_ID, at, 'parking-timer') === 'scheduled';
  } catch {
    return false;
  }
});

/**
 * A tap on one of these reminders (not on a remote push). Both kinds are about the parked car. The
 * phone keeps a tap made while the app was closed until this subscribes. Returns the unsubscribe.
 */
export function subscribeReminderTaps(onTap: () => void): () => void {
  if (!Capacitor.isNativePlatform()) return () => {};
  const handle = LocalNotifications.addListener('localNotificationActionPerformed', ({ notification }) => {
    if (notification.extra?.kind === 'scanner' || notification.extra?.kind === 'parking-timer') onTap();
  });
  return () => { void handle.then(h => h.remove()).catch(() => undefined); };
}

/** Logout and account deletion: nothing this account set may still fire. Safe to call on the web. */
export async function cancelAllDeviceReminders(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await inReminderQueue(() => LocalNotifications.cancelAll());
  } catch { /* Signing out must not depend on this; scanner reminders without a record are dropped at next start. */ }
}
