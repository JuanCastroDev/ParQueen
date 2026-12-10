import { describe, expect, it } from 'vitest';
import { computeSafeUntil, type CleaningSchedule, type SuspensionDoc } from './streetIntelligence';

const night: CleaningSchedule = { type: 'noStanding', side: 'North', days: ['Mon'], startTime: '22:00', endTime: '06:00' };
const evaluate = (instant: string, rules = [night], suspensions: SuspensionDoc[] = []) =>
  computeSafeUntil(rules, 'North', suspensions, new Date(instant));

describe('SI-01 NYC overnight intervals', () => {
  it.each([
    ['2026-12-07T21:59:00-05:00', false],
    ['2026-12-07T22:00:00-05:00', true],
    ['2026-12-07T23:00:00-05:00', true],
    ['2026-12-08T00:00:00-05:00', true],
    ['2026-12-08T01:00:00-05:00', true],
    ['2026-12-08T05:59:00-05:00', true],
    ['2026-12-08T06:00:00-05:00', false],
    ['2026-12-08T07:00:00-05:00', false],
  ])('%s has activeNow %s', (instant, active) => {
    const result = evaluate(instant);
    expect(result.activeNow).toBe(active);
    expect(result.safeUntil?.toISOString()).toBe(active
      ? '2026-12-08T11:00:00.000Z'
      : instant.includes('21:59') ? '2026-12-08T03:00:00.000Z' : '2026-12-15T03:00:00.000Z');
  });

  it.each([
    ['Sun', '2026-12-07T01:00:00-05:00', '2026-12-07T11:00:00.000Z'],
    ['Thu', '2027-01-01T01:00:00-05:00', '2027-01-01T11:00:00.000Z'],
    ['Sat', '2026-03-08T03:30:00-04:00', '2026-03-08T10:00:00.000Z'],
    ['Sat', '2026-11-01T01:30:00-04:00', '2026-11-01T11:00:00.000Z'],
    ['Sat', '2026-11-01T01:30:00-05:00', '2026-11-01T11:00:00.000Z'],
  ])('handles %s rollover at %s', (day, instant, end) => {
    const result = evaluate(instant, [{ ...night, days: [day] }]);
    expect(result.activeNow).toBe(true);
    expect(result.safeUntil?.toISOString()).toBe(end);
  });

  it('handles daily windows without treating daytime as restricted', () => {
    const daily = [{ ...night, days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] }];
    expect(evaluate('2026-12-08T01:00:00-05:00', daily).activeNow).toBe(true);
    const day = evaluate('2026-12-08T07:00:00-05:00', daily);
    expect(day.activeNow).toBe(false);
    expect(day.safeUntil?.toISOString()).toBe('2026-12-09T03:00:00.000Z');
  });

  it('uses the occurrence start date for ASP suspension, without suspending no-standing', () => {
    const holiday: SuspensionDoc = { id: 'h', cityId: 'nyc', date: '2026-12-07', type: 'holiday', label: 'test', affectsTypes: ['streetCleaning'], source: 'admin' };
    const cleaning = [{ ...night, type: 'streetCleaning' as const }];
    expect(evaluate('2026-12-08T01:00:00-05:00', cleaning).activeNow).toBe(true);
    expect(evaluate('2026-12-08T01:00:00-05:00', cleaning, [holiday]).activeNow).toBe(false);
    expect(evaluate('2026-12-08T01:00:00-05:00', [night], [holiday]).activeNow).toBe(true);
    expect(evaluate('2026-12-08T01:00:00-05:00', cleaning, [{ ...holiday, date: '2026-12-08' }]).activeNow).toBe(true);
  });

  it('keeps overlapping daytime restrictions active after the night ends and preserves precedence', () => {
    const day: CleaningSchedule = { ...night, days: ['Tue'], startTime: '05:00', endTime: '08:00', type: 'noStopping' };
    for (const instant of ['2026-12-08T05:30:00-05:00', '2026-12-08T06:00:00-05:00', '2026-12-08T07:00:00-05:00']) {
      const result = evaluate(instant, [night, day]);
      expect(result.activeNow).toBe(true);
      expect(result.restrictionKind).toBe('noStopping');
      expect(result.safeUntil?.toISOString()).toBe('2026-12-08T13:00:00.000Z');
    }
    expect(evaluate('2026-12-08T08:00:00-05:00', [night, day]).activeNow).toBe(false);
  });

  it.each([
    ['2026-03-08T01:00:00-05:00', '02:30', '04:00'],
    ['2026-11-01T00:30:00-04:00', '01:30', '03:00'],
    ['2026-11-01T01:45:00-05:00', '01:30', '03:00'],
  ])('withholds guidance for unresolved DST endpoints at %s', (instant, startTime, endTime) => {
    expect(() => evaluate(instant, [{ ...night, days: ['Sun'], startTime, endTime }])).toThrow();
  });

  it('gives a proven active overnight restriction precedence over an uncertain future start', () => {
    const rules: CleaningSchedule[] = [
      { ...night, days: ['Sat'] },
      { ...night, days: ['Sun'], startTime: '02:30', endTime: '04:00' },
    ];
    const result = evaluate('2026-03-07T23:00:00-05:00', rules);
    expect(result.activeNow).toBe(true);
    expect(result.safeUntil?.toISOString()).toBe('2026-03-08T10:00:00.000Z');
  });
});

describe('T922 overlapping active restriction ends', () => {
  it.each(['noStanding', 'noStopping'] as const)('uses the last active end with a %s rule, independent of order', type => {
    const longer: CleaningSchedule = { ...night, days: ['Tue'], startTime: '00:00', endTime: '08:00' };
    const shorter: CleaningSchedule = { ...night, type };
    for (const rules of [[longer, shorter], [shorter, longer]]) {
      const result = evaluate('2026-12-08T01:00:00-05:00', rules);
      expect(result.activeNow).toBe(true);
      expect(result.restrictionKind).toBe(type);
      expect(result.safeUntil?.toISOString()).toBe('2026-12-08T13:00:00.000Z');
    }
  });
});
