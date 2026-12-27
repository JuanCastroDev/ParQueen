import { checkLocationPermission, getCurrentPosition } from './geolocation';
import { distanceKm } from './nearbyFeed';

/**
 * What the Sign Scanner needs to know about the parked car (approved C8). A sign is compared with
 * parking only after the driver says it is at their car; nothing here changes the parking session.
 */
const KEY = 'pq_session_cleaning';

/** The parking sheet's own street-cleaning answer for one session. */
export interface SessionCleaning {
  sessionId: string;
  /** null: the sheet could not establish a next cleaning. */
  nextCleaningAt: number | null;
  /** true only once ParQueen's own cleaning alert for that time was saved. */
  alertSet: boolean;
}

export function readSessionCleaning(sessionId: string): SessionCleaning | null {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || 'null') as SessionCleaning | null;
    return value && value.sessionId === sessionId ? value : null;
  } catch { return null; }
}

function write(value: SessionCleaning): void {
  try { localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* the scanner then compares nothing */ }
}

export function rememberSessionCleaning(sessionId: string, nextCleaningAt: Date | null): void {
  const at = nextCleaningAt ? nextCleaningAt.getTime() : null;
  const previous = readSessionCleaning(sessionId);
  write({ sessionId, nextCleaningAt: at, alertSet: previous?.nextCleaningAt === at && previous.alertSet });
}

export function markSessionAlert(sessionId: string, alertSet: boolean): void {
  const previous = readSessionCleaning(sessionId);
  if (previous) write({ ...previous, alertSet });
}

export type SignComparison = 'unavailable' | 'same' | 'differs' | 'additional' | 'none';

const SAME_MS = 60_000;

/** One posted time against one schedule. v1 reads no more than that, so neither does this. */
export function compareSignWithParking(
  sign: { rule: 'street-cleaning' | 'posted-restriction'; status: string; startsAt: number | null; endsAt: number | null },
  cleaning: SessionCleaning | null,
  readAt: number,
): SignComparison {
  if (!cleaning || cleaning.nextCleaningAt === null) return 'unavailable';
  if (sign.rule !== 'street-cleaning') {
    return sign.status !== 'YES' || sign.startsAt !== null || sign.endsAt !== null ? 'additional' : 'none';
  }
  // A window already running cannot be matched against the *next* cleaning.
  if (sign.startsAt === null || sign.startsAt <= readAt) return 'none';
  return Math.abs(sign.startsAt - cleaning.nextCleaningAt) < SAME_MS ? 'same' : 'differs';
}

/** Beyond this, after allowing for the fix's own uncertainty, the photo was not taken at the car. */
export const ELSEWHERE_METERS = 150;

export interface PhoneFix { lat: number; lng: number; accuracy: number }

/**
 * Metres between the phone and the parked car when that is clearly too far, otherwise null. A sign
 * nearby is never taken as proof that it applies; only a sign clearly elsewhere is ruled out.
 */
export function metersElsewhere(car: { lat: number; lng: number }, phone: PhoneFix | null): number | null {
  if (!phone || !Number.isFinite(phone.accuracy)) return null;
  const meters = distanceKm(car.lat, car.lng, phone.lat, phone.lng) * 1000;
  return meters - phone.accuracy > ELSEWHERE_METERS ? Math.round(meters) : null;
}

/** The phone's position now, only if location is already allowed. Never asks, never leaves the phone. */
export async function currentFixIfAllowed(): Promise<PhoneFix | null> {
  try {
    if ((await checkLocationPermission()).status !== 'granted') return null;
    const { coords } = await getCurrentPosition({ enableHighAccuracy: true, timeout: 8_000, maximumAge: 30_000 });
    return { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy ?? Infinity };
  } catch {
    return null;
  }
}
