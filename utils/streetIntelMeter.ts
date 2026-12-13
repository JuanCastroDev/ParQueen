import { formatDaysLabel } from './streetIntelDays';
import { addNYCDateKeyDays, nycMinutesSinceMidnight, toNYCDateKey, uniqueNYCInstant, weekdayOfNYCDateKey } from './streetIntelligence';

export interface MeterWindow {
  side: string;
  days: string[];
  startTime: string;
  endTime: string;
}

function formatClock(time: string): string {
  if (clockMinutes(time) === null) return typeof time === 'string' && time ? time : '—';
  const [hourText, minuteText] = time.split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return time;
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 || 12;
  return minute === 0 ? `${displayHour} ${ampm}` : `${displayHour}:${String(minute).padStart(2, '0')} ${ampm}`;
}

function clockMinutes(time: string): number | null {
  if (typeof time !== 'string' || !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

export function formatMeterWindowLabel(window: MeterWindow): string {
  const days = formatDaysLabel(window.days);
  return `${days} · ${formatClock(window.startTime)}–${formatClock(window.endTime)}`;
}

function meterActivity(windows: MeterWindow[], now: Date): { active: boolean; uncertain: boolean; end: Date | null } {
  if (!Number.isFinite(now.getTime())) return { active: false, uncertain: true, end: null };
  const today = toNYCDateKey(now);
  const intervals: Array<{ start: number; end: number }> = [];
  let uncertain = false;
  for (const window of windows) {
    const start = clockMinutes(window.startTime), end = clockMinutes(window.endTime);
    if (start === null || end === null || start === end || !Array.isArray(window.days) || !window.days.length
      || window.days.some(day => !['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].includes(day))) {
      uncertain = true;
      continue;
    }
    // An occurrence belongs to its start date. Tomorrow also supplies windows
    // adjoining an active overnight occurrence; never add a fixed 24 hours.
    for (const offset of [-1, 0, 1]) {
      const key = addNYCDateKeyDays(today, offset);
      if (!window.days.includes(weekdayOfNYCDateKey(key))) continue;
      try {
        intervals.push({
          start: uniqueNYCInstant(key, window.startTime).getTime(),
          end: uniqueNYCInstant(addNYCDateKeyDays(key, end < start ? 1 : 0), window.endTime).getTime(),
        });
      } catch { uncertain = true; } // Same fail-closed DST semantics as restrictions.
    }
  }
  const active = intervals.filter(interval => interval.start <= now.getTime() && now.getTime() < interval.end);
  if (!active.length) return { active: false, uncertain, end: null };
  let end = Math.max(...active.map(interval => interval.end));
  // Include overlapping/adjoining windows, independent of source order.
  for (let i = 0; i < intervals.length; i++) {
    const extended = Math.max(end, ...intervals.filter(interval => interval.start <= end).map(interval => interval.end));
    if (extended === end) break;
    end = extended;
  }
  // Do not invent an end for an unresolved or continuously tiled schedule
  // extending past this bounded calendar horizon.
  return { active: true, uncertain, end: uncertain || toNYCDateKey(new Date(end)) >= addNYCDateKeyDays(today, 2)
    ? null : new Date(end) };
}

export function isMeterWindowActive(window: MeterWindow, now: Date = new Date()): boolean {
  return meterActivity([window], now).active;
}

export function formatMeterStatus(windows: MeterWindow[], now: Date = new Date()): string {
  const activity = meterActivity(windows, now);
  if (activity.active) {
    if (!activity.end) return 'Meter active';
    const minutes = nycMinutesSinceMidnight(activity.end);
    // A merged interval may end after an earlier occurrence of this clock time.
    // Qualify that civil date, using the card's existing explicit-NYC date copy.
    const nextClockDate = addNYCDateKeyDays(toNYCDateKey(now), minutes < nycMinutesSinceMidnight(now) ? 1 : 0);
    const day = toNYCDateKey(activity.end) > nextClockDate
      ? activity.end.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }) + ' at '
      : '';
    return `Meter active · until ${day}${formatClock(`${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`)}`;
  }
  if (windows.length && !activity.uncertain) return 'Meter not active right now';
  return 'Metered parking';
}

export function formatMaxStay(minutes: number | null | undefined): string | null {
  if (!Number.isInteger(minutes) || !minutes || minutes <= 0) return null;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hr maximum' : `${hours} hr maximum`;
  }
  return `${minutes} min maximum`;
}
