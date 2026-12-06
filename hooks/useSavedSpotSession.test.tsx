import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Behavioral tests for the review of PR #401: the map's My Car session hook and
// the My Car Ping publish sequence, run together against the real storage
// module and an in-memory localStorage whose reads and writes can be made to fail.
const { store, faults } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const faults = { failWrites: false, failReads: false };
  (globalThis as any).localStorage = {
    getItem: (k: string) => {
      if (faults.failReads) throw new Error('SecurityError');
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (faults.failWrites) throw new Error('QuotaExceededError');
      store.set(k, String(v));
    },
    removeItem: (k: string) => { store.delete(k); },
  };
  return { store, faults };
});

vi.mock('../utils/savedSpotLifecycle', () => ({ watchSavedSpotExpiry: () => () => {} }));

import { useSavedSpotSession, type SavedSpotSession } from './useSavedSpotSession';
import { publishMyCarPing, type MyCarPingPublishDeps } from '../views/street-parking/myCarPingPublish';
import { myCarPingId, SAVED_SPOT_KEY, SAVED_SPOT_TTL_MS, type SavedSpot } from '../utils/savedSpot';

const A = 'uid-a';
const T0 = Date.now();
const B = 'uid-b';

const spotFor = (ownerUid: string, overrides: Partial<SavedSpot> = {}): SavedSpot => ({
  ownerUid,
  lat: 40.7128, lng: -74.006, address: '123 Main St', savedAt: Date.now(),
  sessionId: `session-${ownerUid}`, linkedPingId: null, segmentId: null, parkingSide: null,
  restrictionVersionId: null, segmentStreetName: null,
  streetIntelStatus: null, streetIntelReason: null, streetIntelCheckedAt: null,
  curbProtocolVersion: 2, curbResolutionStatus: 'resolving',
  curbSelector: null, curbSideConfirmation: null, curbRefreshAttempted: true,
  gpsAccuracyMeters: null, sideConfidence: 'unknown', confirmedParkingSide: null,
  ...overrides,
});

/** A session written by the released app (no owner, GPS accuracy). Synthetic values. */
const releasedPayload = (linkedTo: string | null) => {
  const sessionId = '6f1c2a54-0b8e-4a63-9d1e-2b7f3c9e8a10';
  return {
    lat: 40.7128123456789, lng: -74.0061234567891, address: '123 Main St', savedAt: T0 - 60_000,
    sessionId, linkedPingId: linkedTo ? myCarPingId(linkedTo, sessionId) : null,
    segmentId: 'seg1', parkingSide: 'North', curbProtocolVersion: 2, curbResolutionStatus: 'high_confidence',
    curbRefreshAttempted: true, gpsAccuracyMeters: 7.4, sideConfidence: 'high', confirmedParkingSide: null,
  };
};

const stored = () => {
  const raw = store.get(SAVED_SPOT_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
};
const storeRaw = (value: unknown) => store.set(SAVED_SPOT_KEY, JSON.stringify(value));

// ---- harness ---------------------------------------------------------------

let api: SavedSpotSession;
/** Every rendered (account, visible spot owner) pair, to prove no render ever shows another account's spot. */
let renders: { uid: string | null; shownOwner: string | null | undefined; unverified: boolean }[];
let resumeCheck: ((now: number) => void) | null;
const watch = (onCheck: (now: number) => void) => { resumeCheck = onCheck; return () => { resumeCheck = null; }; };

const Probe = ({ uid }: { uid: string | null }) => {
  api = useSavedSpotSession(uid, watch);
  renders.push({ uid, shownOwner: api.savedSpot?.ownerUid, unverified: api.unverifiedSpotPending });
  return null;
};

let renderer: TestRenderer.ReactTestRenderer | null;
const mount = (uid: string | null) => act(() => { renderer = TestRenderer.create(<Probe uid={uid} />); });
const signIn = (uid: string | null) => act(() => { renderer!.update(<Probe uid={uid} />); });
const run = <T,>(fn: () => T): T => { let out!: T; act(() => { out = fn(); }); return out; };

/** The map's pending-link mirror (linkedPingIdRef). */
let pendingLink: string | null;
const publishDeps = (sessionId: string, uid: string, overrides: Partial<MyCarPingPublishDeps> = {}): MyCarPingPublishDeps => ({
  sessionId,
  pingId: myCarPingId(uid, sessionId),
  pingExists: async () => false,
  linkPing: (s, p) => run(() => api.linkPing(s, p)),
  unlinkPing: (s, p) => run(() => api.unlinkPing(s, p)),
  setPendingLink: id => { pendingLink = id; },
  getPendingLink: () => pendingLink,
  create: vi.fn(async () => {}),
  ...overrides,
});

/** Never a render where the visible spot belongs to an account other than the rendered one. */
const expectNoCrossAccountRender = () => {
  for (const r of renders) {
    if (r.shownOwner !== undefined) expect(r.shownOwner).toBe(r.uid);
  }
};

beforeEach(() => {
  store.clear();
  faults.failWrites = false;
  faults.failReads = false;
  renders = [];
  resumeCheck = null;
  pendingLink = null;
  renderer = null;
});

afterEach(() => {
  act(() => renderer?.unmount());
  expectNoCrossAccountRender();
});

// ---- 1, 3: account A then account B without a normal logout ----------------

describe('account isolation', () => {
  it('A saved a spot; B signs in on a fresh start without logout: B never sees it, it is deleted, My Car saves fresh', () => {
    storeRaw(spotFor(A));
    mount(B);
    expect(api.savedSpot).toBeNull();
    expect(renders.every(r => r.shownOwner === undefined)).toBe(true);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    // My Car button / save-path duplicate check
    expect(run(() => api.restore())).toBeNull();
    expect(run(() => api.create(spotFor(B)))).toBe(true);
    expect(api.savedSpot?.ownerUid).toBe(B);
    expect(stored().ownerUid).toBe(B);
  });

  it('switching from A to B while the map stays mounted drops A’s spot before B ever renders it', () => {
    mount(A);
    run(() => api.create(spotFor(A)));
    expect(api.savedSpot?.ownerUid).toBe(A);
    signIn(B);
    expect(api.savedSpot).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    expect(run(() => api.restore())).toBeNull();
    // A late callback from A's session can neither update nor link it.
    expect(run(() => api.update(`session-${A}`, s => ({ ...s, address: 'late' })))).toBe('gone');
    expect(run(() => api.linkPing(`session-${A}`, myCarPingId(A, `session-${A}`)))).toBe('gone');
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    expect(api.savedSpot).toBeNull();
  });

  it('an in-memory (storage blocked) session of A is dropped when B signs in', () => {
    faults.failReads = true;
    faults.failWrites = true;
    mount(A);
    expect(run(() => api.create(spotFor(A)))).toBe(true);
    expect(api.savedSpot?.ownerUid).toBe(A);
    signIn(B);
    expect(api.savedSpot).toBeNull();
    expect(run(() => api.restore())).toBeNull();
  });

  it('a spot cannot be created for another account', () => {
    mount(A);
    expect(run(() => api.create(spotFor(B)))).toBe(false);
    expect(api.savedSpot).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('sign-out hides the spot immediately and leaves storage to logout', () => {
    storeRaw(spotFor(A));
    mount(A);
    expect(api.savedSpot?.ownerUid).toBe(A);
    signIn(null);
    expect(api.savedSpot).toBeNull();
    expect(run(() => api.restore())).toBeNull();
    expect(run(() => api.create(spotFor(A)))).toBe(false);
  });
});

// ---- 2: authentication not yet resolved ------------------------------------

describe('authentication not yet resolved', () => {
  it('shows nothing and changes nothing until the account is known, then shows only that account’s spot', () => {
    storeRaw(spotFor(A));
    const before = store.get(SAVED_SPOT_KEY);
    mount(null);
    expect(api.savedSpot).toBeNull();
    expect(api.unverifiedSpotPending).toBe(false);
    expect(run(() => api.restore())).toBeNull();
    expect(run(() => api.update(`session-${A}`, s => s))).toBe('gone');
    expect(store.get(SAVED_SPOT_KEY)).toBe(before);
    signIn(A);
    expect(api.savedSpot?.sessionId).toBe(`session-${A}`);
  });
});

// ---- 4: My Car button and restore paths ------------------------------------

describe('My Car button and restore', () => {
  it('restores the account’s own stored spot when the map has none in memory', () => {
    mount(A);
    expect(api.savedSpot).toBeNull();
    storeRaw(spotFor(A)); // saved by another tab of the same account
    expect(run(() => api.restore())?.sessionId).toBe(`session-${A}`);
    expect(api.savedSpot?.sessionId).toBe(`session-${A}`);
  });

  it('restore re-reads storage: another account’s spot that appeared meanwhile is deleted, not shown', () => {
    mount(A);
    storeRaw(spotFor(B));
    expect(run(() => api.restore())).toBeNull();
    expect(api.savedSpot).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('restore drops a session that was ended elsewhere or expired', () => {
    mount(A);
    run(() => api.create(spotFor(A)));
    store.delete(SAVED_SPOT_KEY); // ended in another tab
    expect(run(() => api.restore())).toBeNull();
    expect(api.savedSpot).toBeNull();
    run(() => api.create(spotFor(A, { savedAt: Date.now() - SAVED_SPOT_TTL_MS - 1 })));
    expect(run(() => api.restore())).toBeNull();
  });

  it('resume drops an expired session from the map and reconciles with storage', () => {
    mount(A);
    run(() => api.create(spotFor(A)));
    act(() => resumeCheck!(Date.now() + SAVED_SPOT_TTL_MS + 1));
    expect(api.savedSpot).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });
});

// ---- 5, 6: late callbacks, write failures, blocked storage -----------------

describe('late callbacks and storage failures', () => {
  it('a curb result arriving after the session ended changes nothing and is not shown', () => {
    mount(A);
    run(() => api.create(spotFor(A)));
    run(() => api.end());
    expect(run(() => api.update(`session-${A}`, s => ({ ...s, curbResolutionStatus: 'high_confidence' })))).toBe('gone');
    expect(api.savedSpot).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('a curb result is merged onto the stored session, so a Ping link made meanwhile is kept', () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    run(() => api.linkPing(sessionId, myCarPingId(A, sessionId)));
    run(() => api.update(sessionId, current => ({ ...current, curbResolutionStatus: 'high_confidence', segmentId: 'seg9' })));
    expect(api.savedSpot).toMatchObject({ linkedPingId: myCarPingId(A, sessionId), segmentId: 'seg9' });
    expect(stored()).toMatchObject({ linkedPingId: myCarPingId(A, sessionId), segmentId: 'seg9' });
  });

  it('a failed write leaves the map on the stored value: no phantom link, no altered metadata', () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    faults.failWrites = true;
    expect(run(() => api.linkPing(sessionId, myCarPingId(A, sessionId)))).toBe('rejected');
    expect(run(() => api.update(sessionId, s => ({ ...s, confirmedParkingSide: 'North' })))).toBe('rejected');
    expect(api.savedSpot).toMatchObject({ linkedPingId: null, confirmedParkingSide: null });
    expect(stored()).toMatchObject({ linkedPingId: null, confirmedParkingSide: null });
  });

  it('a missing or expired stored session clears the map instead of updating it', () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    store.delete(SAVED_SPOT_KEY);
    expect(run(() => api.linkPing(sessionId, 'x'))).toBe('gone');
    expect(api.savedSpot).toBeNull();

    run(() => api.create(spotFor(A)));
    storeRaw({ ...stored(), savedAt: Date.now() - SAVED_SPOT_TTL_MS - 1 });
    expect(run(() => api.update(sessionId, s => s))).toBe('gone');
    expect(api.savedSpot).toBeNull();
  });

  it('blocked storage keeps the existing in-memory session working (private mode)', () => {
    faults.failReads = true;
    faults.failWrites = true;
    mount(A);
    const sessionId = `session-${A}`;
    expect(run(() => api.create(spotFor(A)))).toBe(true);
    expect(run(() => api.update(sessionId, s => ({ ...s, confirmedParkingSide: 'North' })))).toBe('memory_only');
    expect(run(() => api.linkPing(sessionId, myCarPingId(A, sessionId)))).toBe('memory_only');
    expect(api.savedSpot).toMatchObject({ confirmedParkingSide: 'North', linkedPingId: myCarPingId(A, sessionId) });
    expect(run(() => api.update('other-session', s => s))).toBe('gone');
    run(() => api.end());
    expect(api.savedSpot).toBeNull();
  });
});

// ---- 5, 7, 8: My Car Ping publication ---------------------------------------

describe('My Car Ping publication', () => {
  it('publishes once with the deterministic id and records the link first', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    let linkAtCreate: string | null | undefined;
    const deps = publishDeps(sessionId, A, { create: vi.fn(async () => { linkAtCreate = stored().linkedPingId; }) });
    await expect(publishMyCarPing(deps)).resolves.toEqual({ kind: 'shared' });
    expect(deps.pingId).toBe(`mycar_${A}_${sessionId}`);
    expect(deps.create).toHaveBeenCalledOnce();
    expect(linkAtCreate).toBe(deps.pingId);
    expect(pendingLink).toBe(deps.pingId);
    expect(api.savedSpot?.linkedPingId).toBe(deps.pingId);
  });

  it('a retry after an earlier create landed finds it by id and does not publish again', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    const deps = publishDeps(sessionId, A, { pingExists: async () => true });
    await expect(publishMyCarPing(deps)).resolves.toEqual({ kind: 'already_shared' });
    expect(deps.create).not.toHaveBeenCalled();
    expect(stored().linkedPingId).toBe(deps.pingId);
  });

  it('an unknown existence check still uses the deterministic id, so a duplicate cannot be created', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    const deps = publishDeps(sessionId, A, { pingExists: async () => { throw new Error('offline'); } });
    await expect(publishMyCarPing(deps)).resolves.toEqual({ kind: 'shared' });
    expect(deps.pingId).toBe(myCarPingId(A, sessionId));
  });

  it('the session ends while the existence check is in flight: nothing is published or linked', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    let release!: (exists: boolean) => void;
    const deps = publishDeps(sessionId, A, { pingExists: () => new Promise<boolean>(r => { release = r; }) });
    const pending = publishMyCarPing(deps);
    run(() => api.end());
    release(false);
    await expect(pending).resolves.toEqual({ kind: 'session_ended' });
    expect(deps.create).not.toHaveBeenCalled();
    expect(pendingLink).toBeNull();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    expect(api.savedSpot).toBeNull();
  });

  it('the account changes while the existence check is in flight: nothing is published for the old session', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    let release!: (exists: boolean) => void;
    const deps = publishDeps(sessionId, A, { pingExists: () => new Promise<boolean>(r => { release = r; }) });
    const pending = publishMyCarPing(deps);
    signIn(B);
    release(false);
    await expect(pending).resolves.toEqual({ kind: 'session_ended' });
    expect(deps.create).not.toHaveBeenCalled();
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('a link that cannot be stored stops the publish', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    faults.failWrites = true;
    const deps = publishDeps(sessionId, A);
    await expect(publishMyCarPing(deps)).resolves.toEqual({ kind: 'not_saved' });
    expect(deps.create).not.toHaveBeenCalled();
    expect(pendingLink).toBeNull();
    expect(api.savedSpot?.linkedPingId).toBeNull();
  });

  it('failed create: rollback keeps a newer update and leaves no phantom link in storage, map or marker mirror', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    const deps = publishDeps(sessionId, A, {
      create: vi.fn(async () => {
        // A curb result lands while the create is in flight.
        run(() => api.update(sessionId, s => ({ ...s, confirmedParkingSide: 'North', segmentId: 'seg9' })));
        throw new Error('permission-denied');
      }),
    });
    const outcome = await publishMyCarPing(deps);
    expect(outcome.kind).toBe('failed');
    expect(stored()).toMatchObject({ sessionId, linkedPingId: null, confirmedParkingSide: 'North', segmentId: 'seg9' });
    expect(api.savedSpot).toMatchObject({ linkedPingId: null, confirmedParkingSide: 'North', segmentId: 'seg9' });
    expect(pendingLink).toBeNull();
    // A retry uses the same id: a create that did land is found instead of duplicated.
    const retry = publishDeps(sessionId, A, { pingExists: async () => true });
    await expect(publishMyCarPing(retry)).resolves.toEqual({ kind: 'already_shared' });
    expect(retry.pingId).toBe(deps.pingId);
  });

  it('failed create whose rollback cannot be written still clears the link from the map', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    const deps = publishDeps(sessionId, A, {
      create: vi.fn(async () => { faults.failWrites = true; throw new Error('unavailable'); }),
    });
    expect((await publishMyCarPing(deps)).kind).toBe('failed');
    expect(api.savedSpot?.linkedPingId).toBeNull();
    expect(pendingLink).toBeNull();
  });

  it('failed create after the session ended does not resurrect it', async () => {
    mount(A);
    const sessionId = `session-${A}`;
    run(() => api.create(spotFor(A)));
    const deps = publishDeps(sessionId, A, {
      create: vi.fn(async () => { run(() => api.end()); throw new Error('aborted'); }),
    });
    expect((await publishMyCarPing(deps)).kind).toBe('failed');
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
    expect(api.savedSpot).toBeNull();
  });
});

// ---- 9, 10: legacy sessions and in-place upgrade ---------------------------

describe('sessions saved before ownership was recorded', () => {
  it('a signed-in user’s linked session from the released app is shown on the first render after an in-place upgrade', () => {
    storeRaw(releasedPayload(A));
    mount(A);
    expect(renders[0].shownOwner).toBe(A);
    expect(api.savedSpot).toMatchObject({ ownerUid: A, address: '123 Main St', linkedPingId: myCarPingId(A, releasedPayload(A).sessionId) });
    expect(api.unverifiedSpotPending).toBe(false);
    expect(stored().ownerUid).toBe(A);
    expect(stored()).not.toHaveProperty('gpsAccuracyMeters');
  });

  it('an unlinked released session is held back: no location is exposed until the user confirms it', () => {
    storeRaw(releasedPayload(null));
    mount(A);
    expect(api.savedSpot).toBeNull();
    expect(api.unverifiedSpotPending).toBe(true);
    expect(run(() => api.restore())).toBeNull(); // My Car button does not reveal it
    expect(stored()).toEqual(releasedPayload(null)); // and nothing was rewritten
  });

  it('confirming keeps the session for this account only', () => {
    storeRaw(releasedPayload(null));
    mount(A);
    const claimed = run(() => api.claimUnverified());
    expect(claimed).toMatchObject({ ownerUid: A, address: '123 Main St', sessionId: releasedPayload(null).sessionId });
    expect(api.savedSpot?.ownerUid).toBe(A);
    expect(api.unverifiedSpotPending).toBe(false);
    signIn(B);
    expect(api.savedSpot).toBeNull();
    expect(api.unverifiedSpotPending).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('“not mine” deletes it', () => {
    storeRaw(releasedPayload(null));
    mount(B);
    run(() => api.discardUnverified());
    expect(api.unverifiedSpotPending).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('confirming fails closed when ownership cannot be written', () => {
    storeRaw(releasedPayload(null));
    mount(A);
    faults.failWrites = true;
    expect(run(() => api.claimUnverified())).toBeNull();
    expect(api.savedSpot).toBeNull();
    expect(api.unverifiedSpotPending).toBe(true);
  });

  it('a linked released session of another account is deleted, never offered', () => {
    storeRaw(releasedPayload(A));
    mount(B);
    expect(api.savedSpot).toBeNull();
    expect(api.unverifiedSpotPending).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('nothing is offered while signed out', () => {
    storeRaw(releasedPayload(null));
    mount(null);
    expect(api.unverifiedSpotPending).toBe(false);
    expect(run(() => api.claimUnverified())).toBeNull();
    expect(stored()).toEqual(releasedPayload(null));
  });
});

// ---- T911: the ownership prompt's dismissal lasts for the app session -------

describe('ownership prompt dismissal lasts for the app session', () => {
  // The dismissal lives in the hook module's memory. Each test starts a new app
  // (a fresh module instance, as a cold start gets a fresh JavaScript realm);
  // startApp() mid-test is a genuine relaunch.
  let hook: typeof useSavedSpotSession;
  const startApp = async () => {
    vi.resetModules();
    hook = (await import('./useSavedSpotSession')).useSavedSpotSession;
  };
  const MapProbe = ({ uid }: { uid: string | null }) => {
    api = hook(uid, watch);
    renders.push({ uid, shownOwner: api.savedSpot?.ownerUid, unverified: api.unverifiedSpotPending });
    return null;
  };
  // App.tsx renders MapView only on the Map and Messages views, so changing tabs
  // and opening Sign Scanner unmount the map; coming back mounts it again.
  const openMap = (uid: string | null) => act(() => { renderer = TestRenderer.create(<MapProbe uid={uid} />); });
  const leaveMap = () => act(() => { renderer?.unmount(); renderer = null; });
  const switchAccount = (uid: string | null) => act(() => { renderer!.update(<MapProbe uid={uid} />); });
  const resume = (now = Date.now()) => run(() => resumeCheck!(now));
  const legacy = releasedPayload(null);
  /** The prompt is hidden and nothing about the spot is shown or changed. */
  const expectHiddenAndUntouched = () => {
    expect(api.unverifiedPromptVisible).toBe(false);
    expect(api.unverifiedSpotPending).toBe(true);
    expect(api.savedSpot).toBeNull();
    expect(stored()).toEqual(legacy);
  };

  beforeEach(startApp);

  it('shows the prompt when an unverified spot is first detected; dismissing hides it and leaves the spot untouched', () => {
    storeRaw(legacy);
    openMap(A);
    expect(api.unverifiedPromptVisible).toBe(true);
    expect(api.savedSpot).toBeNull();
    run(() => api.dismissUnverifiedPrompt());
    expectHiddenAndUntouched();
    expect(run(() => api.restore())).toBeNull(); // still not adopted, not revealed
    expect(stored()).toEqual(legacy);
  });

  it.each(['changing to another tab', 'opening and leaving Sign Scanner'])('stays hidden after %s remounts the map', () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    leaveMap();
    openMap(A);
    expectHiddenAndUntouched();
    leaveMap();
    openMap(A);
    expectHiddenAndUntouched();
  });

  it('stays hidden after the app goes to the background and resumes', () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    resume();
    expectHiddenAndUntouched();
    leaveMap();
    openMap(A);
    resume();
    expectHiddenAndUntouched();
  });

  it('does not extend the spot’s lifetime: a resume after it expires deletes it', () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    resume(legacy.savedAt + SAVED_SPOT_TTL_MS + 1);
    expect(api.unverifiedSpotPending).toBe(false);
    expect(api.unverifiedPromptVisible).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('is asked again at a genuine new app start', async () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    leaveMap();
    await startApp();
    openMap(A);
    expect(api.unverifiedPromptVisible).toBe(true);
    expect(api.savedSpot).toBeNull();
    expect(stored()).toEqual(legacy);
  });

  it('another account is still asked, and the dismissing account stays dismissed', () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    switchAccount(B);
    expect(api.unverifiedPromptVisible).toBe(true);
    expect(api.savedSpot).toBeNull();
    switchAccount(A);
    expectHiddenAndUntouched();
    switchAccount(null);
    expect(api.unverifiedPromptVisible).toBe(false);
    switchAccount(B);
    expect(api.unverifiedPromptVisible).toBe(true);
  });

  it('a different unverified spot is asked again', () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    storeRaw({ ...legacy, sessionId: '0d9e8f7a-1b2c-4d3e-8f4a-5b6c7d8e9f01', savedAt: T0 - 30_000 });
    resume();
    expect(api.unverifiedPromptVisible).toBe(true);
    expect(api.savedSpot).toBeNull();
  });

  it('holds for a released session with no stored session id', () => {
    const { sessionId: _omit, ...noSession } = legacy;
    storeRaw(noSession);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    leaveMap();
    openMap(A);
    resume();
    expect(api.unverifiedPromptVisible).toBe(false);
    expect(api.unverifiedSpotPending).toBe(true);
    expect(stored()).toEqual(noSession);
  });

  it('confirming still records this account as the owner', () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    expect(run(() => api.claimUnverified())).toMatchObject({ ownerUid: A, sessionId: legacy.sessionId });
    expect(api.savedSpot?.ownerUid).toBe(A);
    expect(api.unverifiedSpotPending).toBe(false);
    expect(api.unverifiedPromptVisible).toBe(false);
  });

  it('“not mine” still deletes it, after a dismissal and a relaunch', async () => {
    storeRaw(legacy);
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    leaveMap();
    await startApp();
    openMap(A);
    run(() => api.discardUnverified());
    expect(api.unverifiedPromptVisible).toBe(false);
    expect(store.has(SAVED_SPOT_KEY)).toBe(false);
  });

  it('dismissing does nothing while signed out or with nothing pending', () => {
    storeRaw(legacy);
    openMap(null);
    run(() => api.dismissUnverifiedPrompt());
    switchAccount(A);
    expect(api.unverifiedPromptVisible).toBe(true);
    expect(stored()).toEqual(legacy);
    leaveMap();
    store.clear();
    openMap(A);
    run(() => api.dismissUnverifiedPrompt());
    storeRaw(legacy);
    resume();
    expect(api.unverifiedPromptVisible).toBe(true);
  });
});
