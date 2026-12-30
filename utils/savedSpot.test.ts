import { describe, it, expect, beforeEach, vi } from 'vitest';
import { parseCanonicalCurbResponse } from './canonicalCurbClient';

// The suite runs in a node environment; savedSpot degrades to null without
// storage, so give it a real one to exercise the parse/migrate paths. Every
// write is recorded so tests can prove which keys were touched, and writes or
// reads can be made to fail.
const { store, writes, faults } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const writes: string[] = [];
  const faults = { failWrites: false, failReads: false };
  (globalThis as any).localStorage = {
    getItem: (k: string) => {
      if (faults.failReads) throw new Error('SecurityError');
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (faults.failWrites) throw new Error('QuotaExceededError');
      writes.push(k);
      store.set(k, String(v));
    },
    removeItem: (k: string) => { store.delete(k); },
  };
  return { store, writes, faults };
});

import {
  readSavedSpot, writeSavedSpot, clearSavedSpot, updateSavedSpot, purgeStaleSavedSpot,
  subscribeSavedSpotExpiry, toPersistedSavedSpot, withLinkedPing, withoutLinkedPing, isSavedSpotExpired,
  hasUnverifiedSavedSpot, unverifiedSavedSpotIdentity, claimUnverifiedSavedSpot, discardUnverifiedSavedSpot, myCarPingId,
  SAVED_SPOT_KEY, SAVED_SPOT_TTL_MS, type SavedSpot,
} from './savedSpot';

const NOW = Date.UTC(2026, 11, 1, 18, 0, 0);
const A = 'uid-a';
const B = 'uid-b';

const baseSpot: SavedSpot = {
  ownerUid: A,
  lat: 40.7128, lng: -74.006, address: '123 Main St', addressSource: 'permanent', savedAt: NOW,
  sessionId: 'abc', linkedPingId: null, segmentId: 'seg1', parkingSide: 'North',
  restrictionVersionId: 'v1', segmentStreetName: 'Main St',
  streetIntelStatus: 'found', streetIntelReason: null, streetIntelCheckedAt: null,
  curbProtocolVersion: 2, curbResolutionStatus: 'high_confidence',
  curbSelector: null, curbSideConfirmation: null, curbRefreshAttempted: false,
  gpsAccuracyMeters: null, sideConfidence: 'high', confirmedParkingSide: null,
  drivingSide: null, publicRules: null, publicSchedules: null, regulationStatus: null, meterAvailability: null,
};

const SESSION = '6f1c2a54-0b8e-4a63-9d1e-2b7f3c9e8a10';
/** The shape the released app (4617e1b) writes: the full object, GPS accuracy, no owner. Synthetic values. */
const releasedAppPayload = {
  lat: 40.7128123456789, lng: -74.0061234567891, address: '123 Main St, New York, NY', savedAt: NOW - 60_000,
  sessionId: SESSION, linkedPingId: null as string | null,
  segmentId: 'seg1', parkingSide: 'North', restrictionVersionId: null, segmentStreetName: 'Main St',
  streetIntelStatus: 'found', streetIntelReason: null, streetIntelCheckedAt: '2026-12-01T17:59:00.000Z',
  curbProtocolVersion: 2, curbResolutionStatus: 'high_confidence', curbSelector: null, curbSideConfirmation: null,
  curbRefreshAttempted: true, gpsAccuracyMeters: 7.4, sideConfidence: 'high', confirmedParkingSide: null,
  drivingSide: null, publicRules: [{ category: 'cleaning' }], publicSchedules: null,
  regulationStatus: 'verified', meterAvailability: 'none',
};
/** The same released session after its owner shared a My Car Ping from it. */
const releasedLinkedPayload = { ...releasedAppPayload, linkedPingId: `mycar_${A}_${SESSION}` };

/**
 * The released app's reader (4617e1b `readSavedSpot`), reduced to its
 * acceptance and back-fill rules, to prove a rollback can still read what this
 * version writes.
 */
function releasedReader(now: number): Record<string, any> | null {
  try {
    const raw = store.get(SAVED_SPOT_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) return null;
    if (!Number.isFinite(s.savedAt)) return null;
    if (now - s.savedAt > SAVED_SPOT_TTL_MS) return null;
    if (!s.sessionId) s.sessionId = 'backfilled';
    if (s.linkedPingId === undefined) s.linkedPingId = null;
    if (s.gpsAccuracyMeters === undefined) s.gpsAccuracyMeters = null;
    if (typeof s.address !== 'string') s.address = '';
    if (s.curbResolutionStatus === 'ambiguous') {
      parseCanonicalCurbResponse({ protocolVersion: 2, status: 'ambiguous', selector: s.curbSelector });
    }
    return s;
  } catch {
    return null;
  }
}

const stored = () => {
  const raw = store.get(SAVED_SPOT_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
};

const PERSISTED_KEYS = [
  'ownerUid', 'lat', 'lng', 'address', 'addressSource', 'savedAt', 'sessionId', 'linkedPingId', 'segmentId', 'parkingSide',
  'restrictionVersionId', 'segmentStreetName', 'streetIntelStatus', 'streetIntelReason', 'streetIntelCheckedAt',
  'curbProtocolVersion', 'curbResolutionStatus', 'curbSelector', 'curbSideConfirmation', 'curbRefreshAttempted',
  'sideConfidence', 'confirmedParkingSide', 'drivingSide', 'publicRules', 'publicSchedules', 'regulationStatus',
  'meterAvailability',
];

beforeEach(() => {
  store.clear();
  writes.length = 0;
  faults.failWrites = false;
  faults.failReads = false;
});

describe('persistence and restoration', () => {
  it('round-trips a saved spot for its owner', () => {
    expect(writeSavedSpot(baseSpot)).toBe(true);
    expect(readSavedSpot(NOW, A)).toEqual(baseSpot);
  });

  it('persists only the allowlisted fields: never GPS accuracy, never unknown fields', () => {
    writeSavedSpot({ ...baseSpot, gpsAccuracyMeters: 4.2, extraLocation: { lat: 1, lng: 2 } } as SavedSpot);
    expect(Object.keys(stored())).toEqual(PERSISTED_KEYS);
    expect(stored()).not.toHaveProperty('gpsAccuracyMeters');
    expect(stored()).not.toHaveProperty('extraLocation');
    expect(Object.keys(toPersistedSavedSpot(baseSpot))).toEqual(PERSISTED_KEYS);
  });

  it.each([
    ['no source', undefined], ['null', null], ['an unknown source', 'temporary'], ['a wrong type', { permanent: true }],
  ])('writes an address with %s nowhere, and keeps everything else', (_name, addressSource) => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...baseSpot, addressSource }));
    expect(readSavedSpot(NOW, A)).toEqual({ ...baseSpot, addressSource: null }); // still shown once
    expect(stored()).toEqual({ ...toPersistedSavedSpot(baseSpot), address: '', addressSource: null });
    expect(readSavedSpot(NOW, A)).toEqual({ ...baseSpot, address: '', addressSource: null });
  });

  it('never writes a spot without an owner', () => {
    expect(writeSavedSpot({ ...baseSpot, ownerUid: null })).toBe(false);
    expect(writeSavedSpot({ ...baseSpot, ownerUid: undefined })).toBe(false);
    expect(writeSavedSpot({ ...baseSpot, ownerUid: 'a/b' })).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('keeps coordinates at full precision (map position, curb side and Ping location depend on them)', () => {
    writeSavedSpot({ ...baseSpot, lat: 40.7128123456789, lng: -74.0061234567891 });
    expect(readSavedSpot(NOW, A)).toMatchObject({ lat: 40.7128123456789, lng: -74.0061234567891 });
  });

  it('writes only the saved-spot key', () => {
    writeSavedSpot(baseSpot);
    readSavedSpot(NOW, A);
    updateSavedSpot(A, 'abc', s => ({ ...s, confirmedParkingSide: 'North' }), NOW);
    expect(new Set(writes)).toEqual(new Set([SAVED_SPOT_KEY]));
  });

  it('returns null when nothing is saved', () => {
    expect(readSavedSpot(NOW, A)).toBeNull();
  });

  it('degrades without throwing when storage is blocked', () => {
    writeSavedSpot(baseSpot);
    faults.failReads = true;
    faults.failWrites = true;
    expect(readSavedSpot(NOW, A)).toBeNull();
    expect(writeSavedSpot(baseSpot)).toBe(false);
    expect(updateSavedSpot(A, 'abc', s => s, NOW)).toEqual({ status: 'unavailable' });
    expect(() => clearSavedSpot()).not.toThrow();
    expect(purgeStaleSavedSpot(NOW)).toBe('unavailable');
    expect(hasUnverifiedSavedSpot(NOW)).toBe(false);
    expect(claimUnverifiedSavedSpot(A, NOW)).toBeNull();
  });
});

describe('account isolation (finding 1)', () => {
  it('returns nothing and changes nothing while no account is known (auth not resolved, signed out)', () => {
    writeSavedSpot(baseSpot);
    const before = store.get(SAVED_SPOT_KEY);
    expect(readSavedSpot(NOW, null)).toBeNull();
    expect(readSavedSpot(NOW, '')).toBeNull();
    expect(updateSavedSpot(null, 'abc', s => withLinkedPing(s, 'p'), NOW)).toEqual({ status: 'gone' });
    expect(store.get(SAVED_SPOT_KEY)).toBe(before);
    expect(claimUnverifiedSavedSpot(null, NOW)).toBeNull();
  });

  it('account A saved a spot, then account B signs in without a normal logout: B never sees it and it is deleted', () => {
    writeSavedSpot(baseSpot);
    expect(readSavedSpot(NOW, B)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    // A late update from A's session cannot recreate it.
    expect(updateSavedSpot(A, 'abc', s => withLinkedPing(s, myCarPingId(A, 'abc')), NOW)).toEqual({ status: 'gone' });
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('B cannot modify or link A’s session by its session id', () => {
    writeSavedSpot(baseSpot);
    expect(updateSavedSpot(B, 'abc', s => withLinkedPing(s, myCarPingId(B, 'abc')), NOW)).toEqual({ status: 'gone' });
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('an update cannot reassign the session to another account or session id', () => {
    writeSavedSpot(baseSpot);
    const result = updateSavedSpot(A, 'abc', s => ({ ...s, ownerUid: B, sessionId: 'other', address: 'x' }), NOW);
    expect(result).toMatchObject({ status: 'updated', spot: { ownerUid: A, sessionId: 'abc', address: 'x' } });
    expect(stored()).toMatchObject({ ownerUid: A, sessionId: 'abc' });
  });
});

describe('sessions saved before ownership was recorded (finding 3)', () => {
  it('a released session with its own My Car Ping link is proven to be its owner’s and kept for them', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedLinkedPayload));
    const spot = readSavedSpot(NOW, A)!;
    expect(spot).toMatchObject({ ownerUid: A, sessionId: SESSION, linkedPingId: releasedLinkedPayload.linkedPingId });
    expect(stored().ownerUid).toBe(A);
    expect(hasUnverifiedSavedSpot(NOW)).toBe(false);
  });

  it('the same linked session is deleted, not shown, when another account reads it', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedLinkedPayload));
    expect(readSavedSpot(NOW, B)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('a link that does not match the session id proves nothing', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, linkedPingId: `mycar_${A}_other-session` }));
    expect(readSavedSpot(NOW, A)).toBeNull();
    expect(hasUnverifiedSavedSpot(NOW)).toBe(true);
  });

  it('an unlinked released session is not shown, not adopted and not deleted by any reader', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const before = store.get(SAVED_SPOT_KEY);
    expect(readSavedSpot(NOW, A)).toBeNull();
    expect(readSavedSpot(NOW, B)).toBeNull();
    expect(updateSavedSpot(A, SESSION, s => withLinkedPing(s, myCarPingId(A, SESSION)), NOW)).toEqual({ status: 'gone' });
    expect(store.get(SAVED_SPOT_KEY)).toBe(before);
    expect(hasUnverifiedSavedSpot(NOW)).toBe(true);
  });

  it('claim: the confirming account becomes the owner, everything else is kept, and others are then excluded', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const claimed = claimUnverifiedSavedSpot(A, NOW)!;
    expect(claimed).toMatchObject({
      ownerUid: A, lat: releasedAppPayload.lat, lng: releasedAppPayload.lng, address: releasedAppPayload.address,
      sessionId: SESSION, savedAt: releasedAppPayload.savedAt, segmentId: 'seg1', gpsAccuracyMeters: null,
    });
    expect(Object.keys(stored())).toEqual(PERSISTED_KEYS);
    // The released app's address is still shown, but no longer kept: nothing says it may be stored.
    expect(readSavedSpot(NOW, A)).toEqual({ ...claimed, address: '' });
    expect(hasUnverifiedSavedSpot(NOW)).toBe(false);
    expect(readSavedSpot(NOW, B)).toBeNull();
  });

  it('claim fails closed when the owner cannot be written: nothing is returned and the spot stays unverified', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    faults.failWrites = true;
    expect(claimUnverifiedSavedSpot(A, NOW)).toBeNull();
    faults.failWrites = false;
    expect(readSavedSpot(NOW, A)).toBeNull();
    expect(hasUnverifiedSavedSpot(NOW)).toBe(true);
  });

  it('a proven-owner rewrite that cannot be written also fails closed', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedLinkedPayload));
    faults.failWrites = true;
    expect(readSavedSpot(NOW, A)).toBeNull();
    faults.failWrites = false;
    expect(stored().ownerUid).toBeUndefined();
  });

  it('claim and discard never act on an owned spot', () => {
    writeSavedSpot(baseSpot);
    expect(claimUnverifiedSavedSpot(B, NOW)).toBeNull();
    discardUnverifiedSavedSpot(NOW);
    expect(stored().ownerUid).toBe(A);
  });

  it('discard deletes the unverified spot', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    discardUnverifiedSavedSpot(NOW);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    expect(hasUnverifiedSavedSpot(NOW)).toBe(false);
  });

  it('an expired unverified spot is deleted, never offered', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, savedAt: NOW - SAVED_SPOT_TTL_MS - 1 }));
    expect(hasUnverifiedSavedSpot(NOW)).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });
});

describe('unverified spot identity (ownership-prompt dismissal)', () => {
  it('names the stored session by save time and session id, with no location or address', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const id = unverifiedSavedSpotIdentity(NOW)!;
    expect(id).toBe(`${releasedAppPayload.savedAt}:${SESSION}`);
    for (const secret of [String(releasedAppPayload.lat), String(releasedAppPayload.lng), 'Main St', '40.71', '74.00']) {
      expect(id).not.toContain(secret);
    }
  });

  it('is read-only: the unverified spot is not adopted, rewritten, deleted or refreshed', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const before = store.get(SAVED_SPOT_KEY);
    unverifiedSavedSpotIdentity(NOW);
    unverifiedSavedSpotIdentity(NOW);
    expect(store.get(SAVED_SPOT_KEY)).toBe(before);
    expect(writes).toEqual([]);
  });

  it('is stable for a session with no stored session id (the parser back-fills a random one)', () => {
    const { sessionId: _omit, ...noSession } = releasedAppPayload;
    store.set(SAVED_SPOT_KEY, JSON.stringify(noSession));
    const first = unverifiedSavedSpotIdentity(NOW);
    expect(first).toBe(`${releasedAppPayload.savedAt}:`);
    expect(unverifiedSavedSpotIdentity(NOW)).toBe(first);
    expect(writes).toEqual([]);
  });

  it('differs for a different unverified session', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const first = unverifiedSavedSpotIdentity(NOW);
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, savedAt: NOW - 30_000, sessionId: 'another-session' }));
    expect(unverifiedSavedSpotIdentity(NOW)).not.toBe(first);
  });

  it('is null for an owned spot, a proven (linked) spot, no spot and an expired spot', () => {
    writeSavedSpot(baseSpot);
    expect(unverifiedSavedSpotIdentity(NOW)).toBeNull();
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedLinkedPayload));
    expect(unverifiedSavedSpotIdentity(NOW)).toBeNull();
    store.clear();
    expect(unverifiedSavedSpotIdentity(NOW)).toBeNull();
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, savedAt: NOW - SAVED_SPOT_TTL_MS - 1 }));
    expect(unverifiedSavedSpotIdentity(NOW)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });
});

describe('in-place upgrade and rollback', () => {
  it('a signed-in user’s linked released session survives the upgrade and is rewritten in the minimal form', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedLinkedPayload));
    const spot = readSavedSpot(NOW, A)!;
    expect(spot).toMatchObject({
      lat: releasedAppPayload.lat, lng: releasedAppPayload.lng, address: releasedAppPayload.address,
      savedAt: releasedAppPayload.savedAt, sessionId: SESSION, linkedPingId: releasedLinkedPayload.linkedPingId,
      segmentId: 'seg1', segmentStreetName: 'Main St', curbResolutionStatus: 'high_confidence',
      curbRefreshAttempted: true, sideConfidence: 'high', publicRules: [{ category: 'cleaning' }],
      regulationStatus: 'verified', meterAvailability: 'none', gpsAccuracyMeters: null, ownerUid: A,
    });
    expect(Object.keys(stored())).toEqual(PERSISTED_KEYS);
    expect(stored().gpsAccuracyMeters).toBeUndefined();
    // A second read is stable and does not write again.
    writes.length = 0;
    expect(readSavedSpot(NOW, A)).toEqual({ ...spot, address: '' });
    expect(writes).toEqual([]);
  });

  it('an unlinked released session survives the upgrade intact until its owner confirms it', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    expect(readSavedSpot(NOW, A)).toBeNull();
    expect(stored()).toEqual(releasedAppPayload); // untouched while unconfirmed
    expect(claimUnverifiedSavedSpot(A, NOW)).toMatchObject({ sessionId: SESSION, address: releasedAppPayload.address });
  });

  it('what this version writes stays readable by the released reader after a rollback', () => {
    writeSavedSpot(baseSpot);
    expect(releasedReader(NOW)).toMatchObject({ lat: baseSpot.lat, lng: baseSpot.lng, sessionId: 'abc', address: '123 Main St' });
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedLinkedPayload));
    readSavedSpot(NOW, A); // upgrade rewrite
    expect(releasedReader(NOW)).toMatchObject({
      lat: releasedAppPayload.lat, sessionId: SESSION, linkedPingId: releasedLinkedPayload.linkedPingId,
    });
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    claimUnverifiedSavedSpot(A, NOW);
    expect(releasedReader(NOW)).toMatchObject({ sessionId: SESSION, gpsAccuracyMeters: null });
  });

  it('keeps a pre-V2 saved session readable and marks canonical refresh unattempted', () => {
    const legacy = { ...releasedLinkedPayload } as Record<string, unknown>;
    delete legacy.curbProtocolVersion;
    delete legacy.curbResolutionStatus;
    delete legacy.curbSelector;
    delete legacy.curbRefreshAttempted;
    store.set(SAVED_SPOT_KEY, JSON.stringify(legacy));
    expect(readSavedSpot(NOW, A)).toMatchObject({
      segmentId: 'seg1', curbProtocolVersion: null, curbResolutionStatus: null, curbSelector: null, curbRefreshAttempted: false,
    });
  });

  it('back-fills fields that predate later versions and keeps a back-filled sessionId stable once claimed', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ lat: 40.7, lng: -74, address: 'x', savedAt: NOW, parkingSide: 'North' }));
    const first = claimUnverifiedSavedSpot(A, NOW)!;
    expect(first.sessionId).toBeTruthy();
    expect(first.linkedPingId).toBeNull();
    expect(first.sideConfidence).toBe('low');
    expect(first.confirmedParkingSide).toBeNull();
    expect(stored().sessionId).toBe(first.sessionId);
    expect(readSavedSpot(NOW, A)!.sessionId).toBe(first.sessionId);
    expect(readSavedSpot(NOW + 60_000, A)!.sessionId).toBe(first.sessionId);
  });

  it('back-fills unknown confidence when there was no side either', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ lat: 40.7, lng: -74, address: 'x', savedAt: NOW, ownerUid: A }));
    expect(readSavedSpot(NOW, A)!.sideConfidence).toBe('unknown');
  });
});

describe('expiry and cleanup', () => {
  it('expires a session older than 24 hours and deletes it', () => {
    writeSavedSpot({ ...baseSpot, savedAt: NOW - SAVED_SPOT_TTL_MS - 1000 });
    expect(readSavedSpot(NOW, A)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('keeps a session just inside the window', () => {
    writeSavedSpot({ ...baseSpot, savedAt: NOW - SAVED_SPOT_TTL_MS + 60_000 });
    expect(readSavedSpot(NOW, A)).not.toBeNull();
  });

  it('deletes untrusted payloads instead of keeping them or handing out unusable coordinates', () => {
    for (const bad of ['null', '{}', '[]', '"x"', 'not json',
      JSON.stringify({ lat: 'a', lng: -74, savedAt: NOW, ownerUid: A }),
      JSON.stringify({ lat: NaN, lng: -74, savedAt: NOW, ownerUid: A }),
      JSON.stringify({ lat: 40.7, lng: null, savedAt: NOW, ownerUid: A }),
      JSON.stringify({ lat: 40.7, lng: -74, ownerUid: A }),
      JSON.stringify({ lat: 91, lng: -74, savedAt: NOW, ownerUid: A }),
      JSON.stringify({ lat: 40.7, lng: -181, savedAt: NOW, ownerUid: A }),
      JSON.stringify({ lat: 40.7, lng: -74, savedAt: NOW + 10 * 60_000, ownerUid: A }),
      JSON.stringify({ lat: 40.7, lng: -74, savedAt: NOW, ownerUid: 42 }),
      JSON.stringify({ lat: 40.7, lng: -74, savedAt: NOW, ownerUid: 'a/b' })]) {
      store.set(SAVED_SPOT_KEY, bad);
      expect(readSavedSpot(NOW, A)).toBeNull();
      expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    }
  });

  it('repairs invalid optional metadata to safe defaults instead of dropping the session', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({
      ...releasedLinkedPayload, streetIntelStatus: 'bogus', sideConfidence: 7, drivingSide: 'up',
      regulationStatus: { x: 1 }, publicRules: 'x', curbResolutionStatus: 'nope',
    }));
    expect(readSavedSpot(NOW, A)).toMatchObject({
      lat: releasedAppPayload.lat, streetIntelStatus: null, sideConfidence: 'low', drivingSide: null,
      regulationStatus: null, publicRules: null, curbResolutionStatus: null,
    });
  });

  it('purgeStaleSavedSpot deletes expired and corrupt entries and keeps a current one', () => {
    expect(purgeStaleSavedSpot(NOW)).toBe('none');
    writeSavedSpot(baseSpot);
    expect(purgeStaleSavedSpot(NOW)).toBe('kept');
    expect(purgeStaleSavedSpot(NOW + SAVED_SPOT_TTL_MS + 1)).toBe('deleted');
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    store.set(SAVED_SPOT_KEY, '{broken');
    expect(purgeStaleSavedSpot(NOW)).toBe('deleted');
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('isSavedSpotExpired uses the same 24 hour window', () => {
    expect(isSavedSpotExpired({ savedAt: NOW }, NOW + SAVED_SPOT_TTL_MS)).toBe(false);
    expect(isSavedSpotExpired({ savedAt: NOW }, NOW + SAVED_SPOT_TTL_MS + 1)).toBe(true);
  });
});

describe('startup and resume expiry', () => {
  function fakeDom() {
    const listeners = new Map<string, Set<() => void>>();
    const target = () => ({
      addEventListener: (t: string, f: () => void) => { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t)!.add(f); },
      removeEventListener: (t: string, f: () => void) => { listeners.get(t)?.delete(f); },
    });
    const doc = { ...target(), visibilityState: 'visible' };
    const win = target();
    const fire = (t: string) => listeners.get(t)?.forEach(f => f());
    const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
    return { doc, win, fire, count };
  }

  it('purges at start, on return to visible, on pageshow and on native resume, then unsubscribes', () => {
    const dom = fakeDom();
    (globalThis as any).document = dom.doc;
    (globalThis as any).window = dom.win;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW + SAVED_SPOT_TTL_MS + 1);
      writeSavedSpot(baseSpot); // already expired at "now"
      let nativeResume: (() => void) | null = null;
      const removeNative = vi.fn();
      const checks: number[] = [];
      const unsubscribe = subscribeSavedSpotExpiry(now => checks.push(now), listener => {
        nativeResume = listener;
        return removeNative;
      });
      expect(checks).toHaveLength(1);
      expect(store.has(SAVED_SPOT_KEY)).toBe(false); // startup purge

      writeSavedSpot(baseSpot);
      dom.fire('visibilitychange');
      expect(store.has(SAVED_SPOT_KEY)).toBe(false);

      writeSavedSpot(baseSpot);
      dom.fire('pageshow');
      expect(store.has(SAVED_SPOT_KEY)).toBe(false);

      writeSavedSpot(baseSpot);
      nativeResume!();
      expect(store.has(SAVED_SPOT_KEY)).toBe(false);
      expect(checks).toHaveLength(4);

      unsubscribe();
      expect(removeNative).toHaveBeenCalledOnce();
      expect(dom.count()).toBe(0);
    } finally {
      vi.useRealTimers();
      delete (globalThis as any).document;
      delete (globalThis as any).window;
    }
  });

  it('does not delete a current session on resume', () => {
    const dom = fakeDom();
    (globalThis as any).document = dom.doc;
    (globalThis as any).window = dom.win;
    try {
      writeSavedSpot({ ...baseSpot, savedAt: Date.now() });
      const unsubscribe = subscribeSavedSpotExpiry();
      dom.fire('visibilitychange');
      expect(store.has(SAVED_SPOT_KEY)).toBe(true);
      unsubscribe();
    } finally {
      delete (globalThis as any).document;
      delete (globalThis as any).window;
    }
  });
});

describe('session-keyed updates (finding 2)', () => {
  it('updates the stored session, returns what was stored and writes the minimal form', () => {
    writeSavedSpot(baseSpot);
    const result = updateSavedSpot(A, 'abc', s => ({ ...s, confirmedParkingSide: 'North', gpsAccuracyMeters: 3 }), NOW);
    expect(result).toMatchObject({ status: 'updated', spot: { confirmedParkingSide: 'North' } });
    expect(stored().confirmedParkingSide).toBe('North');
    expect(stored()).not.toHaveProperty('gpsAccuracyMeters');
  });

  it('reports a missing, ended or replaced session as gone and never resurrects or overwrites it', () => {
    expect(updateSavedSpot(A, 'abc', s => withLinkedPing(s, myCarPingId(A, 'abc')), NOW)).toEqual({ status: 'gone' });
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);

    writeSavedSpot({ ...baseSpot, sessionId: 'newer' });
    expect(updateSavedSpot(A, 'abc', s => withLinkedPing(s, myCarPingId(A, 'abc')), NOW)).toEqual({ status: 'gone' });
    expect(stored()).toMatchObject({ sessionId: 'newer', linkedPingId: null });
  });

  it('reports an expired or corrupt session as gone and deletes it', () => {
    writeSavedSpot({ ...baseSpot, savedAt: NOW - SAVED_SPOT_TTL_MS - 1 });
    expect(updateSavedSpot(A, 'abc', s => withLinkedPing(s, 'p'), NOW)).toEqual({ status: 'gone' });
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    store.set(SAVED_SPOT_KEY, '{broken');
    expect(updateSavedSpot(A, 'abc', s => withLinkedPing(s, 'p'), NOW)).toEqual({ status: 'gone' });
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('reports a failed write with the unchanged stored value', () => {
    writeSavedSpot(baseSpot);
    faults.failWrites = true;
    const result = updateSavedSpot(A, 'abc', s => withLinkedPing(s, myCarPingId(A, 'abc')), NOW);
    expect(result).toEqual({ status: 'write_failed', spot: baseSpot });
    faults.failWrites = false;
    expect(stored().linkedPingId).toBeNull();
  });

  it('failed create: the rollback removes only its own optimistic link and keeps newer session fields', () => {
    const pingId = myCarPingId(A, 'abc');
    writeSavedSpot(baseSpot);
    updateSavedSpot(A, 'abc', s => withLinkedPing(s, pingId), NOW); // optimistic link
    expect(stored().linkedPingId).toBe(pingId);
    updateSavedSpot(A, 'abc', s => ({ ...s, segmentStreetName: 'Updated St' }), NOW); // lands meanwhile
    updateSavedSpot(A, 'abc', s => withoutLinkedPing(s, pingId), NOW); // create failed
    expect(stored()).toMatchObject({ sessionId: 'abc', linkedPingId: null, segmentStreetName: 'Updated St', lat: baseSpot.lat });
    expect(readSavedSpot(NOW, A)).not.toBeNull(); // My Car is not lost
  });

  it('rollback leaves a different, later link alone', () => {
    writeSavedSpot({ ...baseSpot, linkedPingId: 'mycar_uid-a_other' });
    updateSavedSpot(A, 'abc', s => withoutLinkedPing(s, myCarPingId(A, 'abc')), NOW);
    expect(stored().linkedPingId).toBe('mycar_uid-a_other');
  });

  it('duplicate prevention: relinking is a no-op and the deterministic id survives a restart', () => {
    const pingId = myCarPingId(A, baseSpot.sessionId);
    expect(pingId).toBe('mycar_uid-a_abc');
    writeSavedSpot(baseSpot);
    const first = updateSavedSpot(A, 'abc', s => withLinkedPing(s, pingId), NOW);
    writes.length = 0;
    expect(updateSavedSpot(A, 'abc', s => withLinkedPing(s, pingId), NOW)).toEqual(first);
    expect(writes).toEqual([]);
    const restored = readSavedSpot(NOW, A)!;
    expect(restored.linkedPingId).toBe(pingId);
    expect(myCarPingId(A, restored.sessionId)).toBe(pingId);
  });

  it('a corrupt Ping link or session id is not used as a document path', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, ownerUid: A, linkedPingId: 'spots/../x' }));
    expect(readSavedSpot(NOW, A)!.linkedPingId).toBeNull();
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, ownerUid: A, sessionId: 'a/b' }));
    const s = readSavedSpot(NOW, A)!;
    expect(s.sessionId).not.toContain('/');
    expect(readSavedSpot(NOW, A)!.sessionId).toBe(s.sessionId);
  });

  it('withLinkedPing and withoutLinkedPing are pure', () => {
    const linked = withLinkedPing(baseSpot, 'p1');
    expect(baseSpot.linkedPingId).toBeNull();
    expect(withLinkedPing(linked, 'p1')).toBe(linked);
    expect(withoutLinkedPing(linked, 'p2')).toBe(linked);
    expect(withoutLinkedPing(linked, 'p1').linkedPingId).toBeNull();
  });
});

describe('clearSavedSpot', () => {
  it('deletes the saved spot', () => {
    writeSavedSpot(baseSpot);
    clearSavedSpot();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    expect(readSavedSpot(NOW, A)).toBeNull();
  });
});
