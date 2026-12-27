import { formatDaysLabel } from './streetIntelDays';
import { clockLabel, formatNYCDateTime, formatNYCTime, streetIntelLang, type StreetIntelLang } from './streetIntelLocale';
import { addNYCDateKeyDays, nycMinutesSinceMidnight, toNYCDateKey, uniqueNYCInstant, weekdayOfNYCDateKey } from './streetIntelligence';

export interface MeterWindow {
  side: string;
  days: string[];
  startTime: string;
  endTime: string;
}

function formatClock(time: string, lang: StreetIntelLang): string {
  if (clockMinutes(time) === null) return typeof time === 'string' && time ? time : '—';
  const [hourText, minuteText] = time.split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return time;
  return clockLabel(hour, minute, lang);
}

function clockMinutes(time: string): number | null {
  if (typeof time !== 'string' || !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

export function formatMeterWindowLabel(window: MeterWindow, lang: StreetIntelLang = streetIntelLang()): string {
  const days = formatDaysLabel(window.days, lang);
  return `${days} · ${formatClock(window.startTime, lang)}–${formatClock(window.endTime, lang)}`;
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

/**
 * A merged interval may end after an earlier occurrence of the same clock time.
 * A bare "6 AM" would then name the wrong morning, so the date is needed too.
 */
function endNeedsDate(end: Date, now: Date): boolean {
  const nextClockDate = addNYCDateKeyDays(
    toNYCDateKey(now), nycMinutesSinceMidnight(end) < nycMinutesSinceMidnight(now) ? 1 : 0,
  );
  return toNYCDateKey(end) > nextClockDate;
}

/** When an active restriction ends, for the headline. */
export function formatRestrictionEnd(end: Date, now: Date, lang: StreetIntelLang = streetIntelLang()): string {
  return endNeedsDate(end, now) ? formatNYCDateTime(end, lang) : formatNYCTime(end, lang);
}

function formatWindowEnd(end: Date, now: Date, lang: StreetIntelLang): string {
  const minutes = nycMinutesSinceMidnight(end);
  const time = clockLabel(Math.floor(minutes / 60), minutes % 60, lang);
  if (!endNeedsDate(end, now)) return time;
  const day = end.toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', {
    timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
  });
  return lang === 'es' ? `el ${day}, ${time}` : `${day} at ${time}`;
}

export function formatMeterStatus(
  windows: MeterWindow[], now: Date = new Date(), lang: StreetIntelLang = streetIntelLang(),
): string {
  const activity = meterActivity(windows, now);
  if (activity.active) {
    if (!activity.end) return lang === 'es' ? 'Parquímetro activo' : 'Meter active';
    const end = formatWindowEnd(activity.end, now, lang);
    return lang === 'es' ? `Parquímetro activo · hasta ${end}` : `Meter active · until ${end}`;
  }
  if (windows.length && !activity.uncertain) {
    return lang === 'es' ? 'Parquímetro inactivo en este momento' : 'Meter not active right now';
  }
  return lang === 'es' ? 'Estacionamiento con parquímetro' : 'Metered parking';
}

export function formatMaxStay(
  minutes: number | null | undefined, lang: StreetIntelLang = streetIntelLang(),
): string | null {
  if (!Number.isInteger(minutes) || !minutes || minutes <= 0) return null;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return lang === 'es' ? `${hours} h máximo` : `${hours} hr maximum`;
  }
  return lang === 'es' ? `${minutes} min máximo` : `${minutes} min maximum`;
}
