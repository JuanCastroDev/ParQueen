import { describe, expect, it } from 'vitest';
import { LOCATION_BURST_POLICY, type AggregatedLocation } from '../../utils/locationBurst';
import {
  acceptNewParkedObservation,
  observationConsistentWithParkedCapture,
  checkAgainLocation,
  freshParkedObservation,
  interruptedResolvingShouldSettle,
  isLeavingLaterDeparture,
  isLegacySavedSession,
  leavingLaterSessionPlan,
  leavingNowDiscardsParkingInformation,
  parkedIdentityLines,
  parkingSessionVisibleTo,
  pingCancellationEndsParkingSession,
  relinkAfterPingReplace,
  resolvingSpotForLeavingLater,
  savedSessionPublishStreetIntel,
  shouldAttachStreetIntelligence,
  shouldAutoPublishLegacySession,
  shouldStartStreetIntel,
  streetIntelNeedsInitialLookup,
  streetIntelResponseIsCurrent,
  type ParkedObservation,
} from './unifiedPingSession';

const later = new Date('2026-12-07T18:00:00');
const now = new Date('2026-12-07T17:00:00').getTime();

describe('Leaving later Ping session', () => {
  it('attaches street intelligence only for a future departure', () => {
    expect(isLeavingLaterDeparture(later, now)).toBe(true);
    expect(shouldAttachStreetIntelligence(later, now)).toBe(true);
    expect(isLeavingLaterDeparture(null, now)).toBe(false);
    expect(shouldAttachStreetIntelligence(null, now)).toBe(false);
    expect(shouldAttachStreetIntelligence(new Date(now - 1000), now)).toBe(false);
  });

  it('preserves a departure-time edit and does not treat a nearby point as the same curb', () => {
    const parked = { linkedPingId: 'ping-1' };
    expect(leavingLaterSessionPlan({ existing: parked, editedPingId: 'ping-1' })).toBe('preserve_session');
    expect(leavingLaterSessionPlan({ existing: parked, editedPingId: null })).toBe('new_session');
    expect(leavingLaterSessionPlan({ existing: { linkedPingId: null }, editedPingId: null })).toBe('new_session');
    expect(leavingLaterSessionPlan({ existing: parked, editedPingId: 'other-ping' })).toBe('leave_unchanged');
    expect(leavingLaterSessionPlan({ existing: null, editedPingId: 'other-ping' })).toBe('leave_unchanged');
    expect(shouldStartStreetIntel('preserve_session')).toBe(false);
    expect(shouldStartStreetIntel('new_session')).toBe(true);
    expect(shouldStartStreetIntel('leave_unchanged')).toBe(false);
  });

  it('does not restart a lookup when the departure time changes on the same session', () => {
    expect(streetIntelNeedsInitialLookup('high_confidence', 'found')).toBe(false);
    expect(streetIntelNeedsInitialLookup('unsupported', 'unavailable')).toBe(false);
    expect(streetIntelNeedsInitialLookup('side_confirmation_required', null)).toBe(false);
    expect(streetIntelNeedsInitialLookup(null, null)).toBe(true);
    expect(streetIntelNeedsInitialLookup('resolving', null)).toBe(true);
  });

  it('keeps the parking session when a linked Ping is edited to Leaving now', () => {
    expect(relinkAfterPingReplace({
      departureTime: later,
      previousPingId: 'old',
      editedPingId: 'old',
      now,
    })).toBe('attach_later');
    expect(relinkAfterPingReplace({
      departureTime: null,
      previousPingId: 'old',
      editedPingId: 'old',
      now,
    })).toBe('relink_same_session');
    expect(relinkAfterPingReplace({
      departureTime: null,
      previousPingId: null,
      editedPingId: 'other',
      now,
    })).toBe('none');
    expect(leavingNowDiscardsParkingInformation()).toBe(false);
    expect(pingCancellationEndsParkingSession()).toBe(false);
  });

  it('starts a resolving session already linked to the Ping', () => {
    const spot = resolvingSpotForLeavingLater('driver-a', {
      lat: 40.73,
      lng: -73.99,
      address: 'Melville St',
      sessionId: 'session-1',
      linkedPingId: 'ping-1',
      savedAt: now,
    });
    expect(spot.ownerUid).toBe('driver-a');
    expect(spot.linkedPingId).toBe('ping-1');
    expect(spot.curbResolutionStatus).toBe('resolving');
    expect(spot.publicRules).toBeUndefined();
    expect(spot.parkingSide).toBeNull();
  });
});

describe('Check again and stale responses', () => {
  it('uses the parked location and never the current GPS', () => {
    const parked = { lat: 40.7308, lng: -73.9975 };
    const gps = { lat: 40.75, lng: -73.98 };
    expect(checkAgainLocation(parked, gps)).toEqual({ lat: parked.lat, lng: parked.lng });
    expect(checkAgainLocation(parked, null)).toEqual({ lat: parked.lat, lng: parked.lng });
    const qualified: AggregatedLocation = {
      lat: parked.lat,
      lng: parked.lng,
      accuracyMeters: 8,
      sampleCount: 3,
      consistencyMeters: 2,
    };
    const observation: ParkedObservation = {
      ownerUid: 'driver-a',
      sessionId: 'session-1',
      observedAtMs: now,
      aggregate: qualified,
    };
    expect(acceptNewParkedObservation(parked, qualified)).toEqual(qualified);
    expect(acceptNewParkedObservation(parked, { ...qualified, sampleCount: 1 })).toBeNull();
    expect(observationConsistentWithParkedCapture(parked, qualified)).toBe(true);
    const besideTheCar = { ...qualified, lat: parked.lat + (5 / 111_320) };
    const downTheBlock = { ...qualified, lat: parked.lat + (40 / 111_320) };
    expect(acceptNewParkedObservation(parked, besideTheCar)).toEqual(besideTheCar);
    expect(acceptNewParkedObservation(parked, downTheBlock)).toBeNull();
    expect(freshParkedObservation(observation, { ownerUid: 'driver-a', sessionId: 'session-1', now })).toEqual(qualified);
    const expiredObservation = freshParkedObservation(observation, {
      ownerUid: 'driver-a',
      sessionId: 'session-1',
      now: now + LOCATION_BURST_POLICY.maximumSampleAgeMs + 1,
    });
    expect(expiredObservation).toBeNull();
    expect(acceptNewParkedObservation(parked, qualified)).toEqual(qualified);
    expect(freshParkedObservation(observation, { ownerUid: 'driver-b', sessionId: 'session-1', now })).toBeNull();
    expect(freshParkedObservation(observation, { ownerUid: 'driver-a', sessionId: 'session-2', now })).toBeNull();
    expect(acceptNewParkedObservation(parked, { ...qualified, lat: gps.lat, lng: gps.lng })).toBeNull();
    expect(leavingLaterSessionPlan({
      existing: { linkedPingId: 'ping-1' },
      editedPingId: null,
    })).toBe('new_session');
  });

  it('keeps a restarted Check again on the parked capture', () => {
    const parked = { lat: 40.7308, lng: -73.9975 };
    const qualified: AggregatedLocation = {
      lat: parked.lat,
      lng: parked.lng,
      accuracyMeters: 8,
      sampleCount: 3,
      consistencyMeters: 2,
    };
    const restarted = acceptNewParkedObservation(parked, qualified);
    expect(restarted).toEqual(qualified);
    expect(acceptNewParkedObservation(parked, { ...qualified, lat: parked.lat + (40 / 111_320) })).toBeNull();
    expect(pingCancellationEndsParkingSession()).toBe(false);
  });

  it('drops a response after the session ends, changes, or a newer request starts', () => {
    const current = {
      requestSessionId: 'session-1',
      requestEpoch: 2,
      requestId: 4,
      currentSessionId: 'session-1',
      currentEpoch: 2,
      currentRequestId: 4,
      ended: false,
    };
    expect(streetIntelResponseIsCurrent(current)).toBe(true);
    expect(streetIntelResponseIsCurrent({ ...current, ended: true })).toBe(false);
    expect(streetIntelResponseIsCurrent({ ...current, currentSessionId: null })).toBe(false);
    expect(streetIntelResponseIsCurrent({ ...current, currentSessionId: 'session-2' })).toBe(false);
    expect(streetIntelResponseIsCurrent({ ...current, currentEpoch: 3 })).toBe(false);
    expect(streetIntelResponseIsCurrent({ ...current, currentRequestId: 5 })).toBe(false);
  });
});

describe('legacy sessions and account isolation', () => {
  it('does not publish a Ping for a saved location that has none', () => {
    expect(isLegacySavedSession({ linkedPingId: null })).toBe(true);
    expect(isLegacySavedSession({ linkedPingId: 'ping-1' })).toBe(false);
    expect(isLegacySavedSession(null)).toBe(false);
    expect(shouldAutoPublishLegacySession(null)).toBe(false);
    expect(shouldAutoPublishLegacySession('ping-1')).toBe(false);
  });

  it('shows a session only to the account that owns it', () => {
    expect(parkingSessionVisibleTo('driver-a', 'driver-a')).toBe(true);
    expect(parkingSessionVisibleTo('driver-a', 'driver-b')).toBe(false);
    expect(parkingSessionVisibleTo('driver-a', null)).toBe(false);
    expect(parkingSessionVisibleTo(null, 'driver-a')).toBe(false);
  });
});

describe('parked identity', () => {
  it('shows a confirmed curb side and withholds an unconfirmed one', () => {
    const base = {
      segmentStreetName: 'Melville Street',
      parkingSide: 'North',
      confirmedParkingSide: null,
      sideConfidence: 'unknown' as const,
      curbSideConfirmation: null,
      curbSelector: null,
    };
    expect(parkedIdentityLines(base)).toEqual({
      street: 'Melville Street',
      curbSide: null,
    });
    expect(parkedIdentityLines({ ...base, sideConfidence: 'high' }).curbSide).toBe('North');
    expect(parkedIdentityLines({ ...base, confirmedParkingSide: 'South', sideConfidence: 'low' }).curbSide).toBe('South');
  });

  it('does not present selector candidates as cross streets', () => {
    const lines = parkedIdentityLines({
      segmentStreetName: null,
      parkingSide: null,
      confirmedParkingSide: null,
      sideConfidence: 'unknown',
      curbSideConfirmation: { streetName: 'Melville Street' } as never,
    });
    expect(lines.street).toBe('Melville Street');
    expect(lines).not.toHaveProperty('crossStreets');
  });
});

describe('restart and saved-session publication', () => {
  it('keeps stored street information when a saved session is published and settles an interrupted lookup', () => {
    expect(savedSessionPublishStreetIntel({
      curbResolutionStatus: 'high_confidence',
      streetIntelStatus: 'found',
      lookupInFlight: false,
    })).toBe('keep');
    expect(savedSessionPublishStreetIntel({
      curbResolutionStatus: 'resolving',
      streetIntelStatus: null,
      lookupInFlight: true,
    })).toBe('wait_for_lookup');
    expect(savedSessionPublishStreetIntel({
      curbResolutionStatus: null,
      streetIntelStatus: null,
      lookupInFlight: false,
    })).toBe('needs_fresh_verification');
    expect(interruptedResolvingShouldSettle({ curbResolutionStatus: 'resolving', lookupInFlight: false })).toBe(true);
    expect(interruptedResolvingShouldSettle({ curbResolutionStatus: 'resolving', lookupInFlight: true })).toBe(false);
    expect(interruptedResolvingShouldSettle({ curbResolutionStatus: 'high_confidence', lookupInFlight: false })).toBe(false);
  });
});
