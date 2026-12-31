import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PING_LIVE_TTL_MS } from '../../../utils/pingLifecycle';
import { assertPingCreateAllowed, commitPingCreate, PING_SCHEDULE_HORIZON_MS } from '../pingCreateBounds';
import type { OwnPing } from './linkedPing';
import { replaceLinkedPing, replaceProblemCopy } from './replaceLinkedPing';

// The real checks before and at creation, with only Firestore replaced: a claimed Ping is cancelled for good,
// so nothing that is already known to stop the new one may be found out afterwards.
const signedIn = vi.hoisted(() => ({ currentUser: null as null | { phoneNumber: string } }));
vi.mock('../../../firebase', () => ({ auth: signedIn }));
vi.mock('firebase/firestore', () => {
  const none = { exists: () => false, data: () => ({}) };
  return {
    doc: () => ({ id: 'ref' }),
    getDocFromServer: async () => none,
    runTransaction: async (_db: unknown, run: (tx: unknown) => Promise<void>) => run({ get: async () => none, set() {}, delete() {} }),
    Timestamp: { now: () => ({ toMillis: () => Date.now() }), fromMillis: (ms: number) => ({ toMillis: () => ms }) },
  };
});

const stamp = (ms: number) => ({ toMillis: () => ms });
const claimed: OwnPing = {
  id: 'old', status: 'interested', pingMode: 'now', interestedUserId: 'driver', claimState: 'committed', claimGenerationId: 'g1',
  reportedAt: stamp(Date.now() - 60_000), expiresAt: stamp(Date.now() + 600_000),
};
const QUEENS = { lat: 40.728, lng: -73.794 };
const HOBOKEN = { lat: 40.7352, lng: -74.0278 };

/** The view's use of these parts: the same data is checked before the cancellation and written at creation. */
const change = async (place: { lat: number; lng: number }, inMs = 0) => {
  const reportedAt = Date.now() + inMs;
  const data = { ...place, reportedAt: stamp(reportedAt), expiresAt: stamp(reportedAt + PING_LIVE_TTL_MS) };
  const cancelShown = vi.fn(async () => 'deleted' as const);
  const onRemoved = vi.fn();
  const outcome = await replaceLinkedPing({
    shown: claimed,
    read: async () => ({ kind: 'found', ping: claimed }),
    assertCreateAllowed: () => assertPingCreateAllowed({}, 'u', data),
    cancelShown,
    create: async () => { await commitPingCreate({}, { uid: 'u', spotRef: { id: 'new' }, data }); return 'new'; },
    onRemoved,
  });
  return { outcome, cancelShown, onRemoved };
};

describe('changing the time of a claimed Ping that cannot be created again', () => {
  beforeEach(() => { signedIn.currentUser = { phoneNumber: '+12125550200' }; });

  it('keeps the claimed Ping when the car is outside the launch area, and says why', async () => {
    const { outcome, cancelShown, onRemoved } = await change(HOBOKEN);
    expect(outcome).toMatchObject({ kind: 'rejected', error: { reason: 'area' } });
    expect(cancelShown).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(replaceProblemCopy(outcome as never)).toEqual({ key: 'ping_errors.area' });
  });

  it('keeps the claimed Ping when the new time is out of bounds', async () => {
    const { outcome, cancelShown } = await change(QUEENS, PING_SCHEDULE_HORIZON_MS + 60_000);
    expect(outcome).toMatchObject({ kind: 'rejected', error: { reason: 'horizon' } });
    expect(cancelShown).not.toHaveBeenCalled();
  });

  it('replaces it inside the city', async () => {
    const { outcome, cancelShown } = await change(QUEENS);
    expect(outcome).toEqual({ kind: 'replaced', pingId: 'new' });
    expect(cancelShown).toHaveBeenCalledOnce();
  });

  it('treats a store reviewer the same before and at creation', async () => {
    signedIn.currentUser = { phoneNumber: '+14085550142' };
    expect((await change(HOBOKEN)).outcome).toEqual({ kind: 'replaced', pingId: 'new' });
  });

  it('still checks at creation: the first check is no permission', async () => {
    const at = Date.now();
    await expect(commitPingCreate({}, {
      uid: 'u', spotRef: { id: 'new' }, data: { ...HOBOKEN, reportedAt: stamp(at), expiresAt: stamp(at + PING_LIVE_TTL_MS) },
    })).rejects.toMatchObject({ reason: 'area' });
  });

  it('is wired that way in the map, which also removes nothing for a My Car Ping it cannot create', () => {
    const view = readFileSync('views/StreetParkingView.tsx', 'utf8').replace(/\r\n/g, '\n');
    const changeTime = view.slice(view.indexOf('const changeLinkedPingTime = async'), view.indexOf('const doDeletePing = async'));
    expect(changeTime).toContain('assertCreateAllowed: () => assertPingCreateAllowed(db, user.id, newPing()),');
    expect(changeTime).toContain('data: newPing(),');
    const share = view.slice(view.indexOf('const handleMyCarPing = async'), view.indexOf('const handleSaveSpot = async'));
    expect(share.indexOf('if (!mayPingAt(savedSpot.lat, savedSpot.lng))')).toBeGreaterThan(-1);
    expect(share.indexOf('if (!mayPingAt(savedSpot.lat, savedSpot.lng))')).toBeLessThan(share.indexOf('deleteDoc('));
  });
});
