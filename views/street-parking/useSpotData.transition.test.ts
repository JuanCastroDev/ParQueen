import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { timestampToMillis } from '../../utils/pingLifecycle';

// Minimal localStorage polyfill — this vitest environment is plain Node,
// with no DOM globals at all (not even jsdom), and useSpotData.ts reads/
// writes a couple of small localStorage keys.
if (typeof (globalThis as any).localStorage === 'undefined') {
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
    };
}

// Mock the firebase app module (avoids real Firebase/Analytics init).
vi.mock('../../firebase', () => ({ db: {} }));

// The two sources the hook combines. The discoverPings callable: each request
// waits for the test. The participant listeners: keyed by the field they query.
type Call = { area: { lat: number; lng: number; radiusMiles: number }; resolve: (docs: any[]) => void };
const calls: Call[] = [];
const participantListeners = new Map<string, (snap: any) => void>();

vi.mock('firebase/app', () => ({ getApp: () => ({}) }));
vi.mock('firebase/functions', () => ({
    getFunctions: () => ({}),
    httpsCallable: () => (area: any) => new Promise(resolve => {
        calls.push({
            area,
            resolve: docs => resolve({ data: { pings: docs.map(d => ({
                ...d.data, id: d.id,
                reportedAt: d.data.reportedAt.toMillis(), expiresAt: d.data.expiresAt.toMillis(),
            })) } }),
        });
    }),
}));

vi.mock('firebase/firestore', () => {
    return {
        collection: (_db: any, name: string) => ({ __collection: name, wheres: [] as any[] }),
        query: (base: any, ...clauses: any[]) => {
            const q = { ...base, wheres: [...base.wheres] };
            clauses.forEach(c => c(q));
            return q;
        },
        where: (field: string, op: string, value: any) => (q: any) => q.wheres.push({ field, op, value }),
        onSnapshot: (q: any, onNext: any) => {
            const field = q.wheres[0].field;
            participantListeners.set(field, onNext);
            return () => { participantListeners.delete(field); };
        },
        Timestamp: {
            fromMillis: (ms: number) => ({ toMillis: () => ms }),
        },
    };
});

/** The server answers the latest request. */
async function answer(docs: Array<{ id: string; data: any }>) {
    await act(async () => { calls[calls.length - 1].resolve(docs); });
}

/** One participant listener delivers a snapshot. */
async function participant(field: 'finderId' | 'interestedUserId', docs: Array<{ id: string; data: any }>) {
    await act(async () => {
        participantListeners.get(field)!({ docs: docs.map(d => ({ id: d.id, data: () => d.data })) });
    });
}

// Import AFTER the mocks are set up.
const { useSpotData } = await import('./useSpotData');

function fakeSpot(id: string, lat: number, lng: number, geohash: string) {
    return {
        id,
        data: {
            lat, lng, geohash,
            status: 'available',
            finderId: 'someone-else',
            reportedAt: { toMillis: () => Date.now() },
            expiresAt: { toMillis: () => Date.now() + 3_600_000 },
            address: 'Test Address',
        },
    };
}

describe('useSpotData transition semantics (real hook, mocked Firestore, DOM-free renderer)', () => {
    beforeEach(() => {
        calls.length = 0;
        participantListeners.clear();
        localStorage.clear();
    });

    // Centers far enough apart that buildGeoQueryRanges produces disjoint
    // range sets, matching the PR review's "Region A" / "Region B" scenario.
    // searchCenter is [lng, lat] (matching useSpotData's own convention —
    // see radiusFilteredItems: centerLat = searchCenter[1]).
    const CENTER_A: [number, number] = [-73.9840, 40.7549]; // Midtown Manhattan
    const CENTER_B: [number, number] = [-74.0785, 40.6437]; // Staten Island (St. George)

    function Harness({ center, radius, onResult }: { center: [number, number]; radius: number; onResult: (r: any) => void }) {
        const result = useSpotData({
            userId: 'me',
            blockedUsers: [],
            searchCenter: center,
            showFree: true,
            showPaid: false,
            filterRadiusMiles: radius,
        });
        onResult(result);
        return null;
    }

    it('keeps region A on screen until the server answers for region B', async () => {
        let latest: any = null;
        const onResult = (r: any) => { latest = r; };

        let renderer: TestRenderer.ReactTestRenderer;
        await act(async () => {
            renderer = TestRenderer.create(React.createElement(Harness, { center: CENTER_A, radius: 2, onResult }));
        });
        await answer([fakeSpot('spotA', CENTER_A[1], CENTER_A[0], 'dr5regy1')]);
        expect(latest.radiusFilteredItems.map((it: any) => it.id)).toEqual(['spotA']);

        // The user pans to B; its request is still unanswered.
        await act(async () => {
            renderer!.update(React.createElement(Harness, { center: CENTER_B, radius: 2, onResult }));
        });
        expect(calls).toHaveLength(2);
        expect(calls[1].area).toEqual({ lat: CENTER_B[1], lng: CENTER_B[0], radiusMiles: 2 });
        // No empty-map flash: A is still filtered against A's own center.
        expect(latest.radiusFilteredItems.map((it: any) => it.id)).toEqual(['spotA']);

        await answer([fakeSpot('spotB', CENTER_B[1], CENTER_B[0], 'dr1regy1')]);
        expect(latest.radiusFilteredItems.map((it: any) => it.id)).toEqual(['spotB']);
    });

    it('maps claimStartedAt from the Firestore document so the cancel fingerprint is non-null', async () => {
        let latest: any = null;
        const onResult = (r: any) => { latest = r; };

        await act(async () => {
            TestRenderer.create(React.createElement(Harness, { center: CENTER_A, radius: 2, onResult }));
        });

        await answer([]);
        const started = { toMillis: () => 1_700_000_123_000 };
        await participant('interestedUserId', [{
                        id: 'claimed',
                        data: {
                            lat: CENTER_A[1],
                            lng: CENTER_A[0],
                            geohash: 'dr5regy1',
                            status: 'interested',
                            finderId: 'owner',
                            interestedUserId: 'me',
                            reportedAt: { toMillis: () => Date.now() },
                            expiresAt: { toMillis: () => Date.now() + 3_600_000 },
                            address: 'Claimed curb',
                            claimStartedAt: started,
                        },
                    }]);

        const mapped = latest.freeSpots.find((spot: any) => spot.id === 'claimed');
        const visible = latest.radiusFilteredItems.find((spot: any) => spot.id === 'claimed');
        expect(mapped.claimStartedAt).toBe(started);
        expect(visible.claimStartedAt).toBe(started);
        expect(timestampToMillis(visible.claimStartedAt)).toBe(1_700_000_123_000);

        await participant('interestedUserId', []);
        await answer([fakeSpot('plain', CENTER_A[1], CENTER_A[0], 'dr5regy1')]);
        const plain = latest.freeSpots.find((spot: any) => spot.id === 'plain');
        expect(plain.claimStartedAt).toBeNull();
        expect(timestampToMillis(plain.claimStartedAt)).toBe(0);
    });

    it('maps claimState and arrivedAt onto MapItem for a later resume read', async () => {
        let latest: any = null;
        const onResult = (r: any) => { latest = r; };

        await act(async () => {
            TestRenderer.create(React.createElement(Harness, { center: CENTER_A, radius: 2, onResult }));
        });

        await answer([]);
        const arrivedAt = { toMillis: () => 1_700_000_999_000 };
        await participant('interestedUserId', [{
                        id: 'arrived-fields',
                        data: {
                            lat: CENTER_A[1],
                            lng: CENTER_A[0],
                            geohash: 'dr5regy1',
                            status: 'interested',
                            finderId: 'owner',
                            interestedUserId: 'me',
                            reportedAt: { toMillis: () => Date.now() },
                            expiresAt: { toMillis: () => Date.now() + 3_600_000 },
                            address: 'Arrival fields',
                            claimState: 'arrived_pending_outcome',
                            arrivedAt,
                        },
                    }]);

        const mapped = latest.freeSpots.find((spot: any) => spot.id === 'arrived-fields');
        expect(mapped.claimState).toBe('arrived_pending_outcome');
        expect(mapped.arrivedAt).toBe(arrivedAt);
    });
});

describe('useSpotData two-way block list', () => {
    beforeEach(() => {
        calls.length = 0;
        participantListeners.clear();
        localStorage.clear();
    });

    it('drops a hidden driver\'s Ping without a new answer and restores it on unblock', async () => {
        const center: [number, number] = [-73.9840, 40.7549];
        const none: string[] = [];
        const hidden = ['someone-else'];
        let latest: any = null;
        function Harness({ blocked }: { blocked: string[] }) {
            latest = useSpotData({ userId: 'me', blockedUsers: blocked, searchCenter: center, showFree: true, showPaid: false, filterRadiusMiles: 2 });
            return null;
        }
        let renderer: TestRenderer.ReactTestRenderer;
        await act(async () => { renderer = TestRenderer.create(React.createElement(Harness, { blocked: none })); });
        await answer([fakeSpot('spotA', center[1], center[0], 'dr5regy1')]);
        expect(latest.radiusFilteredItems.map((it: any) => it.id)).toEqual(['spotA']);

        await act(async () => { renderer!.update(React.createElement(Harness, { blocked: hidden })); });
        expect([latest.freeSpots, latest.activeSpots, latest.radiusFilteredItems]).toEqual([[], [], []]);

        await act(async () => { renderer!.update(React.createElement(Harness, { blocked: none })); });
        expect(latest.radiusFilteredItems.map((it: any) => it.id)).toEqual(['spotA']);
    });
});

describe('useSpotData own and claimed Pings', () => {
    const center: [number, number] = [-73.9840, 40.7549];
    let latest: any = null;
    function Harness() {
        latest = useSpotData({ userId: 'me', blockedUsers: [], searchCenter: center, showFree: true, showPaid: false, filterRadiusMiles: 2 });
        return null;
    }
    const ids = () => latest.radiusFilteredItems.map((it: any) => it.id);

    beforeEach(() => {
        calls.length = 0;
        participantListeners.clear();
        localStorage.clear();
    });

    it('draws the Ping the viewer claimed from the participant listener, once', async () => {
        await act(async () => { TestRenderer.create(React.createElement(Harness)); });
        const claimed = fakeSpot('mineClaimed', center[1], center[0], 'dr5regy1');
        // The server's last answer still lists it as open.
        await answer([claimed]);
        await participant('interestedUserId', [{ id: claimed.id, data: { ...claimed.data, status: 'interested', interestedUserId: 'me' } }]);
        expect(ids()).toEqual(['mineClaimed']);
        expect(latest.activeSpots.map((it: any) => it.status)).toEqual(['interested']);
    });

    it('a released claim or deleted own Ping leaves at once and the server is asked again', async () => {
        await act(async () => { TestRenderer.create(React.createElement(Harness)); });
        const claimed = fakeSpot('released', center[1], center[0], 'dr5regy1');
        await answer([claimed]);
        await participant('interestedUserId', [{ id: claimed.id, data: { ...claimed.data, status: 'interested', interestedUserId: 'me' } }]);
        const before = calls.length;

        await participant('interestedUserId', []);
        expect(latest.freeSpots).toEqual([]);
        expect(calls.length).toBe(before + 1);
        // It is open again, so the next answer may list it.
        await answer([claimed]);
        expect(ids()).toEqual(['released']);
    });

    it('shows the viewer\'s own open Ping without waiting for the server', async () => {
        await act(async () => { TestRenderer.create(React.createElement(Harness)); });
        const own = fakeSpot('own', center[1], center[0], 'dr5regy1');
        await participant('finderId', [{ id: own.id, data: { ...own.data, finderId: 'me' } }]);
        expect(latest.activeSpots.map((it: any) => it.id)).toEqual(['own']);
    });
});
