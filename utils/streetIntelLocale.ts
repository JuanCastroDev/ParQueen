/**
 * Day, clock and date wording for Street Intelligence, in the app language.
 * Every instant is rendered on New York's clock, never the device's.
 */
export type StreetIntelLang = 'en' | 'es';

const TIME_ZONE = 'America/New_York';
const LOCALE: Record<StreetIntelLang, string> = { en: 'en-US', es: 'es-US' };

/** i18n keeps <html lang> in step with the chosen language, so it is the one source read here. */
export function streetIntelLang(): StreetIntelLang {
  return typeof document !== 'undefined' && document.documentElement?.lang === 'es' ? 'es' : 'en';
}

const ES_DAYS: Record<string, string> = {
  Mon: 'lun', Tue: 'mar', Wed: 'mié', Thu: 'jue', Fri: 'vie', Sat: 'sáb', Sun: 'dom',
};

/** "Mon & Thu" / "lun y jue". */
export function joinDayLabels(days: readonly string[], lang: StreetIntelLang = streetIntelLang()): string {
  if (lang === 'en') return days.join(' & ');
  const names = days.map(day => ES_DAYS[day] ?? day);
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
}

/** 24-hour parts to "8:30 AM" / "8:30 a.m.". Whole hours drop ":00". */
export function clockLabel(hour: number, minute: number, lang: StreetIntelLang = streetIntelLang()): string {
  const half = hour >= 12 ? (lang === 'es' ? 'p.m.' : 'PM') : (lang === 'es' ? 'a.m.' : 'AM');
  const clock = minute === 0 ? `${hour % 12 || 12}` : `${hour % 12 || 12}:${String(minute).padStart(2, '0')}`;
  return `${clock}\u0020${half}`;
}

export function formatNYCTime(date: Date, lang: StreetIntelLang = streetIntelLang()): string {
  return date.toLocaleTimeString(LOCALE[lang], { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit' });
}

/** "Mon, Aug 31 at 8:30 AM" / "lun, 31 ago, 8:30 a.m.". */
export function formatNYCDateTime(date: Date, lang: StreetIntelLang = streetIntelLang()): string {
  const day = date.toLocaleDateString(LOCALE[lang], {
    timeZone: TIME_ZONE, weekday: 'short', month: 'short', day: 'numeric',
  });
  return lang === 'es' ? `${day}, ${formatNYCTime(date, lang)}` : `${day} at ${formatNYCTime(date, lang)}`;
}
