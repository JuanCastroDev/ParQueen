import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real storage module and session hook, with only the address lookup replaced.
const { store, lookup } = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  return { store, lookup: vi.fn() };
});
vi.mock('../utils/savedSpotLifecycle', () => ({ watchSavedSpotExpiry: () => () => {} }));
vi.mock('../utils/storableAddress', () => ({ storableAddress: lookup }));

import { useSavedSpotAddress } from './useSavedSpotAddress';
import { useSavedSpotSession, type SavedSpotSession } from './useSavedSpotSession';
import { myCarPingId, SAVED_SPOT_KEY, type SavedSpot } from '../utils/savedSpot';

const A = 'uid-a';
const B = 'uid-b';
let session: SavedSpotSession;
let addressFor: (spot: SavedSpot) => Promise<string>;
let renderer: TestRenderer.ReactTestRenderer | null = null;
let nextId = 0;

function MapView({ uid }: { uid: string | null }) {
  session = useSavedSpotSession(uid);
  addressFor = useSavedSpotAddress(session);
  return null;
}
const mount = async (uid: string | null) => { await act(async () => { renderer = TestRenderer.create(<MapView uid={uid} />); }); };
const show = async (uid: string | null) => { await act(async () => { renderer!.update(<MapView uid={uid} />); }); };
const stored = () => JSON.parse(store.get(SAVED_SPOT_KEY) ?? 'null');

/** What an earlier version left on the phone: an address without a word about where it came from. */
const fromEarlierVersion = (over: Record<string, unknown> = {}) => {
  const sessionId = `session-${nextId += 1}`; // the hook remembers sessions for the whole app run
  const spot = {
    ownerUid: A, lat: 40.7128, lng: -74.006, address: '123 Old Lookup St', savedAt: Date.now() - 60_000, sessionId,
    linkedPingId: myCarPingId(A, sessionId), segmentId: 'seg1', parkingSide: 'North', curbProtocolVersion: 2,
    curbResolutionStatus: 'high_confidence', curbRefreshAttempted: true, sideConfidence: 'high', ...over,
  };
  store.set(SAVED_SPOT_KEY, JSON.stringify(spot));
  return spot;
};

beforeEach(() => { store.clear(); lookup.mockReset().mockResolvedValue('120 East 13th Street'); });
afterEach(async () => { await act(async () => { renderer?.unmount(); }); renderer = null; });

describe('the address of a parked car saved by an earlier version', () => {
  it('is looked up again from the parked place and only that is stored; place, session and Ping stay', async () => {
    const before = fromEarlierVersion();
    await mount(A);
    expect(lookup.mock.calls).toEqual([[before.lng, before.lat]]);
    expect(stored()).toMatchObject({
      address: '120 East 13th Street', addressSource: 'permanent', lat: before.lat, lng: before.lng, savedAt: before.savedAt,
      sessionId: before.sessionId, linkedPingId: before.linkedPingId, segmentId: 'seg1', parkingSide: 'North',
    });
    expect(session.savedSpot?.address).toBe('120 East 13th Street');
    await expect(addressFor(session.savedSpot!)).resolves.toBe('120 East 13th Street');
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('is left out of storage and Pings when the lookup fails, and is still shown', async () => {
    lookup.mockResolvedValue('');
    const before = fromEarlierVersion();
    await mount(A);
    expect(stored()).toMatchObject({ address: '', addressSource: null, sessionId: before.sessionId, linkedPingId: before.linkedPingId });
    expect(session.savedSpot?.address).toBe('123 Old Lookup St');
    // A later change of the session neither stores it nor takes it off the screen.
    act(() => { session.unlinkPing(before.sessionId, before.linkedPingId); });
    expect(stored()).toMatchObject({ address: '', linkedPingId: null });
    expect(session.savedSpot).toMatchObject({ address: '123 Old Lookup St', linkedPingId: null });
    // Sharing asks once more; a refusal publishes no address, never the old one.
    await expect(addressFor(session.savedSpot!)).resolves.toBe('');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('is not asked for again each time the map opens, and never without need', async () => {
    lookup.mockResolvedValue('');
    fromEarlierVersion();
    await mount(A);
    await act(async () => { renderer!.unmount(); });
    await mount(A);
    expect(lookup).toHaveBeenCalledOnce();
    fromEarlierVersion({ address: '1 Known Place', addressSource: 'permanent' });
    await act(async () => { renderer!.unmount(); });
    await mount(A);
    expect(session.savedSpot?.address).toBe('1 Known Place');
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('shares one lookup between the map and a Ping that is shared meanwhile', async () => {
    let answer!: (address: string) => void;
    lookup.mockReturnValue(new Promise<string>(resolve => { answer = resolve; }));
    fromEarlierVersion();
    await mount(A);
    const forPing = addressFor(session.savedSpot!);
    await act(async () => { answer('9 Late Answer Ave'); });
    await expect(forPing).resolves.toBe('9 Late Answer Ave');
    expect(lookup).toHaveBeenCalledOnce();
  });

  it.each([
    ['the session ended', async () => { act(() => { session.end(); }); }],
    ['another account signed in', async () => { await show(B); }],
  ])('changes nothing when %s before the answer', async (_name, change) => {
    let answer!: (address: string) => void;
    lookup.mockReturnValue(new Promise<string>(resolve => { answer = resolve; }));
    fromEarlierVersion();
    await mount(A);
    await change();
    await act(async () => { answer('9 Late Answer Ave'); });
    expect(stored()).toBeNull();
    expect(session.savedSpot).toBeNull();
  });
});

it('an address taken over from another driver’s Ping is shown, not stored, until the car’s own is known', async () => {
  let answer!: (address: string) => void;
  lookup.mockReturnValue(new Promise<string>(resolve => { answer = resolve; }));
  await mount(A);
  const spot = { ...fromEarlierVersion({ address: '55 Their Ping St', linkedPingId: null }), addressSource: null } as unknown as SavedSpot;
  store.clear();
  await act(async () => { session.create(spot); });
  expect(session.savedSpot?.address).toBe('55 Their Ping St');
  expect(stored()).toMatchObject({ address: '', lat: spot.lat, lng: spot.lng });
  await act(async () => { answer('55 Own Lookup St'); });
  expect(stored()).toMatchObject({ address: '55 Own Lookup St', addressSource: 'permanent' });
});
