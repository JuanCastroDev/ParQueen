import * as geofire from 'geofire-common';
import { formatDaysLabel } from './streetIntelDays';
import { clockLabel } from './streetIntelLocale';

// ─── Types ────────────────────────────────────────────────────────────────────

export type CurbRuleType =
  | 'streetCleaning'
  | 'meter'
  | 'noParking'
  | 'noStanding'
  | 'noStopping'
  | 'timeLimited'
  | 'curbRestrictionSet';

export interface CleaningSchedule {
  /** Posted maximum; never a remaining-stay clock. */
  maxStayMinutes?: number;
  side: string;
  days: string[];      // ["Mon", "Thu"]
  startTime?: string;   // "08:00"
  endTime?: string;     // "11:00"
  anytime?: boolean;
  type?: CurbRuleType;
  ruleType?: string;   // "metered_no_parking_window" for short metered-street windows; absent for classic ASP
}

export interface MeterSchedule {
  side: string;
  days: string[];
  startTime: string;
  endTime: string;
}

export interface StreetRuleDoc {
  maxStayMinutes?: number;
  id: string;
  type: CurbRuleType;
  effectiveDate: any;         // Firestore Timestamp
  supersededAt: any | null;
  schedules: CleaningSchedule[] | MeterSchedule[];
  source: string;
  lastSourceSync: string | null;
  restrictionSchemaVersion?: number;
  meterTerms?: {
    maxStayMinutes?: number;
    rateDisplay?: string;
  };
}

export interface SegmentDoc {
  id: string;
  cityId: string;
  streetName: string;
  referenceAddress?: string;
  fromCross: string;
  toCross: string;
  borough: string;
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  centerLat: number;
  centerLng: number;
  bearing: number;
  geohash: string;
  evenSideIsPositiveCross: boolean;
  cslSegmentId: string | null;
  source?: 'admin' | 'sweepnyc';
  status?: 'active' | 'needs_review' | 'archived' | 'duplicate';
  confidenceScore?: number;   // 1.0 = admin-verified, 0.95 = sweepnyc, 0.6 = community
  editedBy?: string;          // 'admin:uid' | 'system:sweepnyc' | 'system:quality'
  provenance?: {
    provider: 'admin' | 'sweepnyc' | 'community' | 'import';
    // admin provenance
    importedBy?: string;
    // sweepnyc provenance
    sweepNYCObjectId?: number;
    fetchedAt?: any;
    parserVersion?: string;
    rawSignTexts?: string[];
    refreshedAt?: any;
    refreshCount?: number;
  };
  // Archive metadata — present only when status === 'archived'
  archivedAt?: any;
  archivedBy?: string;
  archiveReason?: string;
  confidence: {
    level: 'parqueen_verified' | 'community' | 'flagged';
    source: 'admin' | 'nyc_open_data' | 'user_report';
    lastVerifiedAt: any;
    communityConfirmations: number;
  };
  createdAt: any;
  updatedAt: any;
}

export interface SuspensionDoc {
  id: string;
  cityId: string;
  date: string;              // "YYYY-MM-DD"
  type: 'holiday' | 'emergency';
  label: string;
  affectsTypes: string[];    // ["streetCleaning"]
  source: 'admin';
  status?: string;           // 'archived' when soft-deleted by admin
}

export interface SafeUntilResult {
  activeNow: boolean;
  /** Next restriction start, or when active, the first moment no known prohibition applies. Null when neither is provable. */
  safeUntil: Date | null;
  nextDay: string | null;    // e.g. "Thursday"
  nextTime: string | null;   // e.g. "8:00 AM"
  scheduleDescription: string | null; // "Mon & Thu · 8–11 AM"
  restrictionKind?: CurbRuleType | null;
  anytime?: boolean;
}

// ─── Geocoding & Geometry ─────────────────────────────────────────────────────

const BOROUGH_NAMES: Record<string, string> = {
  MN: 'Manhattan', BK: 'Brooklyn', QN: 'Queens', BX: 'Bronx', SI: 'Staten Island',
};

export async function geocodeAddress(
  address: string,
  borough: string,
): Promise<{ lat: number; lng: number } | null> {
  const boroughName = BOROUGH_NAMES[borough] || borough;
  const q = encodeURIComponent(`${address}, ${boroughName}, NY`);
  const url = `https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!data.length) return null;
    return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
  } catch {
    return null;
  }
}

export const geocodeIntersection = geocodeAddress;

/**
 * Fetches OSM street geometry near a point via Overpass.
 * Combines all way segments found, normalizes bearing to 0–180° so
 * the cross-product sign is consistent for even/odd side detection.
 */
export async function fetchStreetGeometry(
  streetName: string,
  lat: number,
  lng: number,
): Promise<{ fromLat: number; fromLng: number; toLat: number; toLng: number; bearing: number } | null> {
  const delta = 0.003;
  const bbox = `${lat - delta},${lng - delta},${lat + delta},${lng + delta}`;
  const q = `[out:json][timeout:10];way[name="${streetName}"](${bbox});out geom;`;
  const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(q)}`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!data.elements?.length) return null;
    // Use the single way closest to (lat, lng) — prevents multi-block bearing errors from aggregating all ways
    const validWays = data.elements.filter((el: any) => el.geometry && el.geometry.length >= 2);
    if (!validWays.length) return null;
    const closestWay = validWays.reduce((best: any, el: any) => {
      const mid = el.geometry[Math.floor(el.geometry.length / 2)];
      const d = (mid.lat - lat) ** 2 + (mid.lon - lng) ** 2;
      return (!best || d < best.d) ? { el, d } : best;
    }, null as any);
    const wayNodes: { lat: number; lon: number }[] = closestWay.el.geometry;
    if (wayNodes.length < 2) return null;
    let fromLat = wayNodes[0].lat, fromLng = wayNodes[0].lon;
    let toLat = wayNodes[wayNodes.length - 1].lat, toLng = wayNodes[wayNodes.length - 1].lon;
    // Normalize: always point with bearing 0–180° for consistent cross-product sign
    let bearing = computeBearing({ lat: fromLat, lng: fromLng }, { lat: toLat, lng: toLng });
    if (bearing > 180) {
      [fromLat, toLat] = [toLat, fromLat];
      [fromLng, toLng] = [toLng, fromLng];
      bearing = computeBearing({ lat: fromLat, lng: fromLng }, { lat: toLat, lng: toLng });
    }
    return { fromLat, fromLng, toLat, toLng, bearing };
  } catch {
    return null;
  }
}

/** Raw cross product — positive means user is left of the from→to direction. */
export function computeCrossRaw(
  userLat: number, userLng: number,
  fromLat: number, fromLng: number,
  toLat: number, toLng: number,
): number {
  const dx = toLng - fromLng;
  const dy = toLat - fromLat;
  return dx * (userLat - fromLat) - dy * (userLng - fromLng);
}

// ─── Geometry ─────────────────────────────────────────────────────────────────

/** Returns bearing in degrees (0 = North, 90 = East, 180 = South, 270 = West) */
export function computeBearing(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  const dLon = ((to.lng - from.lng) * Math.PI) / 180;
  const lat1 = (from.lat * Math.PI) / 180;
  const lat2 = (to.lat * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * (180 / Math.PI) + 360) % 360;
}

export function computeGeohash(lat: number, lng: number): string {
  return geofire.geohashForLocation([lat, lng], 9);
}

/**
 * Returns which side of the street segment the user is on: 'even' or 'odd'.
 * Requires evenSideIsPositiveCross from the segment doc (computed at segment creation
 * using a known even-numbered reference address).
 * The segment must have bearing normalized to 0–180° (done by fetchStreetGeometry).
 */
export function detectParkingSide(
  userLat: number,
  userLng: number,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  evenSideIsPositiveCross: boolean,
): 'even' | 'odd' {
  const cross = computeCrossRaw(userLat, userLng, fromLat, fromLng, toLat, toLng);
  return (cross > 0) === evenSideIsPositiveCross ? 'even' : 'odd';
}

// ─── Safe Until ───────────────────────────────────────────────────────────────

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const FULL_DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// SuspensionDoc.date is a NYC civil-calendar date ("YYYY-MM-DD"), not a UTC
// or device-local one — ASP suspensions are defined by NYC's own calendar day
// regardless of where the app happens to be running. Intl.DateTimeFormat with
// an explicit timeZone is DST-safe and independent of the runtime's local
// timezone (unlike Date.toISOString(), which is always UTC).
const NYC_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function toNYCDateKey(date: Date): string {
  return NYC_DATE_FORMAT.format(date);
}

// ── NYC civil-clock helpers ─────────────────────────────────────────────────
// Parking-rule day-of-week and active-window checks must be evaluated against
// NYC's own wall clock, not the device/runtime's local time (a device in
// Tokyo or a CI runner in UTC must produce the identical result as one in
// NYC for the same absolute instant). All of these use Intl.DateTimeFormat
// with an explicit timeZone, which — unlike Date.prototype's local getters —
// is independent of the runtime's timezone and DST-safe.

const NYC_CLOCK_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
});

export function nycWeekday(date: Date): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(date);
}

export function nycMinutesSinceMidnight(date: Date): number {
  const parts = Object.fromEntries(NYC_CLOCK_FORMAT.formatToParts(date).map((p) => [p.type, p.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}

/** Adds `days` NYC calendar days to a "YYYY-MM-DD" key via pure UTC date-component arithmetic — never touches wall-clock time, so it's immune to DST entirely. */
export function addNYCDateKeyDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

/** The weekday of a "YYYY-MM-DD" calendar date — pure calendar math, no timezone involved (a date has one weekday everywhere). */
export function weekdayOfNYCDateKey(key: string): string {
  const [y, m, d] = key.split('-').map(Number);
  return DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

const NYC_FULL_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

/**
 * Converts an NYC civil date + wall-clock time ("YYYY-MM-DD", "HH:mm") into
 * the absolute instant it represents, without hardcoding a UTC-4/-5 offset.
 * Standard guess-and-correct technique: start from a guess, ask what NYC time
 * that guess actually is, and shift by the difference. Converges in at most
 * two passes since a day has only two possible offsets.
 */
function nycWallClockToInstant(dateKey: string, timeStr: string): Date {
  const [y, m, d] = dateKey.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const wanted = Date.UTC(y, m - 1, d, hh, mm);
  let guess = wanted;
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(NYC_FULL_FORMAT.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
    const actual = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    const diff = wanted - actual;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

function parseMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

// NYC has a one-hour DST gap/fold. Require a unique round-tripping instant
// instead of accepting the converter's arbitrary guess at either boundary.
// The card catches this error and withholds affirmative parking guidance.
export function uniqueNYCInstant(dateKey: string, timeStr: string): Date {
  const guess = nycWallClockToInstant(dateKey, timeStr);
  const matches = [-1, 0, 1].map(hours => new Date(guess.getTime() + hours * 3600000))
    .filter(date => toNYCDateKey(date) === dateKey
      && nycMinutesSinceMidnight(date) === parseMinutes(timeStr));
  if (matches.length !== 1) throw new Error('Unresolved NYC restriction boundary');
  return matches[0];
}

/**
 * A window whose source named no side is shown to the driver, so it must also
 * count: dropping it would read as "no restriction" on a curb that has one.
 */
function appliesToSide(schedule: CleaningSchedule, side: string): boolean {
  return !schedule.side || schedule.side === side;
}

/** All window edges matter, including severity changes hidden by the final end. */
export function nextStreetGuidanceBoundary(schedules: CleaningSchedule[], side: string, now: Date): number {
  const today = toNYCDateKey(now);
  let next = uniqueNYCInstant(addNYCDateKeyDays(today, 1), '00:00').getTime();
  for (const schedule of schedules) {
    if (!appliesToSide(schedule, side) || !schedule.startTime || !schedule.endTime) continue;
    // Legacy/optional meter weekdays must not prevent other valid clocks from
    // being scheduled. The meter evaluator keeps their presentation uncertain.
    if (!Array.isArray(schedule.days) || !schedule.days.length || schedule.days.some(day => !DAY_NAMES.includes(day))) continue;
    const overnight = parseMinutes(schedule.endTime) < parseMinutes(schedule.startTime);
    for (const offset of [-1, 0, 1]) {
      const startKey = addNYCDateKeyDays(today, offset);
      if (!schedule.days.includes(weekdayOfNYCDateKey(startKey))) continue;
      for (const [key, time] of [
        [startKey, schedule.startTime],
        [addNYCDateKeyDays(startKey, overnight ? 1 : 0), schedule.endTime],
      ]) {
        try {
          const instant = uniqueNYCInstant(key, time).getTime();
          if (instant > now.getTime()) next = Math.min(next, instant);
        } catch { /* The evaluator withholds guidance for unresolved endpoints. */ }
      }
    }
  }
  return next;
}

// The furthest-ahead NYC civil day computeSafeUntil's forward search can ever
// inspect (today + this many days, inclusive). Exported so a suspension-fetch
// query can be bounded to exactly this horizon and no further — the two must
// never drift apart, so this is the one place either reads it.
export const MAX_FORWARD_SEARCH_DAYS_AHEAD = 13;

function isSuspendedOnDateKey(dateKey: string, affectsType: string, suspensions: SuspensionDoc[]): boolean {
  return suspensions.some(
    (s) => s.date === dateKey && s.affectsTypes.includes(affectsType),
  );
}

const PROHIBITIVE_TYPES = new Set(['streetCleaning', 'noParking', 'noStanding', 'noStopping']);

function isProhibitive(schedule: CleaningSchedule): boolean {
  const type = schedule.type || 'streetCleaning';
  return PROHIBITIVE_TYPES.has(type);
}

function describeSchedule(sched: CleaningSchedule): string {
  const daysLabel = formatDaysLabel(sched.days);
  if (sched.anytime) return daysLabel ? `${daysLabel} · Anytime` : 'Anytime';
  if (!sched.startTime || !sched.endTime) return daysLabel;
  const [sh, sm] = sched.startTime.split(':').map(Number);
  const [eh, em] = sched.endTime.split(':').map(Number);
  return `${daysLabel} · ${fmtClock(sh, sm)}–${fmtClock(eh, em)}`;
}

const fmtClock = (h: number, m: number) => clockLabel(h, m);

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** A prohibition whose days or clock cannot be read. It exists, so it is never treated as absent. */
function hasReadableWindow(sched: CleaningSchedule): boolean {
  return CLOCK.test(sched.startTime || '') && CLOCK.test(sched.endTime || '')
    && sched.startTime !== sched.endTime
    && Array.isArray(sched.days) && sched.days.length > 0
    && sched.days.every(day => DAY_NAMES.includes(day));
}

function kindOf(sched: CleaningSchedule): CurbRuleType {
  return sched.type || 'streetCleaning';
}

function isHolidaySensitive(sched: CleaningSchedule): boolean {
  const type = kindOf(sched);
  return type === 'streetCleaning';
}

export function computeSafeUntil(
  schedules: CleaningSchedule[],
  parkingSide: string,
  suspensions: SuspensionDoc[],
  now: Date = new Date(),
): SafeUntilResult {
  const sideSchedules = schedules.filter((s) => appliesToSide(s, parkingSide) && isProhibitive(s));

  if (!sideSchedules.length) {
    return { activeNow: false, safeUntil: null, nextDay: null, nextTime: null, scheduleDescription: null, restrictionKind: null };
  }

  const fmt = fmtClock;
  const todayKey = toNYCDateKey(now);

  const anytime = sideSchedules.filter(sched => sched.anytime === true);
  if (anytime.length) {
    const active = [...anytime].sort((a, b) => (
      (a.type === 'noStopping' ? 3 : a.type === 'noStanding' ? 2 : 1)
      - (b.type === 'noStopping' ? 3 : b.type === 'noStanding' ? 2 : 1)
    )).at(-1) || anytime[0];
    return {
      activeNow: true,
      safeUntil: null,
      nextDay: null,
      nextTime: null,
      scheduleDescription: describeSchedule(active),
      restrictionKind: kindOf(active),
      anytime: true,
    };
  }

  const readable = sideSchedules.filter(hasReadableWindow);
  const unreadable = readable.length < sideSchedules.length;
  /**
   * Prohibitions that start on one NYC calendar day. An occurrence whose clock
   * time does not exist or repeats at a DST change is kept apart, as the widest
   * span it could cover.
   */
  const occurrencesStarting = (startKey: string) => {
    const intervals: Array<{ sched: CleaningSchedule; start: Date; end: Date }> = [];
    const unresolved: Array<{ earliest: number; latest: number }> = [];
    for (const sched of readable) {
      if (!sched.days.includes(weekdayOfNYCDateKey(startKey))) continue;
      if (isHolidaySensitive(sched) && isSuspendedOnDateKey(startKey, 'streetCleaning', suspensions)) continue;
      const overnight = parseMinutes(sched.endTime!) < parseMinutes(sched.startTime!);
      const endKey = addNYCDateKeyDays(startKey, overnight ? 1 : 0);
      try {
        intervals.push({
          sched,
          start: uniqueNYCInstant(startKey, sched.startTime!),
          end: uniqueNYCInstant(endKey, sched.endTime!),
        });
      } catch {
        unresolved.push({
          earliest: nycWallClockToInstant(startKey, sched.startTime!).getTime() - 3600000,
          latest: nycWallClockToInstant(endKey, sched.endTime!).getTime() + 3600000,
        });
      }
    }
    return { intervals, unresolved };
  };

  // An overnight occurrence belongs to its start weekday, even after midnight.
  const yesterday = occurrencesStarting(addNYCDateKeyDays(todayKey, -1));
  const today = occurrencesStarting(todayKey);
  const rankedActive = [...yesterday.intervals, ...today.intervals]
    .filter(({ start, end }) => now >= start && now < end);

  /**
   * The first moment no known prohibition applies. A window that adjoins or
   * overlaps the active one moves the end later: "until 9" is wrong when
   * another prohibition starts at 9. Returns null rather than a guess when an
   * unreadable or continuous schedule leaves no provable end.
   */
  const provableEnd = (): Date | null => {
    if (unreadable) return null;
    let end = Math.max(...rankedActive.map(occurrence => occurrence.end.getTime()));
    const intervals = [...yesterday.intervals, ...today.intervals];
    const unresolved = [...yesterday.unresolved, ...today.unresolved];
    for (let daysAhead = 0; daysAhead <= MAX_FORWARD_SEARCH_DAYS_AHEAD; daysAhead++) {
      if (daysAhead > 0) {
        const next = occurrencesStarting(addNYCDateKeyDays(todayKey, daysAhead));
        intervals.push(...next.intervals);
        unresolved.push(...next.unresolved);
      }
      for (let grew = true; grew;) {
        grew = false;
        for (const interval of intervals) {
          if (interval.start.getTime() <= end && interval.end.getTime() > end) {
            end = interval.end.getTime();
            grew = true;
          }
        }
      }
      if (unresolved.some(({ earliest, latest }) => earliest <= end && latest > end)) return null;
      if (toNYCDateKey(new Date(end)) <= addNYCDateKeyDays(todayKey, daysAhead)) return new Date(end);
    }
    return null;
  };
  if (rankedActive.length) {
    const active = rankedActive.sort((a, b) => (
      (a.sched.type === 'noStopping' ? 3 : a.sched.type === 'noStanding' ? 2 : 1)
      - (b.sched.type === 'noStopping' ? 3 : b.sched.type === 'noStanding' ? 2 : 1)
    )).at(-1) || rankedActive[0];
    return {
      activeNow: true,
      // The most severe rule supplies the label, but every connected prohibition
      // must have ended before the displayed restriction end is reached.
      safeUntil: provableEnd(),
      nextDay: null,
      nextTime: null,
      scheduleDescription: describeSchedule(active.sched),
      restrictionKind: kindOf(active.sched),
    };
  }
  const couldStillApply = [...yesterday.unresolved, ...today.unresolved]
    .some(({ latest }) => latest > now.getTime());
  if (unreadable || couldStillApply) throw new Error('Unresolved NYC restriction interval');

  let best: { sched: CleaningSchedule; start: Date; dayName: string } | null = null;
  for (let daysAhead = 0; daysAhead <= MAX_FORWARD_SEARCH_DAYS_AHEAD; daysAhead++) {
    const candidateKey = addNYCDateKeyDays(todayKey, daysAhead);
    const dayName = weekdayOfNYCDateKey(candidateKey);
    for (const sched of readable) {
      if (!sched.days.includes(dayName)) continue;
      if (isHolidaySensitive(sched) && isSuspendedOnDateKey(candidateKey, 'streetCleaning', suspensions)) continue;
      // Every reading of an ambiguous clock time is within an hour of this one.
      if (nycWallClockToInstant(candidateKey, sched.startTime!).getTime() + 3600000 <= now.getTime()) continue;
      const start = uniqueNYCInstant(candidateKey, sched.startTime!);
      if (start <= now) continue;
      if (!best || start.getTime() < best.start.getTime()) best = { sched, start, dayName };
    }
    if (best) break;
  }
  if (!best) {
    return {
      activeNow: false,
      safeUntil: null,
      nextDay: null,
      nextTime: null,
      scheduleDescription: describeSchedule(sideSchedules[0]),
      restrictionKind: kindOf(sideSchedules[0]),
    };
  }
  const [h, m] = best.sched.startTime!.split(':').map(Number);
  const fullDay = FULL_DAY_NAMES[DAY_NAMES.indexOf(best.dayName)];
  return {
    activeNow: false,
    safeUntil: best.start,
    nextDay: fullDay,
    nextTime: fmt(h, m),
    scheduleDescription: describeSchedule(best.sched),
    restrictionKind: kindOf(best.sched),
  };
}

// ─── Block Complexity ─────────────────────────────────────────────────────────

export function getBlockComplexity(ruleCount: number): 'simple' | 'moderate' | 'complex' {
  if (ruleCount <= 1) return 'simple';
  if (ruleCount <= 3) return 'moderate';
  return 'complex';
}
