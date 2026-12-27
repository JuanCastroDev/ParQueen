import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../i18n';

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
});

vi.mock('../../firebase', () => ({ db: {} }));

const { deleteDoc, notices } = vi.hoisted(() => ({
  deleteDoc: vi.fn(async (_ref: any) => {}),
  notices: { emit: null as null | ((snap: any) => void) },
}));

vi.mock('firebase/firestore', () => ({
  addDoc: vi.fn(),
  collection: vi.fn((_db, name) => ({ __collection: name })),
  deleteDoc,
  doc: vi.fn((_db, col, id) => ({ __col: col, __id: id })),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => undefined })),
  getDocs: vi.fn(async () => ({ empty: true, docs: [] })),
  increment: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn((target: any, onNext: (snap: any) => void) => {
    if (target?.__query?.[0]?.__collection === 'spotNotifications') notices.emit = onNext;
    return () => {};
  }),
  orderBy: vi.fn(),
  query: vi.fn((...args) => ({ __query: args })),
  runTransaction: vi.fn(),
  setDoc: vi.fn(),
  Timestamp: { fromMillis: (ms: number) => ({ toMillis: () => ms }), now: () => ({ toMillis: () => Date.now() }) },
  updateDoc: vi.fn(),
  where: vi.fn(),
}));
vi.mock('./cancelClaimCallable', () => ({ cancelClaimCallable: vi.fn(), cancelLegacyClaimCallable: vi.fn() }));
vi.mock('./completeHandoffSuccessCallable', () => ({ completeHandoffSuccessCallable: vi.fn() }));
vi.mock('../../utils/errorReporting', () => ({ reportCriticalActionFailure: vi.fn(), captureClientException: vi.fn() }));

import { useInterestFlow } from './useInterestFlow';

const claim = (spotId: string, startedAt: number) => ({
  id: spotId, lat: 40.7, lng: -73.9, address: '1 Main St', title: '1 Main St', type: 'free' as const,
  finderId: 'finder-1', finderName: 'Finder', interestedUserId: 'driver-1', status: 'interested' as const,
  geohash: 'dr5regw', claimStartedAt: { toMillis: () => startedAt },
});

function mount(spot: ReturnType<typeof claim>) {
  let flow!: ReturnType<typeof useInterestFlow>;
  const Harness = ({ freeSpots }: { freeSpots: any[] }) => {
    flow = useInterestFlow({
      selectedItem: null, setSelectedItem: vi.fn(), user: { id: 'driver-1', username: 'Driver', crowns: 0 },
      freeSpots, userLocation: null, mapRef: { current: null }, activeRouteDestinationRef: { current: null },
    });
    return null;
  };
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(<Harness freeSpots={[spot]} />); });
  return {
    getFlow: () => flow,
    reclaim: (next: ReturnType<typeof claim>) => act(() => { renderer.update(<Harness freeSpots={[next]} />); }),
    unmount: () => act(() => { renderer.unmount(); }),
  };
}

const arrive = (id: string, spotId: string, type = 'owner_leaving_now') => act(() => {
  notices.emit!({ docChanges: () => [{
    type: 'added', doc: { ref: { id }, data: () => ({ type, spotId, message: 'x' }) },
  }] });
});

beforeEach(() => {
  vi.useFakeTimers();
  deleteDoc.mockClear();
  notices.emit = null;
});

describe('"leaving now" is shown once per claim', () => {
  it('shows the first copy, and only deletes the ones after it', () => {
    const { getFlow } = mount(claim('spot-a', 1));
    arrive('n1', 'spot-a');
    expect(getFlow().driverNotification).toBe(t('claim_toast.body_owner_leaving'));
    act(() => { vi.advanceTimersByTime(6_000); });
    arrive('n2', 'spot-a');
    arrive('n3', 'spot-a');
    expect(getFlow().driverNotification).toBeNull();
    expect(deleteDoc.mock.calls.map(([ref]: any) => ref.id)).toEqual(['n1', 'n2', 'n3']);
  });

  it('stays quiet after the map view remounts', () => {
    const first = mount(claim('spot-b', 1));
    arrive('n1', 'spot-b');
    first.unmount();
    const second = mount(claim('spot-b', 1));
    arrive('n2', 'spot-b');
    expect(second.getFlow().driverNotification).toBeNull();
  });

  it('tells a new claim on the same Ping again, and leaves other notices alone', () => {
    const view = mount(claim('spot-c', 1));
    arrive('n1', 'spot-c');
    act(() => { vi.advanceTimersByTime(6_000); });
    view.reclaim(claim('spot-c', 2));
    arrive('n2', 'spot-c');
    expect(view.getFlow().driverNotification).toBe(t('claim_toast.body_owner_leaving'));
    arrive('n3', 'spot-c', 'claimer_cancelled');
    expect(view.getFlow().driverNotification).toBe(t('claim_toast.body_claimer_cancelled'));
  });
});
