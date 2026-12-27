import { describe, expect, it } from 'vitest';
import en from '../i18n/en';
import es from '../i18n/es';
import { EVIDENCE_LABEL_KEY, ruleEvidenceLabelKey } from './streetIntelEvidence';
import { classifyStreetIntelligence } from './streetIntelligencePresentation';

describe('Street Intelligence evidence kinds', () => {
  it('gives each kind its own words in both languages, with no promise of parking', () => {
    for (const dictionary of [en, es] as Record<string, string>[]) {
      const labels = Object.values(EVIDENCE_LABEL_KEY).map(key => dictionary[key]);
      expect(labels.every(Boolean)).toBe(true);
      expect(new Set(labels).size).toBe(labels.length);
    }
    for (const dictionary of [en, es] as Record<string, string>[]) {
      const copy = Object.entries(dictionary).filter(([key]) => key.startsWith('street_intel.')).map(([, value]) => value);
      expect(copy.filter(value => /safe until|seguro hasta|legal to park|you can park|puedes estacionar|guarantee|garantiza/i.test(value))).toEqual([]);
    }
  });

  it('never credits city records with a rule ParQueen staff entered', () => {
    expect(ruleEvidenceLabelKey(['nyc_open_data', 'park_nyc', 'sweepnyc'])).toBe('street_intel.evidence_regulation');
    expect(ruleEvidenceLabelKey(['admin'])).toBe('street_intel.evidence_reviewed');
    expect(ruleEvidenceLabelKey(['admin', 'park_nyc'])).toBe('street_intel.evidence_regulation_and_reviewed');
    expect(ruleEvidenceLabelKey([])).toBe('street_intel.evidence_unknown');
  });

  it('carries every origin of a mixed result, and none when the result is unknown', () => {
    const rules = [
      { type: 'noParking', source: 'nyc_open_data', schedules: [{ side: 'North', days: ['Mon'], startTime: '08:00', endTime: '09:00' }] },
      { type: 'meter', source: 'park_nyc', schedules: [{ side: 'North', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] },
    ];
    const segment = { status: 'active', source: 'nyc_open_data', provenance: { provider: 'nyc_open_data' }, confidenceScore: 1 };
    expect(classifyStreetIntelligence(segment, rules)).toMatchObject({ state: 'supported', source: null, sources: ['nyc_open_data', 'park_nyc'] });
    expect(classifyStreetIntelligence(segment, [{ ...rules[0], source: 'community' }])).toMatchObject({ state: 'unknown', sources: [] });
  });
});
