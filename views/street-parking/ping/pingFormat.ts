import { getLang, t } from '../../../i18n';

/** Ping copy: 12-hour times, relative to the driver's own clock, in the app's language. */

const MIN = 60_000;
const locale = () => (getLang() === 'es' ? 'es-US' : 'en-US');

/**
 * t() for sentences that may end in a time. Spanish times end in "p.m.", so the
 * sentence's own period would double it.
 */
export function pt(key: string, params?: Record<string, string | number>): string {
  return t(`ping_flow.${key}`, params).replace(/\.\.(?=\s|$)/g, '.');
}

export const capitalize = (text: string) => text.replace(/^./, first => first.toUpperCase());

export const fmtTime = (at: Date | number) =>
  new Date(at).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });

export const shortDate = (at: Date | number) =>
  new Date(at).toLocaleDateString(locale(), { weekday: 'short', month: 'short', day: 'numeric' });

export function dayDiff(at: Date | number, nowMs = Date.now()): number {
  const from = new Date(nowMs); from.setHours(0, 0, 0, 0);
  const to = new Date(at); to.setHours(0, 0, 0, 0);
  return Math.round((to.getTime() - from.getTime()) / 86_400_000);
}

export function dayWord(at: Date | number, nowMs = Date.now()): string {
  const days = dayDiff(at, nowMs);
  if (days === 0) return pt('day_today');
  if (days === 1) return pt('day_tomorrow');
  return shortDate(at);
}

export const fmtWhen = (at: Date | number, nowMs = Date.now()) =>
  pt('when_at', { day: dayWord(at, nowMs), time: fmtTime(at) });

const minutesUntil = (at: Date | number, nowMs: number) =>
  Math.max(0, Math.round((new Date(at).getTime() - nowMs) / MIN));

export function durationText(minutes: number): string {
  if (minutes < 60) return pt('dur_min', { min: minutes });
  const hours = Math.floor(minutes / 60);
  const min = minutes % 60;
  return min ? pt('dur_hours_min', { hours, min }) : pt('dur_hours', { hours });
}

/** "in 25 min", or null once the time has arrived. */
export function fromNow(at: Date | number, nowMs = Date.now()): string | null {
  const minutes = minutesUntil(at, nowMs);
  return minutes <= 0 ? null : pt('in_duration', { duration: durationText(minutes) });
}

export const timeLeft = (at: Date | number, nowMs = Date.now()) =>
  pt('time_left', { duration: durationText(minutesUntil(at, nowMs)) });

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAYS_ES: Readonly<Record<string, string>> = {
  Mon: 'lun.', Tue: 'mar.', Wed: 'mié.', Thu: 'jue.', Fri: 'vie.', Sat: 'sáb.', Sun: 'dom.',
};

/** Street Intelligence day lists in Spanish. English keeps the shared formatDaysLabel. */
export function daysLabelEs(days: readonly string[]): string {
  if (DAYS.every(day => days.includes(day))) return pt('every_day');
  const names = days.map(day => DAYS_ES[day] ?? day);
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
}

const CARDINALS = ['North', 'South', 'East', 'West', 'Northeast', 'Southwest', 'Northwest', 'Southeast'];

/** "North side". An unknown label is shown as stored, never guessed. */
export const sideName = (cardinal: string) =>
  (CARDINALS.includes(cardinal) ? pt(`side_${cardinal.toLowerCase()}`) : cardinal);

export const confirmSideLabel = (cardinal: string) =>
  (CARDINALS.includes(cardinal) ? pt(`confirm_${cardinal.toLowerCase()}`) : pt('side_choose'));
