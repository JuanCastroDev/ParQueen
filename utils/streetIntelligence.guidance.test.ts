import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeSafeUntil, nextStreetGuidanceBoundary, type CleaningSchedule, type SuspensionDoc,
} from './streetIntelligence';
import { formatDaysLabel } from './streetIntelDays';
import { formatNYCDateTime, formatNYCTime, streetIntelLang } from './streetIntelLocale';
import { formatMaxStay, formatMeterStatus, formatMeterWindowLabel, formatRestrictionEnd } from './streetIntelMeter';

const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const rule = (startTime: string, endTime: string, over: Partial<CleaningSchedule> = {}): CleaningSchedule => ({
  side: 'North', days: ['Tue'], startTime, endTime, type: 'noParking', ...over,
});
const at = (instant: string, rules: CleaningSchedule[], suspensions: SuspensionDoc[] = []) =>
  computeSafeUntil(rules, 'North', suspensions, new Date(instant));
const end = (instant: string, rules: CleaningSchedule[], suspensions: SuspensionDoc[] = []) =>
  at(instant, rules, suspensions).safeUntil?.toISOString() ?? null;

afterEach(() => vi.unstubAllGlobals());

describe('the end of an active restriction', () => {
  const first = rule('08:00', '09:00');
  it('runs through a prohibition that starts exactly when the active one ends', () => {
    const rules = [first, rule('09:00', '12:00', { type: 'noStanding' })];
    for (const order of [rules, [...rules].reverse()]) {
      const result = at('2026-12-08T08:30:00-05:00', order);
      expect(result).toMatchObject({ activeNow: true, restrictionKind: 'noParking' });
      expect(result.safeUntil?.toISOString()).toBe('2026-12-08T17:00:00.000Z');
    }
  });

  it('runs through an overlap that is not active yet, and stops at a real gap', () => {
    expect(end('2026-12-08T08:30:00-05:00', [first, rule('08:45', '10:00')])).toBe('2026-12-08T15:00:00.000Z');
    expect(end('2026-12-08T08:30:00-05:00', [first, rule('09:01', '10:00')])).toBe('2026-12-08T14:00:00.000Z');
  });

  it('crosses midnight and the new year into the next day\'s prohibition', () => {
    expect(end('2026-12-31T23:00:00-05:00', [
      rule('22:00', '06:00', { days: ['Thu'] }), rule('06:00', '10:00', { days: ['Fri'] }),
    ])).toBe('2027-01-01T15:00:00.000Z');
  });

  it('gives no end for a restriction that never lifts', () => {
    const result = at('2026-12-08T08:30:00-05:00', [
      rule('07:00', '19:00', { days: WEEK }), rule('19:00', '07:00', { days: WEEK }),
    ]);
    expect(result).toMatchObject({ activeNow: true, safeUntil: null });
  });

  it('does not extend through street cleaning that is suspended that day', () => {
    const rules = [first, rule('09:00', '10:30', { type: 'streetCleaning' })];
    const suspended: SuspensionDoc = {
      id: 's', cityId: 'nyc', date: '2026-12-08', type: 'holiday', label: 'x', affectsTypes: ['streetCleaning'], source: 'admin',
    };
    expect(end('2026-12-08T08:30:00-05:00', rules)).toBe('2026-12-08T15:30:00.000Z');
    expect(end('2026-12-08T08:30:00-05:00', rules, [suspended])).toBe('2026-12-08T14:00:00.000Z');
  });

  it('gives no end when a connected window has no unique clock time at a DST change', () => {
    const night = rule('22:00', '06:00', { days: ['Sat'] });
    expect(end('2026-03-07T23:00:00-05:00', [night, rule('02:30', '08:00', { days: ['Sun'] })])).toBeNull();
    expect(end('2026-03-07T23:00:00-05:00', [night, rule('02:30', '04:00', { days: ['Sun'] })])).toBe('2026-03-08T10:00:00.000Z');
  });
});

describe('a restriction that exists but cannot be read', () => {
  it.each<[string, Partial<CleaningSchedule>]>([
    ['a missing start', { startTime: undefined }],
    ['a missing end', { endTime: undefined }],
    ['an impossible clock', { startTime: '25:00' }],
    ['no length', { endTime: '08:00' }],
    ['no days', { days: [] }],
    ['an unknown day', { days: ['Tue', 'Holiday'] }],
  ])('withholds guidance for %s instead of reporting no restriction', (_label, over) => {
    const broken = rule('08:00', '09:00', over);
    expect(() => at('2026-12-08T10:00:00-05:00', [broken])).toThrow();
    expect(() => at('2026-12-08T10:00:00-05:00', [broken, rule('14:00', '15:00')])).toThrow();
    // What is known to apply is still shown, without an end that the broken rule could move.
    expect(at('2026-12-08T14:30:00-05:00', [broken, rule('14:00', '15:00')]))
      .toMatchObject({ activeNow: true, safeUntil: null });
  });

  it('ignores an unreadable rule for the other side', () => {
    expect(at('2026-12-08T10:00:00-05:00', [rule('25:00', '09:00', { side: 'South' })]).activeNow).toBe(false);
  });
});

describe('a restriction with no named side', () => {
  const sideless = rule('08:00', '09:00', { side: '' });
  it('applies to the parked side and wakes the card at its edges', () => {
    expect(at('2026-12-08T08:30:00-05:00', [sideless]).activeNow).toBe(true);
    expect(at('2026-12-08T07:00:00-05:00', [sideless]).nextTime).toBe('8 AM');
    expect(nextStreetGuidanceBoundary([sideless], 'North', new Date('2026-12-08T07:00:00-05:00')))
      .toBe(Date.parse('2026-12-08T08:00:00-05:00'));
  });
});

describe('daylight saving changes', () => {
  it.each([
    ['spring', '2026-03-08T10:00:00-04:00', '02:30', '04:00', '2026-03-15T06:30:00.000Z'],
    ['autumn', '2026-11-01T10:00:00-05:00', '01:30', '03:00', '2026-11-08T06:30:00.000Z'],
  ])('resumes guidance once the ambiguous %s window has passed', (_name, instant, startTime, endTime, next) => {
    expect(end(instant, [rule(startTime, endTime, { days: ['Sun'] })])).toBe(next);
    expect(end(instant.replace('T10', 'T23'), [rule(startTime, endTime, { days: ['Sun'] })])).toBe(next);
  });

  it('keeps New York clock time across both changes', () => {
    const morning = [rule('08:30', '10:00', { days: ['Mon'] })];
    expect(end('2026-03-07T12:00:00-05:00', morning)).toBe('2026-03-09T12:30:00.000Z');
    expect(end('2026-10-31T12:00:00-04:00', morning)).toBe('2026-11-02T13:30:00.000Z');
  });
});

describe('Street Intelligence wording follows the app language', () => {
  const meter = { side: 'North', days: ['Mon', 'Thu'], startTime: '08:30', endTime: '19:00' };
  const monday = new Date('2026-12-07T10:00:00-05:00');

  it('reads the language i18n put on the document', () => {
    expect(streetIntelLang()).toBe('en');
    vi.stubGlobal('document', { documentElement: { lang: 'es' } });
    expect(streetIntelLang()).toBe('es');
    expect(formatMeterWindowLabel(meter)).toBe('lun y jue · 8:30 a.m.–7 p.m.');
    expect(computeSafeUntil([rule('08:00', '09:00')], 'North', [], monday).scheduleDescription).toBe('mar · 8 a.m.–9 a.m.');
  });

  it('has a Spanish form for every label', () => {
    expect(formatDaysLabel(WEEK, 'es')).toBe('Todos los días');
    expect(formatDaysLabel(['Mon', 'Tue', 'Wed'], 'es')).toBe('lun, mar y mié');
    expect(formatDaysLabel(['Sat'], 'es')).toBe('sáb');
    expect(formatMeterStatus([meter], monday, 'es')).toBe('Parquímetro activo · hasta 7 p.m.');
    expect(formatMeterStatus([meter], new Date('2026-12-07T20:00:00-05:00'), 'es')).toBe('Parquímetro inactivo en este momento');
    expect(formatMeterStatus([], monday, 'es')).toBe('Estacionamiento con parquímetro');
    expect(formatMaxStay(120, 'es')).toBe('2 h máximo');
    expect(formatMaxStay(90, 'es')).toBe('90 min máximo');
  });

  it('keeps English unchanged and always uses the New York clock', () => {
    const start = new Date('2026-08-31T12:30:00Z');
    expect(formatNYCDateTime(start, 'en')).toBe('Mon, Aug 31 at 8:30 AM');
    expect(formatNYCDateTime(start, 'es')).toMatch(/^lun, 31 (de )?ago, 8:30\sa\.m\.$/);
    expect(formatNYCTime(start, 'en')).toBe('8:30 AM');
  });

  it('names the date when the end is past the next occurrence of that clock time', () => {
    expect(formatRestrictionEnd(new Date('2026-12-08T06:00:00-05:00'), monday, 'en')).toBe('6:00 AM');
    expect(formatRestrictionEnd(new Date('2026-12-09T06:00:00-05:00'), monday, 'en')).toBe('Wed, Dec 9 at 6:00 AM');
    expect(formatRestrictionEnd(new Date('2026-12-09T06:00:00-05:00'), monday, 'es')).toMatch(/^mié, 9 (de )?dic, 6:00\sa\.m\.$/);
  });
});
