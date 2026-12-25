import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { area: any; resolve: (pings: any[]) => void; reject: (err: unknown) => void };
const calls: Call[] = [];

vi.mock('firebase/app', () => ({ getApp: () => ({}) }));
vi.mock('firebase/functions', () => ({
    getFunctions: () => ({}),
    httpsCallable: (_functions: unknown, name: string) => (area: any) => new Promise((resolve, reject) => {
        if (name !== 'discoverPings') throw new Error(`unexpected callable ${name}`);
        calls.push({ area, resolve: pings => resolve({ data: { pings } }), reject });
    }),
}));

const listeners = new Map<string, () => void>();
const page = { visibilityState: 'visible' };
vi.stubGlobal('document', {
    get visibilityState() { return page.visibilityState; },
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
});
vi.stubGlobal('window', {
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
});

const { createPingDiscoveryFeed, fetchOpenPings, DISCOVERY_POLL_MS } = await import('./pingDiscoveryFeed');

const HERE = { lat: 40.7549, lng: -73.984, radiusMiles: 2 };
const FAR = { lat: 40.6437, lng: -74.0785, radiusMiles: 2 };
const settle = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const last = () => calls[calls.length - 1];

function start() {
    const seen: Array<[string[], string]> = [];
    const errors: unknown[] = [];
    const feed = createPingDiscoveryFeed<string>({
        onPings: (pings, metadata) => seen.push([pings.map(p => p.id), metadata]),
        onError: error => errors.push(error),
    });
    return { feed, seen, errors };
}

describe('pingDiscoveryFeed', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        calls.length = 0;
        listeners.clear();
        page.visibilityState = 'visible';
    });
    afterEach(() => vi.useRealTimers());

    it('turns server milliseconds into timestamps', async () => {
        const result = fetchOpenPings(HERE);
        last().resolve([{ id: 'a', reportedAt: 1000, expiresAt: 2000 }]);
        const [ping] = await result;
        expect([ping.reportedAt.toMillis(), ping.expiresAt.toMillis()]).toEqual([1000, 2000]);
    });

    it('refuses a response without a ping list', async () => {
        const result = fetchOpenPings(HERE);
        last().resolve(undefined as any);
        await expect(result).rejects.toThrow('Invalid discovery response.');
    });

    it('asks once, then again each poll interval', async () => {
        const { feed, seen } = start();
        feed.setArea(HERE, 'here');
        last().resolve([{ id: 'a' }]);
        await wait(DISCOVERY_POLL_MS - 1);
        expect(calls).toHaveLength(1);
        await wait(1);
        expect(calls).toHaveLength(2);
        last().resolve([]);
        await settle();
        expect(seen).toEqual([[['a'], 'here'], [[], 'here']]);
        feed.dispose();
    });

    it('a small move inside the same cells reuses the answer under the new metadata', async () => {
        const { feed, seen } = start();
        feed.setArea(HERE, 'first');
        last().resolve([{ id: 'a' }]);
        await settle();
        feed.setArea({ ...HERE, lat: HERE.lat + 0.00001 }, 'nudged');
        expect(calls).toHaveLength(1);
        expect(seen[seen.length - 1]).toEqual([['a'], 'nudged']);
        feed.dispose();
    });

    it('a late answer for an earlier area is ignored', async () => {
        const { feed, seen } = start();
        feed.setArea(HERE, 'here');
        feed.setArea(FAR, 'far');
        calls[1].resolve([{ id: 'far' }]);
        await settle();
        calls[0].resolve([{ id: 'here' }]);
        await settle();
        expect(seen).toEqual([[['far'], 'far']]);
        feed.dispose();
    });

    it('backs off after failures, never slower than the poll, and recovers', async () => {
        const { feed, seen, errors } = start();
        feed.setArea(HERE, 'here');
        for (const delay of [5_000, 10_000, 20_000, DISCOVERY_POLL_MS, DISCOVERY_POLL_MS]) {
            const before = calls.length;
            last().reject(new Error('offline'));
            await wait(delay - 1);
            expect(calls).toHaveLength(before);
            await wait(1);
            expect(calls).toHaveLength(before + 1);
        }
        last().resolve([{ id: 'a' }]);
        await settle();
        expect(errors).toHaveLength(5);
        expect(seen).toEqual([[['a'], 'here']]);
        feed.dispose();
    });

    it('does not poll while hidden, and asks at once when shown or back online', async () => {
        const { feed } = start();
        feed.setArea(HERE, 'here');
        last().resolve([]);
        await settle();

        page.visibilityState = 'hidden';
        listeners.get('visibilitychange')!();
        await wait(10 * DISCOVERY_POLL_MS);
        expect(calls).toHaveLength(1);

        page.visibilityState = 'visible';
        listeners.get('visibilitychange')!();
        expect(calls).toHaveLength(2);
        listeners.get('online')!();
        expect(calls).toHaveLength(3);
        feed.dispose();
    });

    it('refresh asks again; dispose stops everything', async () => {
        const { feed, seen } = start();
        feed.setArea(HERE, 'here');
        feed.refresh();
        expect(calls).toHaveLength(2);
        feed.dispose();
        last().resolve([{ id: 'a' }]);
        await wait(10 * DISCOVERY_POLL_MS);
        expect(calls).toHaveLength(2);
        expect(seen).toEqual([]);
        expect(listeners.size).toBe(0);
    });
});
