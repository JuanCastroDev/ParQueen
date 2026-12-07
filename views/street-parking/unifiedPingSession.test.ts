import { describe, expect, it } from 'vitest';
import type { SavedSpot } from '../../utils/savedSpot';
import {
  burstMatchesParkedPlace,
  checkAgainLocation,
  isLeavingLaterDeparture,
  isLegacySavedSession,
  leavingLaterAttachment,
  leavingNowDiscardsParkingInformation,
  parkedIdentityLines,
  replayableParkedFix,
  parkingSessionVisibleTo,
  pingCancellationEndsParkingSession,
  relinkAfterPingReplace,
  resolvingSpotForLeavingLater,
  shouldAttachStreetIntelligence,
  shouldAutoPublishLegacySession,
  shouldStartStreetIntel,
  streetIntelNeedsInitialLookup,
  streetIntelResponseIsCurrent,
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

  it('creates a session for a new place, keeps one for the same place, and replaces a different place', () => {
    expect(leavingLaterAttachment(null, { lat: 40.7, lng: -74 })).toBe('create');
    const parked = { lat: 40.7308, lng: -73.9975 };
    expect(leavingLaterAttachment(parked, { lat: parked.lat + 0.00001, lng: parked.lng })).toBe('link_only');
    expect(leavingLaterAttachment(parked, { lat: parked.lat + 0.01, lng: parked.lng })).toBe('replace');
  });

  it('does not restart a lookup when the departure time changes on the same place', () => {
    expect(streetIntelNeedsInitialLookup('high_confidence', 'found')).toBe(false);
    expect(streetIntelNeedsInitialLookup('unsupported', 'unavailable')).toBe(false);
    expect(streetIntelNeedsInitialLookup('side_confirmation_required', null)).toBe(false);
    expect(streetIntelNeedsInitialLookup(null, null)).toBe(true);
    expect(streetIntelNeedsInitialLookup('resolving', null)).toBe(true);
    expect(shouldStartStreetIntel('link_only', { curbResolutionStatus: 'high_confidence', streetIntelStatus: 'found' })).toBe(false);
    expect(shouldStartStreetIntel('replace', { curbResolutionStatus: 'high_confidence', streetIntelStatus: 'found' })).toBe(true);
    expect(shouldStartStreetIntel('create', null)).toBe(true);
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
    const qualified = {
      lat: parked.lat,
      lng: parked.lng,
      accuracyMeters: 8,
      sampleCount: 3,
      consistencyMeters: 2,
    };
    expect(replayableParkedFix(parked, qualified)).toEqual(qualified);
    expect(replayableParkedFix(parked, { ...qualified, lat: gps.lat, lng: gps.lng })).toBeNull();
    expect(burstMatchesParkedPlace({ ...qualified, sampleCount: 1 }, parked)).toBe(false);
    expect(burstMatchesParkedPlace({ ...qualified, lat: gps.lat, lng: gps.lng }, parked)).toBe(false);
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
      crossStreets: null,
      curbSide: null,
    });
    expect(parkedIdentityLines({ ...base, sideConfidence: 'high' }).curbSide).toBe('North');
    expect(parkedIdentityLines({ ...base, confirmedParkingSide: 'South', sideConfidence: 'low' }).curbSide).toBe('South');
  });

  it('shows cross streets only from the canonical selector candidates', () => {
    const lines = parkedIdentityLines({
      segmentStreetName: null,
      parkingSide: null,
      confirmedParkingSide: null,
      sideConfidence: 'unknown',
      curbSideConfirmation: null,
      curbSelector: {
        center: { lat: 40.7, lng: -74 },
        candidates: [
          { token: 'a', streetName: 'Melville Street', stroke: { type: 'MultiLineString', coordinates: [] } },
          { token: 'b', streetName: 'Canton Avenue', stroke: { type: 'MultiLineString', coordinates: [] } },
        ],
      },
    } as Pick<SavedSpot, 'segmentStreetName' | 'confirmedParkingSide' | 'parkingSide' | 'sideConfidence' | 'curbSideConfirmation' | 'curbSelector'>);
    expect(lines.street).toBeNull();
    expect(lines.crossStreets).toBe('Melville Street · Canton Avenue');
    expect(lines.curbSide).toBeNull();
  });
});
