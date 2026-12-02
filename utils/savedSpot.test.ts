import { describe, it, expect, beforeEach, vi } from 'vitest';

// The suite runs in a node environment; savedSpot degrades to null without
// storage, so give it a real one to exercise the parse/migrate paths. Every
// write is recorded so tests can prove which keys were touched.
const { store, writes } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const writes: string[] = [];
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { writes.push(k); store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  return { store, writes };
});

import {
  readSavedSpot, writeSavedSpot, clearSavedSpot, updateSavedSpot, purgeStaleSavedSpot,
  subscribeSavedSpotExpiry, toPersistedSavedSpot, withLinkedPing, withoutLinkedPing, isSavedSpotExpired,
  SAVED_SPOT_KEY, SAVED_SPOT_TTL_MS, type SavedSpot,
} from './savedSpot';

const NOW = Date.UTC(2026, 11, 1, 18, 0, 0);

const baseSpot: SavedSpot = {
  ownerUid: 'uid-a',
  lat: 40.7128, lng: -74.006, address: '123 Main St', savedAt: NOW,
  sessionId: 'abc', linkedPingId: null, segmentId: 'seg1', parkingSide: 'North',
  restrictionVersionId: 'v1', segmentStreetName: 'Main St',
  streetIntelStatus: 'found', streetIntelReason: null, streetIntelCheckedAt: null,
  curbProtocolVersion: 2, curbResolutionStatus: 'high_confidence',
  curbSelector: null, curbSideConfirmation: null, curbRefreshAttempted: false,
  gpsAccuracyMeters: null, sideConfidence: 'high', confirmedParkingSide: null,
  drivingSide: null, publicRules: null, publicSchedules: null, regulationStatus: null, meterAvailability: null,
};

/** The shape the released app (4617e1b) writes: the full object, GPS accuracy, no owner. Synthetic values. */
const releasedAppPayload = {
  lat: 40.7128123456789, lng: -74.0061234567891, address: '123 Main St, New York, NY', savedAt: NOW - 60_000,
  sessionId: '6f1c2a54-0b8e-4a63-9d1e-2b7f3c9e8a10', linkedPingId: 'mycar_uid-a_6f1c2a54-0b8e-4a63-9d1e-2b7f3c9e8a10',
  segmentId: 'seg1', parkingSide: 'North', restrictionVersionId: null, segmentStreetName: 'Main St',
  streetIntelStatus: 'found', streetIntelReason: null, streetIntelCheckedAt: '2026-12-01T17:59:00.000Z',
  curbProtocolVersion: 2, curbResolutionStatus: 'high_confidence', curbSelector: null, curbSideConfirmation: null,
  curbRefreshAttempted: true, gpsAccuracyMeters: 7.4, sideConfidence: 'high', confirmedParkingSide: null,
  drivingSide: null, publicRules: [{ category: 'cleaning' }], publicSchedules: null,
  regulationStatus: 'verified', meterAvailability: 'none',
};

const stored = () => {
  const raw = store.get(SAVED_SPOT_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
};

const PERSISTED_KEYS = [
  'ownerUid', 'lat', 'lng', 'address', 'savedAt', 'sessionId', 'linkedPingId', 'segmentId', 'parkingSide',
  'restrictionVersionId', 'segmentStreetName', 'streetIntelStatus', 'streetIntelReason', 'streetIntelCheckedAt',
  'curbProtocolVersion', 'curbResolutionStatus', 'curbSelector', 'curbSideConfirmation', 'curbRefreshAttempted',
  'sideConfidence', 'confirmedParkingSide', 'drivingSide', 'publicRules', 'publicSchedules', 'regulationStatus',
  'meterAvailability',
];

beforeEach(() => {
  store.clear();
  writes.length = 0;
});

describe('persistence and restoration', () => {
  it('round-trips a saved spot', () => {
    expect(writeSavedSpot(baseSpot)).toBe(true);
    expect(readSavedSpot(NOW)).toEqual(baseSpot);
  });

  it('persists only the allowlisted fields: never GPS accuracy, never unknown fields', () => {
    writeSavedSpot({ ...baseSpot, gpsAccuracyMeters: 4.2, extraLocation: { lat: 1, lng: 2 } } as SavedSpot);
    expect(Object.keys(stored())).toEqual(PERSISTED_KEYS);
    expect(stored()).not.toHaveProperty('gpsAccuracyMeters');
    expect(stored()).not.toHaveProperty('extraLocation');
    expect(Object.keys(toPersistedSavedSpot(baseSpot))).toEqual(PERSISTED_KEYS);
  });

  it('keeps coordinates at full precision (map position, curb side and Ping location depend on them)', () => {
    writeSavedSpot({ ...baseSpot, lat: 40.7128123456789, lng: -74.0061234567891 });
    expect(readSavedSpot(NOW)).toMatchObject({ lat: 40.7128123456789, lng: -74.0061234567891 });
  });

  it('writes only the saved-spot key', () => {
    writeSavedSpot(baseSpot);
    readSavedSpot(NOW, 'uid-a');
    updateSavedSpot('abc', s => ({ ...s, confirmedParkingSide: 'North' }), NOW);
    expect(new Set(writes)).toEqual(new Set([SAVED_SPOT_KEY]));
  });

  it('returns null when nothing is saved', () => {
    expect(readSavedSpot(NOW)).toBeNull();
  });

  it('degrades without throwing when storage is blocked', () => {
    const real = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); },
    };
    try {
      expect(readSavedSpot(NOW)).toBeNull();
      expect(writeSavedSpot(baseSpot)).toBe(false);
      expect(() => clearSavedSpot()).not.toThrow();
      expect(purgeStaleSavedSpot(NOW)).toBe('unavailable');
    } finally {
      (globalThis as any).localStorage = real;
    }
  });
});

describe('legacy sessions and in-place upgrade', () => {
  it('keeps a session written by the released app usable and rewrites it in the minimal form', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const spot = readSavedSpot(NOW)!;
    expect(spot).toMatchObject({
      lat: releasedAppPayload.lat, lng: releasedAppPayload.lng, address: releasedAppPayload.address,
      savedAt: releasedAppPayload.savedAt, sessionId: releasedAppPayload.sessionId,
      linkedPingId: releasedAppPayload.linkedPingId, segmentId: 'seg1', segmentStreetName: 'Main St',
      curbResolutionStatus: 'high_confidence', curbRefreshAttempted: true, sideConfidence: 'high',
      publicRules: [{ category: 'cleaning' }], regulationStatus: 'verified', meterAvailability: 'none',
      gpsAccuracyMeters: null, ownerUid: null,
    });
    expect(Object.keys(stored())).toEqual(PERSISTED_KEYS);
    expect(stored().gpsAccuracyMeters).toBeUndefined();
    // A second read is stable and does not write again.
    writes.length = 0;
    expect(readSavedSpot(NOW)).toEqual(spot);
    expect(writes).toEqual([]);
  });

  it('stays readable by the released reader after a rollback (same key, finite lat/lng/savedAt)', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    readSavedSpot(NOW, 'uid-a');
    const s = stored();
    expect(Number.isFinite(s.lat) && Number.isFinite(s.lng) && Number.isFinite(s.savedAt)).toBe(true);
    expect(typeof s.sessionId).toBe('string');
    expect(s.linkedPingId).toBe(releasedAppPayload.linkedPingId);
    expect(typeof s.address).toBe('string');
  });

  it('keeps a pre-V2 saved session readable and marks canonical refresh unattempted', () => {
    const legacy = { ...releasedAppPayload } as Record<string, unknown>;
    delete legacy.curbProtocolVersion;
    delete legacy.curbResolutionStatus;
    delete legacy.curbSelector;
    delete legacy.curbRefreshAttempted;
    store.set(SAVED_SPOT_KEY, JSON.stringify(legacy));
    expect(readSavedSpot(NOW)).toMatchObject({
      segmentId: 'seg1', curbProtocolVersion: null, curbResolutionStatus: null, curbSelector: null, curbRefreshAttempted: false,
    });
  });

  it('back-fills fields that predate later versions and keeps a back-filled sessionId stable', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ lat: 40.7, lng: -74, address: 'x', savedAt: NOW, parkingSide: 'North' }));
    const first = readSavedSpot(NOW)!;
    expect(first.sessionId).toBeTruthy();
    expect(first.linkedPingId).toBeNull();
    expect(first.sideConfidence).toBe('low');
    expect(first.confirmedParkingSide).toBeNull();
    expect(stored().sessionId).toBe(first.sessionId);
    expect(readSavedSpot(NOW)!.sessionId).toBe(first.sessionId);
    expect(readSavedSpot(NOW + 60_000)!.sessionId).toBe(first.sessionId);
  });

  it('back-fills unknown confidence when there was no side either', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ lat: 40.7, lng: -74, address: 'x', savedAt: NOW }));
    expect(readSavedSpot(NOW)!.sideConfidence).toBe('unknown');
  });
});

describe('expiry and cleanup', () => {
  it('expires a session older than 24 hours and deletes it', () => {
    writeSavedSpot({ ...baseSpot, savedAt: NOW - SAVED_SPOT_TTL_MS - 1000 });
    expect(readSavedSpot(NOW)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('keeps a session just inside the window', () => {
    writeSavedSpot({ ...baseSpot, savedAt: NOW - SAVED_SPOT_TTL_MS + 60_000 });
    expect(readSavedSpot(NOW)).not.toBeNull();
  });

  it('deletes untrusted payloads instead of keeping them or handing out unusable coordinates', () => {
    for (const bad of ['null', '{}', '[]', '"x"', 'not json',
      JSON.stringify({ lat: 'a', lng: -74, savedAt: NOW }),
      JSON.stringify({ lat: NaN, lng: -74, savedAt: NOW }),
      JSON.stringify({ lat: 40.7, lng: null, savedAt: NOW }),
      JSON.stringify({ lat: 40.7, lng: -74 }),
      JSON.stringify({ lat: 91, lng: -74, savedAt: NOW }),
      JSON.stringify({ lat: 40.7, lng: -181, savedAt: NOW }),
      JSON.stringify({ lat: 40.7, lng: -74, savedAt: NOW + 10 * 60_000 }),
      JSON.stringify({ lat: 40.7, lng: -74, savedAt: NOW, ownerUid: 42 }),
      JSON.stringify({ lat: 40.7, lng: -74, savedAt: NOW, ownerUid: 'a/b' })]) {
      store.set(SAVED_SPOT_KEY, bad);
      expect(readSavedSpot(NOW)).toBeNull();
      expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    }
  });

  it('repairs invalid optional metadata to safe defaults instead of dropping the session', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({
      ...releasedAppPayload, streetIntelStatus: 'bogus', sideConfidence: 7, drivingSide: 'up',
      regulationStatus: { x: 1 }, publicRules: 'x', curbResolutionStatus: 'nope',
    }));
    expect(readSavedSpot(NOW)).toMatchObject({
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

describe('account ownership', () => {
  it('deletes a spot saved by another account instead of showing it', () => {
    writeSavedSpot({ ...baseSpot, ownerUid: 'uid-a' });
    expect(readSavedSpot(NOW, 'uid-b')).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('keeps the owner’s own spot', () => {
    writeSavedSpot({ ...baseSpot, ownerUid: 'uid-a' });
    expect(readSavedSpot(NOW, 'uid-a')).toEqual(baseSpot);
  });

  it('adopts a session saved before ownership was recorded, without changing it otherwise', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify(releasedAppPayload));
    const spot = readSavedSpot(NOW, 'uid-a')!;
    expect(spot.ownerUid).toBe('uid-a');
    expect(spot.sessionId).toBe(releasedAppPayload.sessionId);
    expect(spot.linkedPingId).toBe(releasedAppPayload.linkedPingId);
    expect(stored().ownerUid).toBe('uid-a');
    expect(readSavedSpot(NOW, 'uid-b')).toBeNull();
  });

  it('does not stamp or delete when no account is known', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload }));
    expect(readSavedSpot(NOW)!.ownerUid).toBeNull();
    writeSavedSpot({ ...baseSpot, ownerUid: 'uid-a' });
    expect(readSavedSpot(NOW, null)!.ownerUid).toBe('uid-a');
  });
});

describe('session-keyed updates, Ping link and failed-Ping rollback', () => {
  it('updates the stored session and writes the minimal form', () => {
    writeSavedSpot(baseSpot);
    const next = updateSavedSpot('abc', s => ({ ...s, confirmedParkingSide: 'North', gpsAccuracyMeters: 3 }), NOW)!;
    expect(next.confirmedParkingSide).toBe('North');
    expect(stored().confirmedParkingSide).toBe('North');
    expect(stored()).not.toHaveProperty('gpsAccuracyMeters');
  });

  it('never resurrects an ended session or overwrites a different one', () => {
    expect(updateSavedSpot('abc', s => withLinkedPing(s, 'mycar_uid-a_abc'), NOW)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);

    writeSavedSpot({ ...baseSpot, sessionId: 'newer' });
    expect(updateSavedSpot('abc', s => withLinkedPing(s, 'mycar_uid-a_abc'), NOW)).toBeNull();
    expect(stored().sessionId).toBe('newer');
    expect(stored().linkedPingId).toBeNull();
  });

  it('does not touch an expired session and deletes it', () => {
    writeSavedSpot({ ...baseSpot, savedAt: NOW - SAVED_SPOT_TTL_MS - 1 });
    expect(updateSavedSpot('abc', s => withLinkedPing(s, 'p'), NOW)).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('failed create: the rollback removes only its own optimistic link and keeps newer session fields', () => {
    const pingId = 'mycar_uid-a_abc';
    writeSavedSpot(baseSpot);
    updateSavedSpot('abc', s => withLinkedPing(s, pingId), NOW); // optimistic link
    expect(stored().linkedPingId).toBe(pingId);
    updateSavedSpot('abc', s => ({ ...s, segmentStreetName: 'Updated St' }), NOW); // lands meanwhile
    updateSavedSpot('abc', s => withoutLinkedPing(s, pingId), NOW); // create failed
    expect(stored()).toMatchObject({ sessionId: 'abc', linkedPingId: null, segmentStreetName: 'Updated St', lat: baseSpot.lat });
    expect(readSavedSpot(NOW)).not.toBeNull(); // My Car is not lost
  });

  it('rollback leaves a different, later link alone', () => {
    writeSavedSpot({ ...baseSpot, linkedPingId: 'mycar_uid-a_other' });
    updateSavedSpot('abc', s => withoutLinkedPing(s, 'mycar_uid-a_abc'), NOW);
    expect(stored().linkedPingId).toBe('mycar_uid-a_other');
  });

  it('duplicate prevention: relinking is a no-op and the deterministic id survives a restart', () => {
    const pingId = `mycar_uid-a_${baseSpot.sessionId}`;
    writeSavedSpot(baseSpot);
    const first = updateSavedSpot('abc', s => withLinkedPing(s, pingId), NOW)!;
    writes.length = 0;
    expect(updateSavedSpot('abc', s => withLinkedPing(s, pingId), NOW)).toEqual(first);
    expect(writes).toEqual([]);
    const restored = readSavedSpot(NOW, 'uid-a')!;
    expect(restored.linkedPingId).toBe(pingId);
    expect(`mycar_uid-a_${restored.sessionId}`).toBe(pingId);
  });

  it('a corrupt Ping link or session id is not used as a document path', () => {
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, linkedPingId: 'spots/../x' }));
    expect(readSavedSpot(NOW)!.linkedPingId).toBeNull();
    store.set(SAVED_SPOT_KEY, JSON.stringify({ ...releasedAppPayload, sessionId: 'a/b' }));
    const s = readSavedSpot(NOW)!;
    expect(s.sessionId).not.toContain('/');
    expect(readSavedSpot(NOW)!.sessionId).toBe(s.sessionId);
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
    expect(readSavedSpot(NOW)).toBeNull();
  });
});
