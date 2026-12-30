import {
  isCanonicalLocationReady,
  LOCATION_BURST_POLICY,
  type AggregatedLocation,
} from '../../utils/locationBurst';
import type { CurbResolutionStatus, SavedSpot, StreetIntelStatus } from '../../utils/savedSpot';

/** Leaving later is a future departure. Leaving now passes null and stays a share-only Ping. */
export function isLeavingLaterDeparture(departureTime: Date | null, now = Date.now()): boolean {
  return departureTime !== null && departureTime.getTime() > now;
}

/** Street Intelligence is part of Leaving later only. A failure must not block the Ping. */
export function shouldAttachStreetIntelligence(departureTime: Date | null, now = Date.now()): boolean {
  return isLeavingLaterDeparture(departureTime, now);
}

/**
 * Check again names the parked coordinates. It does not adopt the driver's current GPS.
 */
export function checkAgainLocation<T extends { lat: number; lng: number }>(
  parked: T,
  _currentGps: { lat: number; lng: number } | null,
): { lat: number; lng: number } {
  return { lat: parked.lat, lng: parked.lng };
}

export type LeavingLaterSessionPlan = 'new_session' | 'preserve_session' | 'leave_unchanged';

/**
 * A departure-time edit of the linked Ping keeps that parking session.
 * Any other Leaving later Ping is a new session. Proximity is not identity,
 * so a nearby capture does not inherit the previous curb.
 */
export function leavingLaterSessionPlan(input: {
  existing: { linkedPingId: string | null } | null;
  editedPingId: string | null;
}): LeavingLaterSessionPlan {
  if (input.editedPingId) {
    return input.existing?.linkedPingId === input.editedPingId ? 'preserve_session' : 'leave_unchanged';
  }
  return 'new_session';
}

export interface ParkedObservation {
  ownerUid: string;
  sessionId: string;
  /** When the GPS burst was collected, not when the street lookup returned. */
  observedAtMs: number;
  aggregate: AggregatedLocation;
}

const EARTH_RADIUS_METERS = 6_371_000;

function distanceMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const deltaLat = toRadians(b.lat - a.lat);
  const deltaLng = toRadians(b.lng - a.lng);
  const aLat = toRadians(a.lat);
  const bLat = toRadians(b.lat);
  const haversine = Math.sin(deltaLat / 2) ** 2
    + Math.cos(aLat) * Math.cos(bLat) * Math.sin(deltaLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(haversine));
}

/**
 * The burst is the measurement of this capture when it sits inside the existing
 * canonical consistency limit. That is not curb identity: a nearby second Ping
 * still starts a new session and does not inherit the previous curb.
 */
export function observationConsistentWithParkedCapture(
  parked: { lat: number; lng: number },
  burst: AggregatedLocation | null,
): boolean {
  if (!isCanonicalLocationReady(burst)) return false;
  return distanceMeters(parked, burst) <= LOCATION_BURST_POLICY.maximumCanonicalConsistencyMeters;
}

/** A burst may be sent for this parked capture only when it is qualified and consistent with that capture. */
export function acceptNewParkedObservation(
  parked: { lat: number; lng: number },
  burst: AggregatedLocation | null,
): AggregatedLocation | null {
  if (!observationConsistentWithParkedCapture(parked, burst)) return null;
  return burst;
}

/**
 * Check again, candidate selection, and side confirmation may resubmit only the
 * observation captured for this session and account, and only while that
 * observation is still inside the existing sample freshness window.
 */
export function freshParkedObservation(
  observation: ParkedObservation | null | undefined,
  input: { ownerUid: string | null; sessionId: string; now: number },
): AggregatedLocation | null {
  if (!observation || !input.ownerUid) return null;
  if (observation.ownerUid !== input.ownerUid || observation.sessionId !== input.sessionId) return null;
  if (!isCanonicalLocationReady(observation.aggregate)) return null;
  const ageMs = input.now - observation.observedAtMs;
  if (ageMs < 0 || ageMs > LOCATION_BURST_POLICY.maximumSampleAgeMs) return null;
  return observation.aggregate;
}

export type SavedSessionPublish = 'keep' | 'wait_for_lookup' | 'needs_fresh_verification';

/** Publishing a saved session does not replace its parked place or its stored street information. */
export function savedSessionPublishStreetIntel(input: {
  curbResolutionStatus: CurbResolutionStatus | null;
  streetIntelStatus: StreetIntelStatus | null;
  lookupInFlight: boolean;
}): SavedSessionPublish {
  if (!streetIntelNeedsInitialLookup(input.curbResolutionStatus, input.streetIntelStatus)) return 'keep';
  return input.lookupInFlight ? 'wait_for_lookup' : 'needs_fresh_verification';
}

/** A restored resolving session has no request left to finish. Settle it instead of spinning. */
export function interruptedResolvingShouldSettle(input: {
  curbResolutionStatus: CurbResolutionStatus | null;
  lookupInFlight: boolean;
}): boolean {
  return input.curbResolutionStatus === 'resolving' && !input.lookupInFlight;
}

/** A session that already has a lookup result is not queried again just because the departure time changed. */
export function streetIntelNeedsInitialLookup(
  curbResolutionStatus: CurbResolutionStatus | null,
  streetIntelStatus: StreetIntelStatus | null,
): boolean {
  if (
    curbResolutionStatus === 'high_confidence'
    || curbResolutionStatus === 'ambiguous'
    || curbResolutionStatus === 'side_confirmation_required'
    || curbResolutionStatus === 'unsupported'
  ) return false;
  if (streetIntelStatus === 'found' || streetIntelStatus === 'unavailable' || streetIntelStatus === 'failed') return false;
  return true;
}

export function shouldStartStreetIntel(plan: LeavingLaterSessionPlan): boolean {
  return plan === 'new_session';
}

export type PingReplaceDecision = 'attach_later' | 'relink_same_session' | 'none';

/**
 * Editing a Leaving later Ping attaches street information.
 * Editing that same Ping to Leaving now keeps the parked session and only updates the link.
 */
export function relinkAfterPingReplace(input: {
  departureTime: Date | null;
  previousPingId: string | null;
  editedPingId: string | null;
  now?: number;
}): PingReplaceDecision {
  if (isLeavingLaterDeparture(input.departureTime, input.now ?? Date.now())) return 'attach_later';
  if (input.editedPingId && input.previousPingId === input.editedPingId) return 'relink_same_session';
  return 'none';
}

/** Cancelling the public Ping does not end the private parking session. */
export function pingCancellationEndsParkingSession(): false {
  return false;
}

/** Switching a Ping to Leaving now does not discard parked-location information. */
export function leavingNowDiscardsParkingInformation(): false {
  return false;
}

/** A saved spot with no Ping is recovered privately. It is never published on its own. */
export function shouldAutoPublishLegacySession(linkedPingId: string | null | undefined): false {
  void linkedPingId;
  return false;
}

export function isLegacySavedSession(spot: { linkedPingId: string | null } | null): boolean {
  return !!spot && !spot.linkedPingId;
}

export function parkingSessionVisibleTo(ownerUid: string | null | undefined, viewerUid: string | null | undefined): boolean {
  return !!viewerUid && ownerUid === viewerUid;
}

/**
 * A street-intelligence response may update only the session that requested it.
 * Ended, replaced, or superseded requests are dropped and cannot recreate a session.
 */
export function streetIntelResponseIsCurrent(input: {
  requestSessionId: string;
  requestEpoch: number;
  requestId: number;
  currentSessionId: string | null;
  currentEpoch: number;
  currentRequestId: number;
  ended: boolean;
}): boolean {
  if (input.ended || !input.currentSessionId) return false;
  return input.requestSessionId === input.currentSessionId
    && input.requestEpoch === input.currentEpoch
    && input.requestId === input.currentRequestId;
}

export function resolvingSpotForLeavingLater(
  ownerUid: string,
  input: {
    lat: number;
    lng: number;
    /** The address of the Ping just created, which is always one that may be stored. */
    address: string;
    sessionId: string;
    linkedPingId: string;
    savedAt: number;
  },
): SavedSpot {
  return {
    ownerUid,
    lat: input.lat,
    lng: input.lng,
    address: input.address,
    addressSource: input.address ? 'permanent' : null,
    savedAt: input.savedAt,
    sessionId: input.sessionId,
    linkedPingId: input.linkedPingId,
    segmentId: null,
    parkingSide: null,
    restrictionVersionId: null,
    segmentStreetName: null,
    streetIntelStatus: null,
    streetIntelReason: null,
    streetIntelCheckedAt: null,
    curbProtocolVersion: 2,
    curbResolutionStatus: 'resolving',
    curbSelector: null,
    curbRefreshAttempted: true,
    gpsAccuracyMeters: null,
    sideConfidence: 'unknown',
    confirmedParkingSide: null,
  };
}

export interface ParkedIdentity {
  street: string | null;
  curbSide: string | null;
}

/**
 * Street name and curb side come from a resolved curb or a driver confirmation.
 * Selector candidates are possible streets, not verified cross streets.
 */
export function parkedIdentityLines(spot: Pick<SavedSpot,
  'segmentStreetName' | 'confirmedParkingSide' | 'parkingSide' | 'sideConfidence' | 'curbSideConfirmation'
>): ParkedIdentity {
  const street = spot.segmentStreetName?.trim()
    || spot.curbSideConfirmation?.streetName?.trim()
    || null;
  const curbSide = spot.confirmedParkingSide
    || (spot.sideConfidence === 'high' ? spot.parkingSide : null);
  return {
    street,
    curbSide: curbSide?.trim() || null,
  };
}
