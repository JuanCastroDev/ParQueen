import type { SignAnalysisResult } from '../../services/geminiService';
import type { Lang } from '../../i18n';
import type { ReminderRule } from '../../utils/scannerReminders';
import { addNYCDateKeyDays, toNYCDateKey, uniqueNYCInstant, weekdayOfNYCDateKey } from '../../utils/streetIntelligence';

/**
 * Pure rules that turn an analyzeSign v1 answer into the result screen. v1 has a verdict, one
 * sentence and at most two times; it does not say which kind of rule it read, how many signs there
 * were, or whether a rule is suspended. Whatever it leaves open is shown as open.
 *
 * Red only when a posted prohibition is in effect. Amber when something is unresolved. There is no
 * green: no reading of a photo is permission to park.
 */
export type Tone = 'red' | 'amber' | 'blue' | 'neutral';
export type SignReadingResult = SignAnalysisResult & { status: 'YES' | 'NO' | 'CONDITIONAL' };

/** Times outside this range are not about this visit. */
const MAX_AHEAD_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_BEHIND_MS = 36 * 60 * 60 * 1000;
const ISO = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * A model timestamp as an instant, or null. Posted hours are New York wall-clock hours, so a time
 * is used only if it has no offset or New York's own. "11:30Z" is usually 11:30 New York with the
 * wrong suffix; showing either guess could be hours off, so it is dropped.
 */
export function parseSignTime(value: string | null | undefined, now: number): number | null {
  const match = ISO.exec((value ?? '').trim());
  if (!match) return null;
  const [, date, time, offset] = match;
  try {
    const at = uniqueNYCInstant(date, time).getTime();
    if (offset && Date.parse(`${date}T${time}:00${offset}`) !== at) return null;
    return at - now <= MAX_AHEAD_MS && now - at <= MAX_BEHIND_MS ? at : null;
  } catch {
    return null; // not a real New York time (impossible date, or the hour the clocks change)
  }
}

// English, and the Spanish words the answer uses when the app is in Spanish.
const CLEANING = /\b(street[\s-]?(cleaning|sweeping)|clean(ing|ed)?|sweep(ing|er)?|broom|alternate[\s-]side|ASP|limpieza|limpian?|barrido|barren|barredora|estacionamiento alterno|lados? alternos?)\b/i;

/** The six New York City major legal holidays, when many posted rules are not in effect. */
export function majorLegalHoliday(dateKey: string): string | null {
  const [, month, day] = dateKey.split('-').map(Number);
  const weekday = weekdayOfNYCDateKey(dateKey);
  if (month === 1 && day === 1) return 'new_year';
  if (month === 5 && day >= 25 && weekday === 'Mon') return 'memorial';
  if (month === 7 && day === 4) return 'independence';
  if (month === 9 && day <= 7 && weekday === 'Mon') return 'labor';
  if (month === 11 && day >= 22 && day <= 28 && weekday === 'Thu') return 'thanksgiving';
  if (month === 12 && day === 25) return 'christmas';
  return null;
}

export interface SignFacts {
  status: SignReadingResult['status'];
  rule: ReminderRule;
  startsAt: number | null;
  endsAt: number | null;
}

/** Everything the screen needs from the answer, read once when it arrives. */
export function readFacts(result: SignReadingResult, now: number): SignFacts {
  let startsAt = parseSignTime(result.restrictionStartsAt, now);
  let endsAt = parseSignTime(result.restrictionEndsAt, now);
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) startsAt = endsAt = null;
  const text = `${result.explanation} ${result.actionableAdvice ?? ''}`;
  return { status: result.status, rule: CLEANING.test(text) ? 'street-cleaning' : 'posted-restriction', startsAt, endsAt };
}

export type SignCase =
  | 'prohibited-now' | 'prohibited-holiday' | 'prohibited-times-differ'
  | 'cleaning-now' | 'cleaning-next' | 'cleaning-unclear' | 'cleaning-suspended'
  | 'next' | 'started' | 'ended' | 'nothing-now' | 'depends';

export interface SignStatus {
  case: SignCase;
  tone: Tone;
  /** The posted time worth showing large. */
  time: { label: 'starts' | 'until' | 'hours'; from: number | null; to: number | null } | null;
}

const TONES: Record<SignCase, Tone> = {
  'prohibited-now': 'red',
  'prohibited-holiday': 'amber', 'prohibited-times-differ': 'amber',
  'cleaning-now': 'amber', 'cleaning-next': 'amber', 'cleaning-unclear': 'amber', 'cleaning-suspended': 'neutral',
  next: 'blue', started: 'amber', ended: 'neutral', 'nothing-now': 'neutral', depends: 'amber',
};

/** Re-evaluated as time passes, so an open result never keeps claiming "now" after the window ends. */
export function describeSign(facts: SignFacts, now: number, suspended = false): SignStatus {
  const { status, startsAt, endsAt } = facts;
  const upcoming = startsAt !== null && startsAt > now;
  const over = endsAt !== null && endsAt <= now;
  const time: SignStatus['time'] = upcoming ? { label: 'starts', from: startsAt, to: endsAt }
    : endsAt === null || over ? null
    : startsAt === null ? { label: 'until', from: null, to: endsAt }
    : { label: 'hours', from: startsAt, to: endsAt };
  const as = (c: SignCase): SignStatus => ({ case: c, tone: TONES[c], time });

  if (over) return as('ended');
  if (facts.rule === 'street-cleaning') {
    if (suspended) return as('cleaning-suspended');
    if (upcoming) return as('cleaning-next');
    if (startsAt !== null || status === 'NO') return as('cleaning-now');
    return as('cleaning-unclear');
  }
  if (status === 'NO') {
    if (upcoming) return as('prohibited-times-differ');
    return as(majorLegalHoliday(toNYCDateKey(new Date(now))) ? 'prohibited-holiday' : 'prohibited-now');
  }
  if (upcoming) return as(status === 'YES' ? 'next' : 'depends');
  if (startsAt !== null) return as('started');
  return as(status === 'YES' ? 'nothing-now' : 'depends');
}

/* ── Formatting: always New York time, because posted hours are ─────────────── */

const ZONE = 'America/New_York';
const localeFor = (lang: Lang) => (lang === 'es' ? 'es-US' : 'en-US');
/** ICU writes "11:30 a. m." with narrow spaces; the approved copy is "11:30 a.m.". */
const tidy = (s: string) => s.replace(/[\u202f\u00a0]/g, ' ').replace(/([ap])\. m\./g, '$1.m.');

export const formatClock = (at: number, lang: Lang): string =>
  tidy(new Intl.DateTimeFormat(localeFor(lang), { hour: 'numeric', minute: '2-digit', timeZone: ZONE }).format(at));

export function formatRange(from: number, to: number, lang: Lang): string {
  const [a, b] = [formatClock(from, lang), formatClock(to, lang)];
  // "11:30 AM–1:00 PM", but "8:30–10:00 AM"
  return lang === 'en' && a.slice(-2) === b.slice(-2) ? `${a.slice(0, -3)}–${b}` : `${a}–${b}`;
}

export function formatDate(at: number, lang: Lang): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat(localeFor(lang), {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: ZONE,
  }).formatToParts(at).map(p => [p.type, p.value.replace(/\.$/, '')]));
  return lang === 'es' ? `${parts.weekday}, ${parts.day} ${parts.month}` : `${parts.weekday}, ${parts.month} ${parts.day}`;
}

export const isSameNewYorkDay = (a: number, b: number) => toNYCDateKey(new Date(a)) === toNYCDateKey(new Date(b));
export const isNextNewYorkDay = (at: number, now: number) =>
  toNYCDateKey(new Date(at)) === addNYCDateKeyDays(toNYCDateKey(new Date(now)), 1);

/** Recent-scan timestamp: a time today, "Yesterday", else a short date. */
export function formatScanTime(ts: number, now: number, lang: Lang): string {
  if (isSameNewYorkDay(ts, now)) return formatClock(ts, lang);
  if (isNextNewYorkDay(now, ts)) {
    const word = new Intl.RelativeTimeFormat(localeFor(lang), { numeric: 'auto' }).format(-1, 'day');
    return word[0].toLocaleUpperCase() + word.slice(1);
  }
  return formatDate(ts, lang);
}

/** A reminder is offered only for a posted start that is still ahead and not in doubt. */
export const reminderOffered = (status: SignStatus): boolean =>
  status.case === 'next' || status.case === 'cleaning-next';
