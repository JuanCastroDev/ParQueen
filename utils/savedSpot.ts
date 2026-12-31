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
 * Every read and update names the signed-in account (`ownerUid`) and only ever
 * returns that account's spot. Without an account nothing is returned. A spot
 * saved before ownership was recorded is returned only when its own My Car Ping
 * link proves the owner, or after the signed-in user confirms it is theirs
 * (`claimUnverifiedSavedSpot`); it is never adopted silently.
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
// A server-issued sidec1 token lasts five minutes. Discard the persisted
// selection earlier to avoid offering an already-expired challenge after restart.
// This is UX expiry only; the server must still validate every token.
export const CURB_SIDE_CONFIRMATION_LOCAL_MAX_AGE_MS = 4 * 60 * 1000;

/**
 * Local UX deadline for a persisted side-confirmation challenge.
 * The server HMAC lifetime is five minutes and remains the authority.
 * A missing, future, or four-minute-old timestamp is not fresh.
 */
export function sideConfirmationChallengeFresh(
  checkedAt: string | null | undefined,
  now: number,
): boolean {
  const checkedAtMs = typeof checkedAt === 'string' ? Date.parse(checkedAt) : Number.NaN;
  return Number.isFinite(checkedAtMs)
    && checkedAtMs <= now
    && now - checkedAtMs < CURB_SIDE_CONFIRMATION_LOCAL_MAX_AGE_MS;
}

/** Drop curb identity and any rules that must not survive an unusable challenge. */
export function withoutCurbAuthority<T extends object>(spot: T): T {
  return {
    ...spot,
    segmentId: null,
    parkingSide: null,
    restrictionVersionId: null,
    segmentStreetName: null,
    streetIntelStatus: 'unavailable',
    streetIntelReason: 'candidate_incomplete',
    curbProtocolVersion: 2,
    curbResolutionStatus: 'unsupported',
    curbSelector: null,
    curbSideConfirmation: null,
    sideConfidence: 'unknown',
    confirmedParkingSide: null,
    drivingSide: null,
    publicRules: null,
    publicSchedules: null,
    regulationStatus: null,
    meterAvailability: null,
  };
}

/** A saved time further in the future than this is treated as corrupt, not as a session that never expires. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type SideConfidence = 'high' | 'low' | 'unknown';
export type StreetIntelStatus = 'found' | 'unavailable' | 'failed';
export type CurbResolutionStatus = 'resolving' | 'high_confidence' | 'ambiguous' | 'unsupported' | 'side_confirmation_required';

export interface SavedSpot {
  /**
   * Firebase uid of the account that saved the spot. Null only for a session
   * saved before ownership was recorded (see `readSavedSpot`). A spot owned by
   * another account is deleted on read.
   */
  ownerUid?: string | null;
  lat: number;
  lng: number;
  address: string;
  /**
   * 'permanent' when the address came from the lookup whose answer may be stored (`storableAddress`). Any other
   * address, also one from an earlier version, is only shown: it is never written, published or sent.
   */
  addressSource?: 'permanent' | null;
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

/** The address that may be stored or published: '' unless it came from the lookup that allows it. */
export function storableSavedAddress(spot: Pick<SavedSpot, 'address' | 'addressSource'>): string {
  return spot.addressSource === 'permanent' ? spot.address : '';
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
    address: storableSavedAddress(spot),
    addressSource: storableSavedAddress(spot) ? 'permanent' : null,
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
  let dropStoredRules = false;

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
      if (!curbSideConfirmation || !sideConfirmationChallengeFresh(s.streetIntelCheckedAt, now)) {
        throw new Error('side_confirmation_expired');
      }
    } catch {
      curbResolutionStatus = 'unsupported';
      curbSideConfirmation = null;
      confirmedParkingSide = null;
      streetIntelStatus = 'unavailable';
      streetIntelReason = 'candidate_incomplete';
      dropStoredRules = true;
    }
  }

  const parkingSide = nullableString(s.parkingSide, 64);
  const spot: SavedSpot = {
    ownerUid: s.ownerUid ?? null,
    lat: s.lat,
    lng: s.lng,
    address: typeof s.address === 'string' ? s.address.slice(0, 512) : '',
    addressSource: s.addressSource === 'permanent' ? 'permanent' : null,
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
  return {
    kind: 'valid',
    spot: dropStoredRules ? { ...withoutCurbAuthority(spot), curbRefreshAttempted: true } : spot,
  };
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

/** The deterministic id of the Ping shared from a My Car session. */
export function myCarPingId(ownerUid: string, sessionId: string): string {
  return `mycar_${ownerUid}_${sessionId}`;
}

/**
 * The account a stored spot belongs to: its recorded `ownerUid`, or, for a spot
 * saved before ownership was recorded, the uid embedded in its own My Car Ping
 * link (`mycar_<uid>_<sessionId>`, created only by the signed-in owner). Null
 * when neither establishes the owner.
 */
function provenOwner(spot: SavedSpot): string | null {
  if (spot.ownerUid) return spot.ownerUid;
  const link = spot.linkedPingId;
  const prefix = 'mycar_';
  const suffix = `_${spot.sessionId}`;
  if (!link || !link.startsWith(prefix) || !link.endsWith(suffix)) return null;
  const uid = link.slice(prefix.length, link.length - suffix.length);
  return isIdentifier(uid, 128) ? uid : null;
}

type StoredRead =
  | { kind: 'unavailable' }
  | { kind: 'none' }
  | { kind: 'valid'; store: MinStorage; raw: string; spot: SavedSpot };

/** Reads and validates the stored entry, deleting it when it is malformed or expired. */
function readStored(now: number): StoredRead {
  const store = storage();
  if (!store) return { kind: 'unavailable' };
  let raw: string | null;
  try { raw = store.getItem(SAVED_SPOT_KEY); } catch { return { kind: 'unavailable' }; }
  if (raw === null) return { kind: 'none' };
  const parsed = parseSavedSpot(raw, now);
  if (parsed.kind !== 'valid') {
    remove(store);
    return { kind: 'none' };
  }
  return { kind: 'valid', store, raw, spot: parsed.spot };
}

type OwnedRead =
  | { kind: 'unavailable' }
  | { kind: 'none' }
  | { kind: 'owned'; store: MinStorage; spot: SavedSpot };

function readOwned(now: number, ownerUid: string | null): OwnedRead {
  if (!isIdentifier(ownerUid, 128)) return { kind: 'none' };
  const stored = readStored(now);
  if (stored.kind !== 'valid') return stored;
  const { store, raw } = stored;
  let spot = stored.spot;
  const owner = provenOwner(spot);
  // Ownership cannot be established: leave it for an explicit claim.
  if (owner === null) return { kind: 'none' };
  if (owner !== ownerUid) {
    remove(store);
    return { kind: 'none' };
  }
  if (spot.ownerUid !== ownerUid) {
    // Proven by its own Ping link. Record the owner; if that cannot be written,
    // fail closed rather than keep an unowned copy in use.
    spot = { ...spot, ownerUid };
    if (!persist(store, spot)) return { kind: 'none' };
  } else if (JSON.stringify(toPersistedSavedSpot(spot)) !== raw) {
    // Rewrite in the minimal form (older version, or a back-filled sessionId
    // that must stay stable). Best effort: ownership is already recorded.
    persist(store, spot);
  }
  return { kind: 'owned', store, spot };
}

/**
 * Reads the signed-in account's saved spot, or returns null.
 *
 * - No account (`ownerUid` null, e.g. auth not resolved): returns null and
 *   leaves storage untouched.
 * - Expired or malformed entries are deleted.
 * - A spot owned by another account is deleted.
 * - A spot saved before ownership was recorded is returned only when its My
 *   Car Ping link proves it belongs to this account and that owner can be
 *   recorded. Otherwise it stays in storage, unreturned, for
 *   `claimUnverifiedSavedSpot` or `discardUnverifiedSavedSpot`.
 */
export function readSavedSpot(now: number, ownerUid: string | null): SavedSpot | null {
  const read = readOwned(now, ownerUid);
  return read.kind === 'owned' ? read.spot : null;
}

/**
 * Writes the minimal persisted form of a spot. Returns false when storage is
 * blocked or full, or when the spot has no owner: an unowned spot is never written.
 */
export function writeSavedSpot(spot: SavedSpot): boolean {
  if (!isIdentifier(spot.ownerUid, 128)) return false;
  const store = storage();
  if (!store) return false;
  return persist(store, spot);
}

export function clearSavedSpot(): void {
  const store = storage();
  if (store) remove(store);
}

export type SavedSpotUpdateResult =
  /** The stored session was updated (or the update changed nothing). `spot` is what is stored. */
  | { status: 'updated'; spot: SavedSpot }
  /** Storage cannot be read. Only an in-memory session can be updated. */
  | { status: 'unavailable' }
  /** No current session for this account and session id: ended, expired, replaced, corrupt or another account's. */
  | { status: 'gone' }
  /** The session exists but the write failed. `spot` is the unchanged stored value. */
  | { status: 'write_failed'; spot: SavedSpot };

/**
 * Read-modify-write of the account's stored spot for one session. A late
 * callback can neither resurrect an ended session, touch another account's or
 * session's spot, nor overwrite newer fields with a stale copy. The result says
 * exactly what is now stored, so callers can mirror it.
 */
export function updateSavedSpot(
  ownerUid: string | null,
  sessionId: string,
  update: (current: SavedSpot) => SavedSpot,
  now: number = Date.now(),
): SavedSpotUpdateResult {
  const read = readOwned(now, ownerUid);
  if (read.kind === 'unavailable') return { status: 'unavailable' };
  if (read.kind === 'none' || read.spot.sessionId !== sessionId) return { status: 'gone' };
  const current = read.spot;
  const next = update(current);
  if (next === current) return { status: 'updated', spot: current };
  // An update may not change which account or session the spot belongs to.
  const guarded: SavedSpot = { ...next, ownerUid: current.ownerUid, sessionId: current.sessionId };
  return persist(read.store, guarded)
    ? { status: 'updated', spot: guarded }
    : { status: 'write_failed', spot: current };
}

/**
 * True when storage holds a current spot whose owner cannot be established: it
 * was saved before ownership was recorded and has no My Car Ping link. Such a
 * spot is never shown until the signed-in user claims it.
 */
export function hasUnverifiedSavedSpot(now: number = Date.now()): boolean {
  return unverifiedSavedSpotIdentity(now) !== null;
}

/**
 * Tells one unverified spot from another without revealing it: its save time
 * and its stored session id, never its location or address. Null when storage
 * holds no unverified spot. Like every read, it deletes an expired or malformed
 * entry; it never adopts, rewrites or extends an unverified one.
 */
export function unverifiedSavedSpotIdentity(now: number = Date.now()): string | null {
  const stored = readStored(now);
  if (stored.kind !== 'valid' || provenOwner(stored.spot) !== null) return null;
  // A session id back-filled by the parser is random on every read: use only a stored one.
  let storedSessionId: unknown;
  try { storedSessionId = (JSON.parse(stored.raw) as Record<string, unknown>).sessionId; } catch { storedSessionId = null; }
  return `${stored.spot.savedAt}:${isIdentifier(storedSessionId, 128) ? storedSessionId : ''}`;
}

/**
 * The signed-in user confirmed that the unverified spot is theirs: record them
 * as the owner and return it. Returns null, showing nothing, when there is no
 * unverified spot any more or the owner cannot be written.
 */
export function claimUnverifiedSavedSpot(ownerUid: string | null, now: number = Date.now()): SavedSpot | null {
  if (!isIdentifier(ownerUid, 128)) return null;
  const stored = readStored(now);
  if (stored.kind !== 'valid' || provenOwner(stored.spot) !== null) return null;
  const spot: SavedSpot = { ...stored.spot, ownerUid };
  return persist(stored.store, spot) ? spot : null;
}

/** The signed-in user said the unverified spot is not theirs: delete it. An owned spot is never deleted here. */
export function discardUnverifiedSavedSpot(now: number = Date.now()): void {
  const stored = readStored(now);
  if (stored.kind === 'valid' && provenOwner(stored.spot) === null) remove(stored.store);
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

