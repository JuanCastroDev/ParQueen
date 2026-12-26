/**
 * Open Pings around a point, as the server is willing to show them to this driver (PQ447-02).
 *
 * The discoverPings callable leaves out blocked pairs, which a Firestore query cannot do. A callable
 * does not push, so the feed polls while the app is in front, asks again when it comes back or
 * reconnects, and keeps the last answer on screen while the connection is down. The viewer's own and
 * claimed Pings are not part of this feed; they have their own live listeners.
 */
import { getApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { Timestamp } from 'firebase/firestore';
import { buildGeoQueryRanges } from '../views/street-parking/geoQuery';
import { normalizeRangeKeys } from '../views/street-parking/geoRegionSubscription';

/** How often an open map asks again. Cost per driver grows as this shrinks. */
export const DISCOVERY_POLL_MS = 30_000;
const FIRST_RETRY_MS = 5_000;

export interface DiscoveryArea {
    lat: number;
    lng: number;
    radiusMiles: number;
}

export type DiscoveredPing = Record<string, any> & { id: string };

const toTimestamp = (value: unknown) => (typeof value === 'number' ? Timestamp.fromMillis(value) : value);

export async function fetchOpenPings({ lat, lng, radiusMiles }: DiscoveryArea): Promise<DiscoveredPing[]> {
    const callable = httpsCallable<DiscoveryArea, { pings?: DiscoveredPing[] }>(
        getFunctions(getApp(), 'us-central1'), 'discoverPings',
    );
    const { data } = await callable({ lat, lng, radiusMiles });
    if (!Array.isArray(data?.pings)) throw new Error('Invalid discovery response.');
    return data.pings.map(ping => ({
        ...ping,
        reportedAt: toTimestamp(ping.reportedAt),
        expiresAt: toTimestamp(ping.expiresAt),
    }));
}

export interface PingDiscoveryFeed<M> {
    /** `metadata` comes back with the answer for this area, never with an older one. */
    setArea(area: DiscoveryArea, metadata: M): void;
    /** Ask again now, for example after a claim ends. */
    refresh(): void;
    dispose(): void;
}

export function createPingDiscoveryFeed<M>(options: {
    onPings: (pings: DiscoveredPing[], metadata: M) => void;
    onError: (error: unknown) => void;
}): PingDiscoveryFeed<M> {
    let area: DiscoveryArea | null = null;
    let metadata!: M;
    // The server answers per geohash cell, so an area with the same cells needs no new request.
    let wantedCells = '';
    let answer: { cells: string; pings: DiscoveredPing[] } | null = null;
    let latestRequest = 0;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const stopTimer = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    };
    const schedule = (delayMs: number) => {
        stopTimer();
        if (!hidden()) timer = setTimeout(load, delayMs);
    };

    function load() {
        if (disposed || !area) return;
        stopTimer();
        const request = ++latestRequest;
        const cells = wantedCells;
        fetchOpenPings(area).then(
            pings => {
                if (disposed || request !== latestRequest) return;
                failures = 0;
                answer = { cells, pings };
                schedule(DISCOVERY_POLL_MS);
                options.onPings(pings, metadata);
            },
            error => {
                if (disposed || request !== latestRequest) return;
                failures += 1;
                schedule(Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), DISCOVERY_POLL_MS));
                options.onError(error);
            },
        );
    }

    const onVisibility = () => {
        if (hidden()) stopTimer();
        else load();
    };
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') window.addEventListener?.('online', load);

    return {
        setArea(nextArea, nextMetadata) {
            if (disposed) return;
            const cells = normalizeRangeKeys(buildGeoQueryRanges(nextArea.lat, nextArea.lng, nextArea.radiusMiles)).join();
            area = nextArea;
            metadata = nextMetadata;
            if (cells !== wantedCells) {
                wantedCells = cells;
                load();
            } else if (answer?.cells === cells) {
                options.onPings(answer.pings, metadata);
            }
        },
        refresh: load,
        dispose() {
            disposed = true;
            stopTimer();
            if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility);
            if (typeof window !== 'undefined') window.removeEventListener?.('online', load);
        },
    };
}
