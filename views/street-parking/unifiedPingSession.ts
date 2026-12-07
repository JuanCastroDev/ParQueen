import {
  isCanonicalLocationReady,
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
 * Check again and the automatic lookup always use the parked coordinates.
 * The driver's current GPS is ignored so a later lookup cannot move the car.
 */
export function checkAgainLocation<T extends { lat: number; lng: number }>(
  parked: T,
  _currentGps: { lat: number; lng: number } | null,
): { lat: number; lng: number } {
  return { lat: parked.lat, lng: parked.lng };
}

const SAME_PLACE_METERS = 30;

/**
 * A measured burst may be sent for this parked place only when it is ready
 * and centered on that place. A one-sample coordinate is not ready, and a
 * burst taken somewhere else is not this car.
 */
export function burstMatchesParkedPlace(
  burst: AggregatedLocation | null,
  parked: { lat: number; lng: number },
): burst is AggregatedLocation {
  return !!burst && isCanonicalLocationReady(burst) && sameParkedLocation(burst, parked);
}

/** Check again resubmits the qualified parked fix. It does not rebuild one from a new GPS reading. */
export function replayableParkedFix(
  parked: { lat: number; lng: number },
  fix: AggregatedLocation | null | undefined,
): AggregatedLocation | null {
  if (!burstMatchesParkedPlace(fix ?? null, parked)) return null;
  return fix ?? null;
}

export function sameParkedLocation(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): boolean {
  const dLat = (a.lat - b.lat) * 111_320;
  const dLng = (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng) <= SAME_PLACE_METERS;
}

export type LeavingLaterAttachment = 'create' | 'link_only' | 'replace';

/**
 * Same parked place keeps the session and its street information.
 * A different place replaces the session so the previous block's rules cannot linger.
 */
export function leavingLaterAttachment(
  existing: { lat: number; lng: number } | null,
  next: { lat: number; lng: number },
): LeavingLaterAttachment {
  if (!existing) return 'create';
  return sameParkedLocation(existing, next) ? 'link_only' : 'replace';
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

export function shouldStartStreetIntel(
  plan: LeavingLaterAttachment,
  existing: { curbResolutionStatus: CurbResolutionStatus | null; streetIntelStatus: StreetIntelStatus | null } | null,
): boolean {
  if (plan === 'link_only') return streetIntelNeedsInitialLookup(existing?.curbResolutionStatus ?? null, existing?.streetIntelStatus ?? null);
  return true;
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
  crossStreets: string | null;
  curbSide: string | null;
}

/** Shows only identity the canonical response or the driver already confirmed. */
export function parkedIdentityLines(spot: Pick<SavedSpot,
  'segmentStreetName' | 'confirmedParkingSide' | 'parkingSide' | 'sideConfidence' | 'curbSideConfirmation' | 'curbSelector'
>): ParkedIdentity {
  const street = spot.segmentStreetName?.trim()
    || spot.curbSideConfirmation?.streetName?.trim()
    || null;
  const candidateNames = (spot.curbSelector?.candidates ?? [])
    .map(candidate => candidate.streetName?.trim())
    .filter((name): name is string => !!name);
  const uniqueNames = [...new Set(candidateNames)];
  const curbSide = spot.confirmedParkingSide
    || (spot.sideConfidence === 'high' ? spot.parkingSide : null);
  return {
    street,
    crossStreets: uniqueNames.length >= 2 ? uniqueNames.join(' · ') : null,
    curbSide: curbSide?.trim() || null,
  };
}
