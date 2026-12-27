import { describe, expect, it } from 'vitest';
import {
  describeSign, formatClock, formatRange, formatScanTime, majorLegalHoliday, parseSignTime, readFacts,
  reminderOffered, type SignFacts,
} from './signScannerPresentation';

const ny = (s: string) => Date.parse(`${s}-05:00`);
const NOW = ny('2026-11-23T14:17:00');
const facts = (over: Partial<SignFacts>): SignFacts =>
  ({ status: 'YES', rule: 'posted-restriction', startsAt: null, endsAt: null, ...over });
const later = NOW + 3600_000;
const earlier = NOW - 3600_000;

describe('parseSignTime', () => {
  it('reads New York wall-clock times and drops foreign offsets, junk, and distant times', () => {
    expect(parseSignTime('2026-11-23T15:00:00', NOW)).toBe(ny('2026-11-23T15:00:00'));
    expect(parseSignTime('2026-11-23T15:00:00-05:00', NOW)).toBe(ny('2026-11-23T15:00:00'));
    expect(parseSignTime('2026-11-23T15:00:00Z', NOW)).toBeNull();
    expect(parseSignTime('soon', NOW)).toBeNull();
    expect(parseSignTime('2026-12-25T15:00:00', NOW)).toBeNull();
  });
});

describe('readFacts', () => {
  it('recognises street cleaning in a Spanish answer', () => {
    for (const explanation of ['Limpieza de calles los martes.', 'Rige el estacionamiento alterno.', 'La barredora pasa de 8 a 9.']) {
      expect(readFacts({ status: 'CONDITIONAL', explanation }, NOW).rule, explanation).toBe('street-cleaning');
    }
    expect(readFacts({ status: 'NO', explanation: 'Prohibido estacionar en todo momento.' }, NOW).rule).toBe('posted-restriction');
  });

  it('spots street cleaning and drops a window that ends before it starts', () => {
    const read = readFacts({ status: 'CONDITIONAL', explanation: 'Alternate side applies.', restrictionStartsAt: '2026-11-24T11:00:00', restrictionEndsAt: '2026-11-24T10:00:00' }, NOW);
    expect(read).toEqual({ status: 'CONDITIONAL', rule: 'street-cleaning', startsAt: null, endsAt: null });
  });
});

describe('describeSign', () => {
  it.each<[string, Partial<SignFacts>, string, string]>([
    ['a prohibition in effect', { status: 'NO' }, 'prohibited-now', 'red'],
    ['a prohibition whose times have not started', { status: 'NO', startsAt: later }, 'prohibited-times-differ', 'amber'],
    ['a later restriction', { startsAt: later }, 'next', 'blue'],
    ['a started window', { startsAt: earlier }, 'started', 'amber'],
    ['a finished window', { endsAt: earlier }, 'ended', 'neutral'],
    ['nothing posted now', {}, 'nothing-now', 'neutral'],
    ['a conditional answer', { status: 'CONDITIONAL' }, 'depends', 'amber'],
    ['cleaning ahead', { rule: 'street-cleaning', startsAt: later }, 'cleaning-next', 'amber'],
    ['cleaning now', { rule: 'street-cleaning', status: 'NO' }, 'cleaning-now', 'amber'],
  ])('%s', (_label, over, expected, tone) => {
    expect(describeSign(facts(over), NOW)).toMatchObject({ case: expected, tone });
  });
  it('shows a listed suspension as neutral and a holiday prohibition as amber', () => {
    expect(describeSign(facts({ rule: 'street-cleaning', startsAt: later }), NOW, true)).toMatchObject({ case: 'cleaning-suspended', tone: 'neutral' });
    expect(describeSign(facts({ status: 'NO' }), ny('2026-12-25T12:00:00'))).toMatchObject({ case: 'prohibited-holiday', tone: 'amber' });
    expect(majorLegalHoliday('2026-11-26')).toBe('thanksgiving');
    expect(majorLegalHoliday('2026-11-27')).toBeNull();
  });
  it('offers a reminder only for a certain future start', () => {
    expect(reminderOffered(describeSign(facts({ startsAt: later }), NOW))).toBe(true);
    expect(reminderOffered(describeSign(facts({ status: 'NO', startsAt: later }), NOW))).toBe(false);
    expect(reminderOffered(describeSign(facts({ status: 'CONDITIONAL', startsAt: later }), NOW))).toBe(false);
    expect(reminderOffered(describeSign(facts({}), NOW))).toBe(false);
  });
});

describe('formatting in New York time', () => {
  it('writes clocks, ranges and recent-scan times in both languages', () => {
    expect(formatClock(ny('2026-11-23T11:30:00'), 'es')).toBe('11:30 a.m.');
    expect(formatRange(ny('2026-11-23T08:30:00'), ny('2026-11-23T10:00:00'), 'en')).toBe('8:30–10:00 AM');
    expect(formatScanTime(NOW - 60_000, NOW, 'en')).toMatch(/2:16\sPM/);
    expect(formatScanTime(NOW - 24 * 3600_000, NOW, 'en')).toBe('Yesterday');
    expect(formatScanTime(NOW - 24 * 3600_000, NOW, 'es')).toBe('Ayer');
    expect(formatScanTime(NOW - 5 * 24 * 3600_000, NOW, 'en')).toBe('Wed, Nov 18');
  });
});
