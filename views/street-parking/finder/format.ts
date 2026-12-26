import { getLang, t } from '../../../i18n';
import { getPingPhase, timestampToMillis, type PingTiming } from '../../../utils/pingLifecycle';

/** Copy and formatting shared by the finder screens (claim, arrival, Nearby, lists). */

const MIN = 60_000;
const es = () => getLang() === 'es';
const locale = () => (es() ? 'es-US' : 'en-US');

/**
 * Finder copy. Spanish times end in "p. m.", so a sentence that ends with one
 * must not get a second period, and one o'clock takes "la", not "las".
 */
export function ft(key: string, params?: Record<string, string | number>): string {
  const value = t(`finder.${key}`, params);
  return es()
    ? value.replace(/([ap]\.\s?m\.)\./g, '$1').replace(/\blas (?=1:)/g, 'la ')
    : value;
}

export const fmtTime = (ms: number): string =>
  new Date(ms).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });

export function durText(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? ft('dur_hr_min', { h, m }) : ft('dur_hr', { h });
}

const minutesUntil = (ms: number, nowMs: number) => Math.max(0, Math.ceil((ms - nowMs) / MIN));

/** "18 min left", for text that follows something else in the same line. */
export const leftInline = (ms: number, nowMs: number) => ft('left_inline', { time: durText(minutesUntil(ms, nowMs)) });

/** Claim timer: minutes, then m:ss for the last ten minutes. */
export function timerText(ms: number, nowMs: number): string {
  const left = Math.max(0, ms - nowMs);
  if (left >= 10 * MIN) return ft('left', { time: durText(Math.ceil(left / MIN)) });
  const seconds = Math.ceil(left / 1000);
  return ft('left', { time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` });
}

export function agoText(ms: number, nowMs: number): string {
  const minutes = Math.max(0, Math.round((nowMs - ms) / MIN));
  return minutes < 1 ? ft('just_now') : ft('ago', { time: durText(minutes) });
}

export const inText = (ms: number, nowMs: number) =>
  (ms <= nowMs ? ft('now') : ft('in_time', { time: durText(minutesUntil(ms, nowMs)) }));

/** US units in both languages: the app stores and shows the search radius in miles. */
export function distText(km: number): string {
  const miles = km * 0.621371;
  if (miles < 0.1) return `${Math.max(10, Math.round((km * 3280.84) / 10) * 10)} ft`;
  return `${miles.toFixed(1)} mi`;
}

export const feetText = (meters: number): string => {
  const feet = meters * 3.28084;
  return feet >= 528 ? distText(meters / 1000) : `${Math.max(10, Math.round(feet / 10) * 10)} ft`;
};

// Vehicle and title values are stored in English. Known ones are shown in the
// app language; anything else is shown as the driver typed it.
const COLOR_ES: Record<string, string> = {
  white: 'blanco', black: 'negro', silver: 'plateado', gray: 'gris', grey: 'gris', blue: 'azul', red: 'rojo',
  green: 'verde', yellow: 'amarillo', orange: 'naranja', brown: 'marrón', gold: 'dorado', beige: 'beige', purple: 'morado',
};
const TYPE_ES: Record<string, string> = {
  suv: 'SUV', sedan: 'Sedán', hatchback: 'Hatchback', truck: 'Camioneta', van: 'Furgoneta', coupe: 'Cupé',
  minivan: 'Minivan', convertible: 'Convertible', motorcycle: 'Motocicleta', wagon: 'Familiar',
};
export function vehicleText(vehicle: { color?: string | null; brand?: string | null; type?: string | null }): string {
  const { color, brand, type } = vehicle;
  if (!es()) return [color, brand, type].filter(Boolean).join(' ');
  return [
    type ? TYPE_ES[type.toLowerCase()] ?? type : null,
    brand,
    color ? COLOR_ES[color.toLowerCase()] ?? color : null,
  ].filter(Boolean).join(' ');
}

const TITLE_ES: Record<string, string> = {
  Newcomer: 'Recién llegado', 'Trusted Driver': 'Conductor de confianza', 'Street Scout': 'Explorador de calles',
  'Neighborhood Guide': 'Guía del barrio', 'Parking Expert': 'Experto en estacionamiento', 'Block Captain': 'Capitán de cuadra',
  'Parking Veteran': 'Veterano del estacionamiento', 'Urban Legend': 'Leyenda urbana',
};
/** A driver with no earned title shows none. */
export const titleText = (title?: string | null): string => (title ? (es() ? TITLE_ES[title] ?? title : title) : '');

/** Live claim window (functions/claimSpot.js): the estimate plus five minutes, at most fifteen. */
export const claimWindowMinutes = (etaMinutes: number) => Math.min(etaMinutes + 5, 15);

/** Scheduled hold (functions/claimSpot.js): reminder 20 min before departure if still ahead, release 10 min after. */
export function scheduledHold(departureMs: number, nowMs: number) {
  const reminder = departureMs - 20 * MIN;
  return { reminderAtMs: reminder > nowMs ? reminder : null, releaseAtMs: departureMs + 10 * MIN };
}

export const spotAddressOf = (spot: { address?: string | null; title?: string | null }): string =>
  (spot.address || spot.title || '').trim() || ft('address_unknown');

export const driverNameOf = (name?: string | null): string => (name || '').trim() || ft('driver');

export interface OrderableSpot extends PingTiming { lat: number; lng: number }

/** Available now, nearest first; then upcoming, soonest first. */
export function orderSpots<T extends OrderableSpot>(spots: T[], nowMs: number, distanceKm: (spot: T) => number | null) {
  const far = Number.POSITIVE_INFINITY;
  const available: T[] = [];
  const upcoming: T[] = [];
  for (const spot of spots) (getPingPhase(spot, nowMs) === 'scheduled' ? upcoming : available).push(spot);
  available.sort((a, b) => (distanceKm(a) ?? far) - (distanceKm(b) ?? far)
    || timestampToMillis(b.reportedAt) - timestampToMillis(a.reportedAt));
  upcoming.sort((a, b) => timestampToMillis(a.reportedAt) - timestampToMillis(b.reportedAt));
  return { available, upcoming };
}
