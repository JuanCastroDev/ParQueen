import { describe, expect, it } from 'vitest';
import { computeSafeUntil, nextStreetGuidanceBoundary } from './streetIntelligence';
import { formatMeterWindowLabel, formatMaxStay, formatMeterStatus, isMeterWindowActive } from './streetIntelMeter';
import { countUsableStreetIntelligence, shouldCallEmptyCacheRefresh } from './streetIntelRefresh';

const METER = [{ side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], startTime: '09:00', endTime: '19:00' }];
const CLEANING = [{ side: 'West', days: ['Mon', 'Thu'], startTime: '08:30', endTime: '09:00' }];

describe('meter copy and SAFE UNTIL isolation', () => {
  it('M. ordinary meter hours do not change SAFE UNTIL', () => {
    const now = new Date('2026-08-24T10:00:00-04:00');
    const cleaningOnly = computeSafeUntil(CLEANING, 'West', [], now);
    const ifMetersWereCleaning = computeSafeUntil([...CLEANING, ...METER], 'West', [], now);
    expect(cleaningOnly.activeNow).toBe(false);
    expect(ifMetersWereCleaning.activeNow).toBe(true);
    expect(cleaningOnly.scheduleDescription).toContain('8:30');
    expect(cleaningOnly.scheduleDescription).not.toContain('7 PM');
  });

  it('J/K. earliest prohibition wins and meter hours are ignored', () => {
    const now = new Date('2026-08-24T10:00:00-04:00');
    const standing = [{
      side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], startTime: '16:00', endTime: '19:00', type: 'noStanding' as const,
    }];
    const mixed = computeSafeUntil([...CLEANING, ...standing], 'West', [], now);
    const cleaningOnly = computeSafeUntil(CLEANING, 'West', [], now);
    expect(mixed.nextTime).toBe('4 PM');
    expect(cleaningOnly.nextTime).not.toBe('4 PM');
    const withMeterShaped = computeSafeUntil([
      ...CLEANING,
      { side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00', type: 'meter' as const },
    ], 'West', [], now);
    expect(withMeterShaped.nextTime).toBe(cleaningOnly.nextTime);
  });

  it('L. an active No Standing window is restricted now', () => {
    const now = new Date('2026-08-24T16:30:00-04:00');
    const standing = [{
      side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], startTime: '16:00', endTime: '19:00', type: 'noStanding' as const,
    }];
    const result = computeSafeUntil([...CLEANING, ...standing], 'West', [], now);
    expect(result.activeNow).toBe(true);
    expect(result.restrictionKind).toBe('noStanding');
  });

  it('A. No Parking Anytime has no future clock', () => {
    const result = computeSafeUntil([{
      side: 'West', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], anytime: true, type: 'noParking' as const,
    }], 'West', [], new Date('2026-08-24T10:00:00-04:00'));
    expect(result.activeNow).toBe(true);
    expect(result.anytime).toBe(true);
    expect(result.safeUntil).toBeNull();
    expect(result.nextTime).toBeNull();
  });

  it('formats source-backed meter hours without claiming free parking', () => {
    expect(formatMeterWindowLabel(METER[0])).toBe('Mon & Tue & Wed & Thu & Fri & Sat · 9 AM–7 PM');
    expect(formatMaxStay(120)).toBe('2 hr maximum');
    expect(formatMaxStay(null)).toBeNull();
    expect(isMeterWindowActive(METER[0], new Date('2026-08-24T10:00:00-04:00'))).toBe(true);
    expect(isMeterWindowActive(METER[0], new Date('2026-08-24T07:00:00-04:00'))).toBe(false);
  });

  it('J. meter-only cache is usable intelligence and empty cache still refreshes', () => {
    expect(countUsableStreetIntelligence([{ type: 'meter', schedules: METER }])).toBe(1);
    expect(shouldCallEmptyCacheRefresh(1, false)).toBe(false);
    expect(shouldCallEmptyCacheRefresh(0, false)).toBe(true);
  });
});

describe('R8 NYC meter calendar occurrences', () => {
  const night = { side: 'West', days: ['Mon'], startTime: '22:00', endTime: '06:00' };
  it.each(['UTC', 'America/Los_Angeles', 'Asia/Tokyo'])('T936E dates a multiday adjoining end on a %s device', zone => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = zone;
      const windows = [night,
        { ...night, days: ['Tue'], startTime: '06:00', endTime: '20:00' },
        { ...night, days: ['Tue'], startTime: '20:00', endTime: '06:00' }];
      expect(formatMeterStatus(windows, new Date('2026-12-08T02:00:00-05:00')))
        .toBe('Meter active · until Wed, Dec 9 at 6 AM');
      expect(formatMeterStatus([night], new Date('2026-12-07T23:00:00-05:00'))).toBe('Meter active · until 6 AM');
      expect(formatMeterStatus(METER, new Date('2026-12-07T10:00:00-05:00'))).toBe('Meter active · until 7 PM');
    } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
  });

  it.each([undefined, null, 'Mon', 42, [], ['Mon', 'Bogus']])('T936E invalid weekdays %j cannot replace a valid next boundary', days => {
    const invalid = { ...night, days, startTime: '21:59', endTime: '23:00' };
    expect(nextStreetGuidanceBoundary([invalid as unknown as typeof night, night], 'West', new Date('2026-12-07T21:58:00-05:00')))
      .toBe(new Date('2026-12-07T22:00:00-05:00').getTime());
  });
  it.each([
    ['2026-12-07T02:00:00-05:00', false],
    ['2026-12-07T21:59:59-05:00', false],
    ['2026-12-07T22:00:00-05:00', true],
    ['2026-12-07T23:00:00-05:00', true],
    ['2026-12-08T00:00:00-05:00', true],
    ['2026-12-08T02:00:00-05:00', true],
    ['2026-12-08T05:59:59-05:00', true],
    ['2026-12-08T06:00:00-05:00', false],
    ['2026-12-08T10:00:00-05:00', false],
  ])('R8 Monday-only overnight at %s is %s', (instant, active) => {
    expect(isMeterWindowActive(night, new Date(instant))).toBe(active);
    expect(formatMeterStatus([night], new Date(instant))).toBe(active ? 'Meter active · until 6 AM' : 'Meter not active right now');
  });

  it.each([
    ['Sun', '2026-12-07T02:00:00-05:00'],
    ['Mon', '2026-09-01T02:00:00-04:00'],
    ['Thu', '2027-01-01T02:00:00-05:00'],
  ])('R8 carries %s across a calendar rollover', (day, instant) => {
    expect(isMeterWindowActive({ ...night, days: [day] }, new Date(instant))).toBe(true);
  });

  it('R8 consecutive declared days each own their following morning', () => {
    const window = { ...night, days: ['Mon', 'Tue'] };
    for (const instant of ['2026-12-08T02:00:00-05:00', '2026-12-09T02:00:00-05:00']) {
      expect(isMeterWindowActive(window, new Date(instant))).toBe(true);
    }
    expect(isMeterWindowActive(window, new Date('2026-12-08T12:00:00-05:00'))).toBe(false);
  });

  it.each([
    ['2026-03-08T01:59:59-05:00', true], ['2026-03-08T03:00:00-04:00', true],
    ['2026-03-08T06:00:00-04:00', false],
    ['2026-11-01T01:30:00-04:00', true], ['2026-11-01T01:30:00-05:00', true],
    ['2026-11-01T06:00:00-05:00', false],
  ])('R8 Saturday overnight across DST at %s', (instant, active) => {
    expect(isMeterWindowActive({ ...night, days: ['Sat'] }, new Date(instant))).toBe(active);
  });

  it.each([
    ['2026-03-08T01:30:00-05:00', '02:30'],
    ['2026-11-01T01:15:00-04:00', '01:30'],
    ['2026-11-01T01:15:00-05:00', '01:30'],
  ])('R8 withholds an unsupported DST endpoint at %s', (instant, endTime) => {
    expect(formatMeterStatus([{ ...night, days: ['Sat'], endTime }], new Date(instant))).toBe('Metered parking');
  });

  it.each(['25:00', '12:60', '09:00:00', 'invalid', ''])('R8 malformed clock %s is not affirmative inactivity', startTime => {
    expect(formatMeterStatus([{ ...night, startTime }], new Date('2026-12-07T23:00:00-05:00'))).toBe('Metered parking');
  });
  it('R8 equal endpoints are unresolved rather than an empty or all-day window', () => {
    expect(formatMeterStatus([{ ...night, endTime: '22:00' }], new Date('2026-12-07T23:00:00-05:00'))).toBe('Metered parking');
  });

  it('R8 combines overlapping active ends and adjoining future windows', () => {
    const longer = { ...night, endTime: '08:00' };
    for (const windows of [[night, longer], [longer, night]]) {
      expect(formatMeterStatus(windows, new Date('2026-12-07T23:00:00-05:00'))).toBe('Meter active · until 8 AM');
    }
    const bridge = { ...night, days: ['Tue'], startTime: '05:00', endTime: '09:00' };
    expect(formatMeterStatus([night, bridge], new Date('2026-12-08T02:00:00-05:00'))).toBe('Meter active · until 9 AM');
    expect(formatMeterStatus([night, bridge], new Date('2026-12-08T06:00:00-05:00'))).toBe('Meter active · until 9 AM');
    expect(formatMeterStatus([night, bridge], new Date('2026-12-08T09:00:00-05:00'))).toBe('Meter not active right now');
  });

  it('R8 preserves daytime boundaries and never calls meter inactivity legal parking', () => {
    for (const [time, active] of [['08:59:59', false], ['09:00:00', true], ['18:59:59', true], ['19:00:00', false]] as const) {
      expect(isMeterWindowActive(METER[0], new Date(`2026-12-07T${time}-05:00`))).toBe(active);
    }
    expect(formatMeterStatus([night], new Date('2026-12-07T12:00:00-05:00'))).not.toMatch(/safe|free|legal/i);
  });

  it('R8 preserves known activity without inventing an end amid uncertainty or continuous coverage', () => {
    const now = new Date('2026-12-07T23:00:00-05:00');
    expect(formatMeterStatus([night, { ...night, endTime: 'invalid' }], now)).toBe('Meter active');
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    expect(formatMeterStatus([
      { ...night, days, startTime: '09:00', endTime: '17:00' },
      { ...night, days, startTime: '17:00', endTime: '09:00' },
    ], now)).toBe('Meter active');
  });

  it.each(['UTC', 'Asia/Tokyo', 'America/Los_Angeles'])('R8 ignores process timezone %s', zone => {
    const old = process.env.TZ;
    try {
      process.env.TZ = zone;
      expect(formatMeterStatus([night], new Date('2026-12-08T07:00:00Z'))).toBe('Meter active · until 6 AM');
    } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
  });
});
