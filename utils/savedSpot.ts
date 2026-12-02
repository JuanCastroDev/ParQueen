/**
 * The "My Car" saved parking spot.
 *
 * This module is the only code that reads, writes or deletes the saved spot in
 * device storage (CodeQL alert #3, issue #400). The storage key is unchanged so
 * an in-place app update keeps a current parking session.
 *
 * What is persisted is an explicit allowlist (`toPersistedSavedSpot`). Fields
 * the app never reads back after a restart, such as the GPS accuracy, and any
 * unknown fields are not written. A session expires 24 hours after it was
 * saved; expired, malformed and other-account sessions are deleted on read, at
 * app start and when the app returns to the foreground.
 *
 * This is still device-local storage readable by JavaScript in the app's
 * origin. It does not protect the spot against XSS, a malicious extension or a
 * compromised dependency, and no encryption done in this JavaScript context
 * could. See docs/security/CODEQL_ALERT_3_SAVED_SPOT_REVIEW.md.
 */

import { parseCanonicalCurbResponse } from './canonicalCurbClient';

export const SAVED_SPOT_KEY = 'pq_saved_spot';

/** Sessions older than this are deleted (on read, at start and on resume). */
export const SAVED_SPOT_TTL_MS = 24 * 60 * 60 * 1000;

/** A saved time further in the future than this is treated as corrupt, not as a session that never expires. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type SideConfidence = 'high' | 'low' | 'unknown';
export type StreetIntelStatus = 'found' | 'unavailable' | 'failed';
export type CurbResolutionStatus = 'resolving' | 'high_confidence' | 'ambiguous' | 'unsupported' | 'side_confirmation_required';

export interface SavedSpot {
  /**
   * Firebase uid of the account that saved the spot. Null for a session saved
   * before ownership was recorded; such a session is adopted by the first
   * signed-in reader. A spot owned by another account is deleted on read.
   */
  ownerUid?: string | null;
  lat: number;
  lng: number;
  address: string;
  savedAt: number;
  sessionId: string;            // stable ID for deterministic ping creation
  linkedPingId: string | null;  // set after first successful ping — prevents duplicates
  // Street Intelligence — null if no segment matched
  segmentId: string | null;
  parkingSide: string | null;
  restrictionVersionId: string | null;
  segmentStreetName: string | null;
  // Street Intelligence lookup outcome
  streetIntelStatus: StreetIntelStatus | null;
  streetIntelReason: string | null;
  streetIntelCheckedAt: string | null;
  // Canonical curb V2. Null denotes a readable pre-V2 session.
  curbProtocolVersion: 2 | null;
  curbResolutionStatus: CurbResolutionStatus | null;
  curbSelector: import('./canonicalCurbClient').CanonicalCurbSelector | null;
  curbSideConfirmation?: import('./canonicalCurbClient').SideConfirmation | null;
  curbRefreshAttempted: boolean;
  // In-memory only: never persisted, and always null after a restart. No
  // consumer reads it, so storing it only kept GPS-quality data on the device.
  gpsAccuracyMeters: number | null;
  // Side confidence — drives whether to show Safe Until or ask the user to confirm
  sideConfidence: SideConfidence;
  confirmedParkingSide: string | null;
  drivingSide?: 'left' | 'right' | null;
  publicRules?: import('./canonicalCurbClient').CanonicalPublicRule[] | null;
  publicSchedules?: import('./canonicalCurbClient').CanonicalPublicSchedules | null;
  regulationStatus?: 'verified' | 'partial' | 'unknown' | 'verified_empty' | null;
  meterAvailability?: 'shown' | 'unavailable' | 'none' | null;
}

interface MinStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function storage(): MinStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    // Private mode / blocked site data.
    return null;
  }
}

const CURB_STATUSES: readonly CurbResolutionStatus[] = [
  'resolving', 'high_confidence', 'ambiguous', 'unsupported', 'side_confirmation_required',
];
const SIDE_CONFIDENCES: readonly SideConfidence[] = ['high', 'low', 'unknown'];
const STREET_INTEL_STATUSES: readonly StreetIntelStatus[] = ['found', 'unavailable', 'failed'];
const REGULATION_STATUSES = ['verified', 'partial', 'unknown', 'verified_empty'] as const;
const METER_AVAILABILITIES = ['shown', 'unavailable', 'none'] as const;

/** Identifiers end up in Firestore document ids (`mycar_<uid>_<sessionId>`), so no path separators or spaces. */
function isIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !/[/\s]/.test(value);
}

function nullableString(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length <= maxLength ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function newSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* fall through */ }
  return Date.now().toString(36);
}

export function isSavedSpotExpired(spot: Pick<SavedSpot, 'savedAt'>, now: number = Date.now()): boolean {
  return now - spot.savedAt > SAVED_SPOT_TTL_MS;
}

/**
 * The persisted representation: an explicit allowlist in a fixed order.
 * `gpsAccuracyMeters` and any field not listed here are never written.
 */
export function toPersistedSavedSpot(spot: SavedSpot): Record<string, unknown> {
  return {
    ownerUid: spot.ownerUid ?? null,
    lat: spot.lat,
    lng: spot.lng,
    address: spot.address,
    savedAt: spot.savedAt,
    sessionId: spot.sessionId,
    linkedPingId: spot.linkedPingId,
    segmentId: spot.segmentId,
    parkingSide: spot.parkingSide,
    restrictionVersionId: spot.restrictionVersionId,
    segmentStreetName: spot.segmentStreetName,
    streetIntelStatus: spot.streetIntelStatus,
    streetIntelReason: spot.streetIntelReason,
    streetIntelCheckedAt: spot.streetIntelCheckedAt,
    curbProtocolVersion: spot.curbProtocolVersion,
    curbResolutionStatus: spot.curbResolutionStatus,
    curbSelector: spot.curbSelector,
    curbSideConfirmation: spot.curbSideConfirmation ?? null,
    curbRefreshAttempted: spot.curbRefreshAttempted,
    sideConfidence: spot.sideConfidence,
    confirmedParkingSide: spot.confirmedParkingSide,
    drivingSide: spot.drivingSide ?? null,
    publicRules: spot.publicRules ?? null,
    publicSchedules: spot.publicSchedules ?? null,
    regulationStatus: spot.regulationStatus ?? null,
    meterAvailability: spot.meterAvailability ?? null,
  };
}

type ParseResult =
  | { kind: 'valid'; spot: SavedSpot }
  | { kind: 'invalid' }
  | { kind: 'expired' };

/**
 * Validates a stored payload and normalizes it to the current shape. Storage is
 * untrusted input: coordinates, time and owner must be valid or the entry is
 * rejected; optional metadata is repaired to a safe default. The back-fills
 * keep sessions saved by earlier versions usable after an in-place update.
 */
function parseSavedSpot(raw: string, now: number): ParseResult {
  let s: any;
  try { s = JSON.parse(raw); } catch { return { kind: 'invalid' }; }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { kind: 'invalid' };

  if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) return { kind: 'invalid' };
  if (Math.abs(s.lat) > 90 || Math.abs(s.lng) > 180) return { kind: 'invalid' };
  if (!Number.isFinite(s.savedAt) || s.savedAt > now + MAX_CLOCK_SKEW_MS) return { kind: 'invalid' };
  if (s.ownerUid !== undefined && s.ownerUid !== null && !isIdentifier(s.ownerUid, 128)) return { kind: 'invalid' };
  if (isSavedSpotExpired(s, now)) return { kind: 'expired' };

  let curbResolutionStatus: CurbResolutionStatus | null =
    s.curbResolutionStatus === null || s.curbResolutionStatus === undefined ? null : oneOf(s.curbResolutionStatus, CURB_STATUSES);
  let curbSelector = isPlainObject(s.curbSelector) ? s.curbSelector : null;
  let curbSideConfirmation = isPlainObject(s.curbSideConfirmation) ? s.curbSideConfirmation : null;
  let confirmedParkingSide = nullableString(s.confirmedParkingSide, 64);
  let streetIntelStatus = oneOf(s.streetIntelStatus, STREET_INTEL_STATUSES);
  let streetIntelReason = nullableString(s.streetIntelReason, 128);

  if (curbResolutionStatus === 'ambiguous') {
    try {
      const parsed = parseCanonicalCurbResponse({ protocolVersion: 2, status: 'ambiguous', selector: curbSelector });
      curbSelector = parsed.status === 'ambiguous' ? parsed.selector as any : null;
    } catch {
      curbResolutionStatus = 'unsupported';
      curbSelector = null;
      streetIntelStatus = 'unavailable';
      streetIntelReason = 'candidate_incomplete';
    }
  }
  if (curbResolutionStatus === 'side_confirmation_required') {
    try {
      const parsed = parseCanonicalCurbResponse({
        protocolVersion: 2, status: 'side_confirmation_required', confirmation: curbSideConfirmation,
      });
      curbSideConfirmation = parsed.status === 'side_confirmation_required' ? parsed.confirmation as any : null;
    } catch {
      curbResolutionStatus = 'unsupported';
      curbSideConfirmation = null;
      confirmedParkingSide = null;
      streetIntelStatus = 'unavailable';
      streetIntelReason = 'candidate_incomplete';
    }
  }

  const parkingSide = nullableString(s.parkingSide, 64);
  const spot: SavedSpot = {
    ownerUid: s.ownerUid ?? null,
    lat: s.lat,
    lng: s.lng,
    address: typeof s.address === 'string' ? s.address.slice(0, 512) : '',
    savedAt: s.savedAt,
    sessionId: isIdentifier(s.sessionId, 128) ? s.sessionId : newSessionId(),
    linkedPingId: isIdentifier(s.linkedPingId, 512) ? s.linkedPingId : null,
    segmentId: nullableString(s.segmentId, 256),
    parkingSide,
    restrictionVersionId: nullableString(s.restrictionVersionId, 256),
    segmentStreetName: nullableString(s.segmentStreetName, 256),
    streetIntelStatus,
    streetIntelReason,
    streetIntelCheckedAt: nullableString(s.streetIntelCheckedAt, 64),
    curbProtocolVersion: s.curbProtocolVersion === 2 ? 2 : null,
    curbResolutionStatus,
    curbSelector: curbSelector as SavedSpot['curbSelector'],
    curbSideConfirmation: curbSideConfirmation as SavedSpot['curbSideConfirmation'],
    curbRefreshAttempted: typeof s.curbRefreshAttempted === 'boolean' ? s.curbRefreshAttempted : false,
    gpsAccuracyMeters: null,
    sideConfidence: oneOf(s.sideConfidence, SIDE_CONFIDENCES) ?? (parkingSide ? 'low' : 'unknown'),
    confirmedParkingSide,
    drivingSide: s.drivingSide === 'left' || s.drivingSide === 'right' ? s.drivingSide : null,
    publicRules: Array.isArray(s.publicRules) ? s.publicRules : null,
    publicSchedules: isPlainObject(s.publicSchedules) ? s.publicSchedules as SavedSpot['publicSchedules'] : null,
    regulationStatus: oneOf(s.regulationStatus, REGULATION_STATUSES),
    meterAvailability: oneOf(s.meterAvailability, METER_AVAILABILITIES),
  };
  return { kind: 'valid', spot };
}

function persist(store: MinStorage, spot: SavedSpot): boolean {
  try {
    store.setItem(SAVED_SPOT_KEY, JSON.stringify(toPersistedSavedSpot(spot)));
    return true;
  } catch {
    // Storage full or blocked — the in-memory session still works.
    return false;
  }
}

function remove(store: MinStorage): void {
  try { store.removeItem(SAVED_SPOT_KEY); } catch { /* nothing to do */ }
}

/**
 * Reads the saved spot, or returns null.
 *
 * Expired, malformed and invalid entries are deleted. When `ownerUid` is given,
 * a spot saved by another account is deleted, and a spot saved before
 * ownership was recorded is adopted by this account. When the stored text is
 * not already the minimal persisted form (an older version wrote it, or a
 * back-filled sessionId must stay stable across reads), the minimal form is
 * written back.
 */
export function readSavedSpot(now: number = Date.now(), ownerUid?: string | null): SavedSpot | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try { raw = store.getItem(SAVED_SPOT_KEY); } catch { return null; }
  if (raw === null) return null;
  const parsed = parseSavedSpot(raw, now);
  if (parsed.kind !== 'valid') {
    remove(store);
    return null;
  }
  let spot = parsed.spot;
  if (ownerUid) {
    if (spot.ownerUid && spot.ownerUid !== ownerUid) {
      remove(store);
      return null;
    }
    if (!spot.ownerUid) spot = { ...spot, ownerUid };
  }
  if (JSON.stringify(toPersistedSavedSpot(spot)) !== raw) persist(store, spot);
  return spot;
}

/** Writes the minimal persisted form. Returns false when storage is blocked or full. */
export function writeSavedSpot(spot: SavedSpot): boolean {
  const store = storage();
  if (!store) return false;
  return persist(store, spot);
}

export function clearSavedSpot(): void {
  const store = storage();
  if (store) remove(store);
}

/**
 * Read-modify-write of the stored spot for one session. Does nothing and
 * returns null when no valid spot is stored or it belongs to another session,
 * so a late callback can neither resurrect an ended session nor overwrite a
 * newer one with a stale copy.
 */
export function updateSavedSpot(
  sessionId: string,
  update: (current: SavedSpot) => SavedSpot,
  now: number = Date.now(),
): SavedSpot | null {
  const current = readSavedSpot(now);
  if (!current || current.sessionId !== sessionId) return null;
  const next = update(current);
  if (next === current) return current;
  return writeSavedSpot(next) ? next : null;
}

/** Links a Ping to the session. Unchanged when it is already linked to that Ping. */
export function withLinkedPing(spot: SavedSpot, pingId: string): SavedSpot {
  return spot.linkedPingId === pingId ? spot : { ...spot, linkedPingId: pingId };
}

/**
 * Removes the link to one Ping (failed create, cancelled or stale Ping). A link
 * to a different Ping is left alone, so reverting one attempt cannot unlink a
 * Ping that a later attempt published.
 */
export function withoutLinkedPing(spot: SavedSpot, pingId: string): SavedSpot {
  return spot.linkedPingId === pingId ? { ...spot, linkedPingId: null } : spot;
}

export type SavedSpotPurgeOutcome ='none' | 'kept' | 'deleted' | 'unavailable';

/** Deletes an expired, malformed or invalid saved spot. Runs at app start and on resume. */
export function purgeStaleSavedSpot(now: number = Date.now()): SavedSpotPurgeOutcome {
  const store = storage();
  if (!store) return 'unavailable';
  let raw: string | null;
  try { raw = store.getItem(SAVED_SPOT_KEY); } catch { return 'unavailable'; }
  if (raw === null) return 'none';
  if (parseSavedSpot(raw, now).kind === 'valid') return 'kept';
  remove(store);
  return 'deleted';
}

/**
 * Runs `purgeStaleSavedSpot` now and whenever the app returns to the
 * foreground (browser visibility/pageshow, Capacitor `resume` on native), and
 * reports each check to `onCheck` so a mounted view can drop an expired
 * in-memory session. Returns the unsubscribe function.
 */
export function subscribeSavedSpotExpiry(
  onCheck?: (now: number) => void,
  addNativeResumeListener?: (listener: () => void) => () => void,
): () => void {
  const check = () => {
    const now = Date.now();
    purgeStaleSavedSpot(now);
    onCheck?.(now);
  };
  check();
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
  const onVisibility = () => { if (document.visibilityState === 'visible') check(); };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', check);
  const removeNative = addNativeResumeListener?.(check);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', check);
    removeNative?.();
  };
}

