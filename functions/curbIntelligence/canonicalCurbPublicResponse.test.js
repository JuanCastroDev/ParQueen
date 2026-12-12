import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { parseCanonicalCurbResponse, buildCanonicalCurbRequest } from '../../utils/canonicalCurbClient';
import { reportQaCurbResponse } from '../../utils/qaCurbFieldTest';
const require = createRequire(import.meta.url);
const {
  buildHighConfidenceResponse,
  selectedHasUnresolvedConflicts,
  requestIncludesExtendedResponse,
  classifyRegulationStatus,
} = require('./canonicalCurbPublicResponse');

const curb = {
  segmentId: 'curb2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  streetName: 'Broadway',
  sideLabel: 'West',
};

const selected = {
  cleaning: { category: 'cleaning', source: 'sweepNyc', schedules: [{ days: ['Monday'], startTime: '09:00', endTime: '10:30' }] },
  conflicts: [],
  rules: [
    { category: 'cleaning', source: 'sweepNyc', schedules: [{ days: ['Monday'], startTime: '09:00', endTime: '10:30', side: 'West' }] },
  ],
};

describe('canonicalCurbPublicResponse', () => {
  it.each([false, true])('keeps partial fresh/cache safety semantics with extended=%s', includeExtended => {
    const coverage = { cleaning: 'verified', restrictions: 'incomplete', timeLimits: 'verified_empty', meters: 'verified_empty' };
    const fresh = buildHighConfidenceResponse(curb, { ...selected, regulationCoverage: coverage }, { includeExtended });
    const cached = buildHighConfidenceResponse(curb, selected.rules, { includeExtended, regulationCoverage: coverage, cacheHit: true });
    expect(fresh.ruleSummary.cleaningAvailable).toBe(includeExtended);
    expect(cached.ruleSummary.cleaningAvailable).toBe(includeExtended);
    expect(parseCanonicalCurbResponse(fresh)).toEqual(fresh);
    expect(parseCanonicalCurbResponse(cached)).toEqual(cached);
    // This consumer also accepts non-extended responses, which carry no status.
    expect(reportQaCurbResponse({ response: fresh, gps: null, elapsedMs: 1 }).rules).toBe('unavailable');
    if (includeExtended) {
      expect(fresh.regulationStatus).toBe('partial');
      expect(cached.regulationStatus).toBe('partial');
      expect(fresh.publicRules).toEqual(cached.publicRules);
    } else {
      expect(fresh).not.toHaveProperty('regulationStatus');
    }
  });
  it.each([120, undefined, 0, -120, 1.5, '120'])('R6 preserves valid duration %s and mixed-deployment v1 compatibility', maxStayMinutes => {
    const valid = maxStayMinutes === 120;
    const coverage = { cleaning: 'verified_empty', restrictions: 'verified_empty', timeLimits: valid ? 'verified' : 'incomplete', meters: 'verified_empty' };
    const response = buildHighConfidenceResponse(curb, { rules: [{ category: 'timeLimit', type: 'timeLimited', source: 'dot', maxStayMinutes,
      schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] }], regulationCoverage: coverage }, { includeExtended: true });
    expect(parseCanonicalCurbResponse(response)).toEqual(response); // The unchanged client validator also represents old clients.
    expect(response.responseVersion).toBe(1);
    expect(response.ruleSummary.meterAvailability).toBe('unavailable');
    expect(response.publicRules[0].maxStayMinutes).toBe(valid ? 120 : undefined);
    expect(response.publicRules[0].schedules[0].startTime).toBe('09:00');
    expect(response.regulationStatus).toBe('partial'); // Old cards cannot issue green guidance.
    expect(response.regulationCompleteness).toBe(valid ? 'complete' : 'incomplete');
    expect(response).not.toHaveProperty('regulationCoverage');
    expect(buildCanonicalCurbRequest({ lat: 40.7, lng: -74, accuracyMeters: 5, sampleCount: 3, consistencyMeters: 2 }).responseVersion).toBe(1);
  });
  it('keeps the legacy high_confidence key set when extended fields are not requested', () => {
    const response = buildHighConfidenceResponse(curb, selected, { includeExtended: false, dotComplete: true });
    expect(Object.keys(response).sort()).toEqual([
      'protocolVersion', 'ruleSummary', 'segmentId', 'sideLabel', 'status', 'streetName',
    ].sort());
    expect(response.status).toBe('high_confidence');
    expect(response.ruleSummary).toEqual({ cleaningAvailable: false });
    const unknown = buildHighConfidenceResponse(curb, selected, { includeExtended: false });
    expect(unknown.ruleSummary).toEqual({ cleaningAvailable: false });
  });

  it('withholds legacy affirmative guidance for a meter maximum without losing its terms', () => {
    const response = buildHighConfidenceResponse(curb, {
      regulationCoverage: { cleaning: 'verified_empty', restrictions: 'verified_empty', timeLimits: 'verified_empty', meters: 'verified' },
      meterAvailability: 'shown',
      rules: [{ category: 'meter', source: 'park_nyc', maxStayMinutes: 120, rate: { display: '$3.50/hour' },
        schedules: [{ side: 'West', days: ['Mon'], startTime: '09:00', endTime: '19:00' }] }],
    }, { includeExtended: true });
    expect(parseCanonicalCurbResponse(response)).toEqual(response);
    expect(response).toMatchObject({ regulationStatus: 'partial', regulationCompleteness: 'complete',
      ruleSummary: { meterAvailability: 'shown' }, publicRules: [{ maxStayMinutes: 120,
        meterTerms: { maxStayMinutes: 120, rateDisplay: '$3.50/hour' } }] });
  });

  it('adds versioned public rules and schedules without private identity fields', () => {
    const response = buildHighConfidenceResponse(curb, selected, { includeExtended: true, cacheHit: false, dotComplete: true });
    expect(response.responseVersion).toBe(1);
    expect(response.cacheHit).toBe(false);
    expect(response.publicRules[0].type).toBe('streetCleaning');
    expect(response.publicRules[0].source).toBe('sweepnyc');
    expect(response.publicSchedules.cleaning[0]).toMatchObject({ days: ['Monday'], startTime: '09:00', endTime: '10:30' });
    expect(JSON.stringify(response)).not.toMatch(/identityProof|persistToken|candidateToken|officialBlockFace|"lat"|"lng"/);
  });

  it('fails closed on contradictory selected rules', () => {
    expect(selectedHasUnresolvedConflicts({ conflicts: [{ category: 'cleaning' }] })).toBe(true);
    expect(buildHighConfidenceResponse(curb, { ...selected, conflicts: [{ category: 'cleaning' }] }, { includeExtended: true }))
      .toEqual({ protocolVersion: 2, status: 'unsupported', reason: 'source_unavailable' });
  });

  it('recognizes the additive request contract', () => {
    expect(requestIncludesExtendedResponse({ responseVersion: 1 })).toBe(true);
    expect(requestIncludesExtendedResponse({ protocolVersion: 2 })).toBe(false);
  });

  it('classifies complete, incomplete, conflicting, unavailable, and verified-empty regulations', () => {
    expect(classifyRegulationStatus(selected, { dotComplete: true })).toMatchObject({
      regulationStatus: 'partial', regulationCompleteness: 'incomplete', regulationAvailability: 'unavailable',
    });
    expect(classifyRegulationStatus({ rules: [], cleaning: null, conflicts: [] }, { dotComplete: false, dotState: 'incomplete' })).toEqual({
      regulationStatus: 'unknown', regulationCompleteness: 'incomplete', regulationAvailability: 'unavailable',
    });
    expect(classifyRegulationStatus({
      rules: [{ category: 'cleaning', source: 'dot', schedules: [] }],
      cleaning: { category: 'cleaning' },
      conflicts: [],
    }, { dotComplete: false, dotState: 'incomplete' })).toMatchObject({
      regulationStatus: 'partial', regulationCompleteness: 'incomplete',
    });
    expect(classifyRegulationStatus({ ...selected, conflicts: [{ category: 'cleaning' }] })).toMatchObject({
      regulationAvailability: 'conflict', regulationStatus: 'unknown',
    });
    expect(classifyRegulationStatus({ rules: [], cleaning: null, conflicts: [] }, { sourceUnavailable: true })).toEqual({
      regulationStatus: 'unknown', regulationCompleteness: 'incomplete', regulationAvailability: 'unavailable',
    });
    expect(classifyRegulationStatus({ rules: [], cleaning: null, conflicts: [] }, { dotComplete: true })).toEqual({
      regulationStatus: 'unknown', regulationCompleteness: 'incomplete', regulationAvailability: 'unavailable',
    });
    expect(classifyRegulationStatus({ rules: [], cleaning: null, conflicts: [] }, {
      dotComplete: true, dotReasons: ['official_blockface_mismatch'],
    })).toMatchObject({ regulationStatus: 'unknown' });
  });

  it('does not treat incomplete empty rules as verified cleaning or published schedules', () => {
    const response = buildHighConfidenceResponse(curb, { rules: [], cleaning: null, conflicts: [] }, {
      includeExtended: true,
      dotComplete: false,
      dotState: 'incomplete',
    });
    expect(response.status).toBe('high_confidence');
    expect(response.identityConfidence).toBe('high');
    expect(response.regulationStatus).toBe('unknown');
    expect(response.ruleSummary.cleaningAvailable).toBe(false);
    expect(response.publicRules).toEqual([]);
    expect(response.publicSchedules).toEqual({ cleaning: [], restrictions: [], timeLimited: [], meters: [] });
  });
});
