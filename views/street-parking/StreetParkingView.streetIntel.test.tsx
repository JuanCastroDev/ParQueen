import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const locationBurstSource = readFileSync(join(__dirname, '..', '..', 'utils', 'locationBurst.ts'), 'utf8');

const source = readFileSync(join(__dirname, '..', 'StreetParkingView.tsx'), 'utf8');
const selectionSource = readFileSync(join(__dirname, '..', '..', 'utils', 'curbSelectionSession.ts'), 'utf8');

const between = (startText: string, endText: string): string => {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
};

const selectionBetween = (startText: string, endText: string): string => {
  const start = selectionSource.indexOf(startText);
  const end = selectionSource.indexOf(endText, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return selectionSource.slice(start, end);
};

const responseFields = () => selectionBetween(
  'export function savedSpotFieldsFromCanonicalResponse',
  'export function spotAfterSelectionResponse',
);

describe('StreetParkingView canonical curb save contract', () => {
  it('persists the saved/resolving state before the bounded burst and callable finish', () => {
    const save = between('const saveMySpot = async () =>', '// Used after handoff');
    expect(save).toContain("curbResolutionStatus: 'resolving'");
    expect(save).toContain('savedSpotSession.create(resolvingSpot)');
    expect(save).toContain('requestCanonicalCurb(lat, lng)');
    expect(save.indexOf('savedSpotSession.create(resolvingSpot)')).toBeLessThan(save.indexOf('requestCanonicalCurb(lat, lng)'));
    expect(source).toContain("savedSpot.curbResolutionStatus === 'resolving'");
    expect(source).toContain('streetIntelClientFeatures');
    expect(source).toContain("street_intel.getting_location");
    expect(source).toContain("street_intel.identifying_curb");
    expect(source).toContain("street_intel.verifying_curb");
  });

  it('uses one V2 request for a normal save and never invokes the 80 m matcher', () => {
    const request = between('const requestCanonicalCurb = useCallback', '// Pre-V2 sessions');
    const save = between('const saveMySpot = async () =>', '// Used after handoff');
    expect(request).toContain('collectLocationBurst');
    expect(request).toContain('resolveCanonicalCurbWithLocation');
    expect(save.match(/requestCanonicalCurb\(lat, lng\)/g)).toHaveLength(1);
    expect(save).not.toContain('runMatchNearestSegment');
    expect(save).not.toContain('geohashQueryBounds');
    expect(save).not.toContain('80');
  });

  it('uses the same guarded request path for Check again and disables repeated taps', () => {
    const save = between('const saveMySpot = async () =>', '// Used after handoff');
    const retry = between('const handleRetryStreetIntel = useCallback', 'const writeCleaningReminder');
    expect(save.match(/requestCanonicalCurb\(lat, lng\)/g)).toHaveLength(1);
    expect(retry).toContain('invokeParkedSessionCurb(sessionId)');
    expect(retry).toContain('setParkedRefreshNotice(true)');
    expect(retry).not.toContain('collectLocationBurst');
    expect(retry).not.toContain('userLocation');
    expect(retry).toContain('if (!savedSpot || retryStreetIntelInFlightRef.current) return');
    expect(retry).toContain('retryStreetIntelInFlightRef.current = true');
    expect(retry).toContain('setRetryingStreetIntel(true)');
    expect(retry).toContain('retryStreetIntelInFlightRef.current = false');
    expect(retry).toContain('setRetryingStreetIntel(false)');
    expect(source).toContain('disabled={retryingStreetIntel}');
    expect(source).toContain("t('street_intel.trying')");
  });

  it('sends Check again through the production ten-second Android location burst', () => {
    const retry = between('const handleRetryStreetIntel = useCallback', 'const writeCleaningReminder');
    const request = between('const requestCanonicalCurb = useCallback', '// Pre-V2 sessions');
    expect(retry).toContain('requestCanonicalCurb(savedSpot.lat, savedSpot.lng)');
    expect(retry).not.toMatch(/requestCanonicalCurb\(savedSpot\.lat, savedSpot\.lng,/);
    expect(request).toContain('collectLocationBurst({ seed: liveSeed })');
    expect(request).not.toMatch(/collectLocationBurst\(\{[^}]*qaBuild/);
    expect(request).not.toMatch(/collectLocationBurst\(\{[^}]*maximumDurationMs/);
    expect(locationBurstSource).toContain('maximumDurationMs: 10_000');
    expect(locationBurstSource).toContain('interval: STREET_INTEL_QA_BURST_UPDATE_INTERVAL_MS');
    expect(locationBurstSource).toContain('minimumUpdateInterval: STREET_INTEL_QA_BURST_MINIMUM_UPDATE_INTERVAL_MS');
    expect(locationBurstSource).toContain('STREET_INTEL_QA_BURST_UPDATE_INTERVAL_MS = 2_000');
    expect(locationBurstSource).toContain('STREET_INTEL_QA_BURST_MINIMUM_UPDATE_INTERVAL_MS = 1_000');
    expect(locationBurstSource).not.toContain('if (!qaBuild) return options');
    expect(locationBurstSource).not.toContain('maximumDurationMs: 1_800');
  });

  it('passes the actual foreground-fix timestamp so stale map state cannot count as a fresh burst sample', () => {
    const request = between('const requestCanonicalCurb = useCallback', '// Pre-V2 sessions');
    const watch = between('watchHandle = watchPosition(', 'if (!mapRef.current) {');
    expect(watch).toContain('lastGpsSampleRef.current = {');
    expect(watch).toContain('position.timestampMs');
    expect(watch).toContain('providerTimestampMs ?? Date.now()');
    expect(request).toContain('const observed = lastGpsSampleRef.current');
    expect(request).toContain('collectLocationBurst({ seed: liveSeed })');
    expect(request).toContain('retainedCanonicalLocation(Date.now())');
    expect(request).toContain('if (captureBurst && candidateToken)');
    expect(source).toContain('{ enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }');
    expect(source).not.toContain('interval:');
    expect(request).not.toMatch(/liveSeed\s*=\s*\{[^}]*timestampMs:\s*now/s);
  });

  it('does not mix fresh GPS into an already-known handoff coordinate', () => {
    const handoff = between('const saveMySpotFromCoords', 'const [curbSelectionLoading');
    expect(handoff).toContain('requestCanonicalCurb(lat, lng, undefined, false)');
    expect(handoff).not.toContain('runMatchNearestSegment');
  });

  it('keeps postal address separate from canonical curb street and persists ambiguity', () => {
    const fields = responseFields();
    const save = between('const saveMySpot = async () =>', '// Used after handoff');
    expect(save).toContain("address: addressResult.status === 'fulfilled' ? addressResult.value : ''");
    expect(fields).toContain('segmentStreetName: response.streetName');
    expect(fields).toContain('curbSelector: response.selector');
    expect(fields).toContain("curbResolutionStatus: 'ambiguous'");
    expect(fields).toContain('parkingSide: null');
  });

  it('allows ambiguity to produce only one token-bearing selection request', () => {
    const selection = between('const handleCanonicalCurbSelection', 'const handleSideConfirmation');
    expect(selection.match(/invokeParkedSessionCurb\(savedSpot\.sessionId, candidateToken\)/g)).toHaveLength(1);
    expect(selection).not.toContain('requestCanonicalCurb');
    expect(selection).toContain("savedSpot.curbResolutionStatus !== 'ambiguous'");
    expect(selection).toContain('curbSelectionInFlightRef.current');
    expect(selection).toContain('setCurbSelectionLoading(true)');
    expect(selection).not.toContain('runMatchNearestSegment');
    expect(source).toContain('<VisualCurbSelector');
    expect(source).toContain('onSelect={handleCanonicalCurbSelection}');
    const confirmation = between('const handleSideConfirmation', 'const handleConfirmSide');
    expect(confirmation.match(/invokeParkedSessionCurb\(savedSpot\.sessionId, candidateToken\)/g)).toHaveLength(1);
    expect(confirmation).not.toContain('requestCanonicalCurb');
    expect(confirmation).toContain("curbResolutionStatus !== 'side_confirmation_required'");
    const sheetStart = source.indexOf('<CurbSideCrossSection');
    const sheet = source.slice(sheetStart, source.indexOf('/>', sheetStart));
    expect(sheet).toContain('confirmation={savedSpot.curbSideConfirmation}');
    expect(sheet).toContain('allowDiagonalCurbDrawing');
    expect(sheet).not.toContain('streetIntelClientFeatures');
  });

  it('recovers from rejected or expired curb selection tokens without claiming a verified curb', () => {
    const selection = between('const handleCanonicalCurbSelection', 'const handleSideConfirmation');
    const confirmation = between('const handleSideConfirmation', 'const handleSideConfirmationCancel');

    for (const handler of [selection, confirmation]) {
      expect(handler).toContain('runCurbSelectionAttempt');
      expect(handler).toContain('curbSelectionInFlightRef.current');
      expect(handler).toContain('commit: commitSpotIfCurrent');
      expect(handler).not.toContain("if (response.status === 'unsupported') return;");
      expect(handler).not.toContain("if (response.status !== 'high_confidence') return;");
    }

    expect(selection).toContain("mode: 'ambiguous'");
    expect(confirmation).toContain("mode: 'side'");
    const fields = responseFields();
    const rejected = fields.slice(fields.lastIndexOf('return {'));
    expect(rejected).toContain('segmentId: null');
    expect(rejected).toContain('curbSideConfirmation: null');
    expect(rejected).toContain('publicRules: null');
    expect(rejected).toContain('regulationStatus: null');
    expect(selectionSource).toContain("reason: 'source_unavailable'");
    expect(selectionSource).toContain('drivingSide: response.status === \'high_confidence\' ? chosen?.drivingSide ?? null : null');

    const retry = between('const handleRetryStreetIntel = useCallback', 'const writeCleaningReminder');
    expect(retry).toContain('} catch {');
    expect(retry).toContain("reason: 'source_unavailable'");
    expect(retry).toContain('commitSpotIfCurrent(epoch, sessionId, updated)');
    expect(retry).toContain('retryStreetIntelInFlightRef.current = false');
    const end = between('const endSession = () =>', 'const isNearSavedSpot');
    expect(end.indexOf('spotEpochRef.current += 1')).toBeGreaterThan(-1);
    expect(end.indexOf('spotEpochRef.current += 1')).toBeLessThan(end.indexOf('savedSpotSession.end()'));
    expect(source).toContain('shouldRefreshSavedSpotOnForeground');
    expect(source).toContain('expiredSideConfirmationReplacement');
  });

  it('does not look up or replace a curb when My Car opens', () => {
    const migration = between('// Pre-V2 sessions', '// Live duration counter');
    expect(migration).toContain('Opening My Car does not look up or replace a curb');
    expect(migration).not.toContain('requestCanonicalCurb');
    expect(migration).not.toContain('writeSavedSpot');
    expect(migration).not.toContain('runMatchNearestSegment');
    const save = between('const saveMySpot = async () =>', '// Used after handoff');
    expect(save).toContain('if (savedSpotSession.restore()) return;');
    expect(save).toContain('commitSpotIfCurrent(epoch, resolvingSpot.sessionId, patch)');
    const commit = between('const commitSpotIfCurrent', 'const saveMySpot');
    expect(commit).toContain('selectionMayCommit');
    expect(commit).toContain('if (epoch !== spotEpochRef.current) return false');
    expect(commit).toContain("current.curbResolutionStatus === 'high_confidence' && patch.curbResolutionStatus !== 'high_confidence'");
    expect(selectionSource).toContain("input.stored?.curbResolutionStatus === 'high_confidence' && input.nextStatus !== 'high_confidence'");
    expect(selectionSource).toContain("if (!input.stored) return input.nextStatus === 'resolving'");
    const retry = between('const handleRetryStreetIntel = useCallback', 'const writeCleaningReminder');
    expect(retry).toContain('commitSpotIfCurrent(epoch, sessionId, {');
  });

  it('stores no invented side or segment for unsupported V2 results', () => {
    const fields = responseFields();
    const unsupported = fields.slice(fields.lastIndexOf('return {'));
    expect(unsupported).toContain('segmentId: null');
    expect(unsupported).toContain('parkingSide: null');
    expect(unsupported).toContain("curbResolutionStatus: 'unsupported'");
  });

  it('gates Cleaning Alert on a usable future cleaning time, not segment presence', () => {
    expect(source).toContain('setCleaningAvailable(r.cleaningAvailable)');
    expect(source).toContain('setNextCleaningAt(r.nextCleaningAt)');
    expect(source).toContain('disabled={!cleaningAvailable || !nextCleaningAt}');
    expect(source).toContain('cleaningAvailable && nextCleaningAt && reminderEnabled');
    expect(source).not.toContain('disabled={!savedSpot.segmentId}');
  });

  it('keeps the QA field test off the saved-car write path', () => {
    const fieldTest = between('{streetIntelQaProbe && userLocation && (', 'title="Locate Me"');
    expect(fieldTest).toContain('<QaCurbFieldTest');
    expect(fieldTest).toContain('requestCanonicalCurb(userLocation[1], userLocation[0], candidateToken, true, onStage)');
    expect(fieldTest).not.toContain('saveMySpot');
    expect(fieldTest).not.toContain('writeSavedSpot');
    expect(fieldTest).not.toContain('endSession');
    expect(fieldTest).not.toContain('removeItem');
    const panel = readFileSync(join(__dirname, 'QaCurbFieldTest.tsx'), 'utf8');
    expect(panel).not.toContain('savedSpot');
    expect(panel).not.toContain('saveMySpot');
    expect(panel).not.toContain('writeSavedSpot');
    expect(panel).not.toContain('endSession');
  });

  it('deactivates stale session reminders without erasing the saved preference', () => {
    const deactivate = between('const deactivateCleaningReminder', 'const endSession');
    expect(deactivate).toContain('reminderEnabled: false');
    expect(deactivate).toContain('nextCleaningAt: null');
    expect(deactivate).toContain('reminderAt: null');
    expect(deactivate).not.toContain('setReminderEnabled(false)');
    expect(source).toContain('writeCleaningReminder(r.nextCleaningAt, reminderEnabled');
  });
});
