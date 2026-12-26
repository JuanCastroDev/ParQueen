import { useState, useEffect, useMemo, useRef } from 'react';
import { db } from '../../firebase';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { MapItem } from './types';
import { getDistance, NYC_CENTER } from './utils';
import { createPingDiscoveryFeed, type PingDiscoveryFeed } from '../../utils/pingDiscoveryFeed';
import { filterVisibleSpots } from './filterVisibleSpots';
import { isPingDiscoverable } from '../../utils/pingDiscovery';
import { parsePersistedCount } from '../../utils/persistedCount';

interface UseSpotDataOptions {
    userId: string | undefined;
    blockedUsers?: string[];
    searchCenter: [number, number];
    showFree: boolean;
    showPaid: boolean;
    filterRadiusMiles?: number;
}

interface RegionMetadata {
    center: [number, number];
    filterRadiusMiles: number;
}

function toMapItem(s: any): MapItem {
    return {
        id: s.id,
        lat: s.lat,
        lng: s.lng,
        type: 'free' as const,
        status: s.status || 'available',
        title: s.address || '',
        reportedAt: s.reportedAt,
        expiresAt: s.expiresAt,
        finderId: s.finderId,
        finderName: s.finderName,
        finderVehicleColor: s.finderVehicleColor || null,
        finderVehicleType: s.finderVehicleType || null,
        finderVehicleBrand: s.finderVehicleBrand || null,
        interestedUserId: s.interestedUserId,
        interestedUserName: s.interestedUserName,
        interestedUserVehicleColor: s.interestedUserVehicleColor || null,
        interestedUserVehicleType: s.interestedUserVehicleType || null,
        interestedUserVehicleBrand: s.interestedUserVehicleBrand || null,
        interestedUserTitle: s.interestedUserTitle || null,
        etaMinutes: s.etaMinutes,
        interestExpiresAt: s.interestExpiresAt,
        address: s.address || '',
        geohash: s.geohash || '',
        originSpotId: s.originSpotId || null,
        pingMode: s.pingMode || null,
        claimState: s.claimState || null,
        arrivedAt: s.arrivedAt ?? null,
        claimStartedAt: s.claimStartedAt ?? null,
        claimGenerationId: s.claimGenerationId ?? null,
        ownerLeavingNow: s.ownerLeavingNow || null,
        ownerLeavingNowAt: s.ownerLeavingNowAt || null,
        claimReminderAt: s.claimReminderAt || null,
        claimReminderSentAt: s.claimReminderSentAt || null,
        claimAutoReleaseAt: s.claimAutoReleaseAt || null,
        claimAutoReleasedAt: s.claimAutoReleasedAt || null,
        rawSpot: s
    };
}

export function useSpotData({ userId, blockedUsers, searchCenter, showFree, showPaid, filterRadiusMiles }: UseSpotDataOptions) {
    const [allFreeSpots, setFreeSpots] = useState<MapItem[]>([]);
    const [paidListings, setPaidListings] = useState<MapItem[]>([]);
    const [allActiveSpots, setActiveSpots] = useState<any[]>([]);
    // False until the first snapshot: "no active spots" must never be shown for a feed that has not answered.
    const [feedAnswered, setFeedAnswered] = useState(false);
    // Other drivers' open Pings (from the server) and the viewer's own or claimed Pings, combined below.
    const [regionSpots, setRegionSpots] = useState<any[]>([]);
    const [participantSpots, setParticipantSpots] = useState<any[]>([]);
    const [pendingUpdatesCount, setPendingUpdatesCount] = useState(() => {
        return parsePersistedCount(localStorage.getItem('pendingUpdatesCount'));
    });
    // The center/radius that freeSpots was actually filtered against — only
    // ever updated atomically with the dataset it describes (see
    // pingDiscoveryFeed.ts's metadata contract), so radiusFilteredItems
    // never filters a stale (still-active) dataset against a not-yet-active
    // desired region during a pending transition.
    const [activeRegion, setActiveRegion] = useState<RegionMetadata>({
        center: searchCenter,
        filterRadiusMiles: filterRadiusMiles ?? 2.0,
    });

    const feedRef = useRef<PingDiscoveryFeed<RegionMetadata> | null>(null);
    // Mirrors the latest userId/blockedUsers so the feed callback (bound
    // once per feed, not recreated per render) always filters against
    // current values.
    const userIdRef = useRef(userId);
    const blockedUsersRef = useRef(blockedUsers);
    userIdRef.current = userId;
    blockedUsersRef.current = blockedUsers;

    // Open Pings around searchCenter/filterRadiusMiles. They come from the
    // discoverPings callable, not from a query, so that a blocked pair never
    // receives each other's Pings (see utils/pingDiscoveryFeed.ts).
    useEffect(() => {
        if (!db || !userId) return;

        const feed = createPingDiscoveryFeed<RegionMetadata>({
            onPings: (rawSpots, metadata) => {
                setActiveRegion(metadata);
                const now = Date.now();
                const spots = filterVisibleSpots(rawSpots as any[], userIdRef.current, undefined, now);
                setRegionSpots(rawSpots);
                setFeedAnswered(true);

                const lastViewedStr = localStorage.getItem('lastViewedNotifications');
                const lastViewedTime = lastViewedStr ? parseInt(lastViewedStr, 10) : 0;

                let newSpotsCount = 0;
                spots.forEach(s => {
                    const reportedTime = s.reportedAt?.toMillis() || 0;
                    if (reportedTime > lastViewedTime
                        && isPingDiscoverable(s, { viewerId: userIdRef.current, blockedUsers: blockedUsersRef.current }, now)) {
                        newSpotsCount++;
                    }
                });

                if (newSpotsCount > 0) {
                    setPendingUpdatesCount(newSpotsCount);
                    localStorage.setItem('pendingUpdatesCount', newSpotsCount.toString());
                } else {
                    const saved = localStorage.getItem('pendingUpdatesCount');
                    if (saved !== null) {
                        setPendingUpdatesCount(parsePersistedCount(saved));
                    }
                }
            },
            onError: (err) => console.warn("Ping discovery error:", (err as { code?: string })?.code ?? err),
        });
        feedRef.current = feed;

        return () => {
            feed.dispose();
            feedRef.current = null;
        };
    }, [userId]);

    // Pings the viewer takes part in, live: the ones they shared and the one they claimed.
    useEffect(() => {
        setParticipantSpots([]);
        if (!db || !userId) return;
        const found: Record<string, any[]> = {};
        const unsubscribes = ([
            ['finderId', where('status', 'in', ['available', 'interested'])],
            ['interestedUserId', where('status', '==', 'interested')],
        ] as const).map(([field, status]) => onSnapshot(
            query(collection(db, 'spots'), where(field, '==', userId), status),
            (snapshot) => {
                const next = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
                const dropped = (found[field] ?? []).filter(old => !next.some(spot => spot.id === old.id));
                found[field] = next;
                setParticipantSpots(Object.values(found).flat());
                if (dropped.length === 0) return;
                // Cancelled, deleted or released: the server's last answer is out of date.
                setRegionSpots(spots => spots.filter(spot => !dropped.some(old => old.id === spot.id)));
                feedRef.current?.refresh();
            },
            (err) => console.warn("Own and claimed spots listener error:", err),
        ));
        return () => unsubscribes.forEach(unsubscribe => unsubscribe());
    }, [userId]);

    useEffect(() => {
        const byId = new Map<string, any>([...regionSpots, ...participantSpots].map(spot => [spot.id, spot]));
        const spots = filterVisibleSpots(Array.from(byId.values()), userId, undefined, Date.now());
        setActiveSpots(spots);
        setFreeSpots(spots.map(toMapItem));
    }, [regionSpots, participantSpots, userId]);

    // Moves the feed when the already-debounced searchCenter/filterRadiusMiles
    // change (StreetParkingView debounces map moveend by 400ms before updating
    // either — no per-frame requests here). The feed only asks the server again
    // when the area covers different geohash cells.
    useEffect(() => {
        feedRef.current?.setArea(
            { lat: searchCenter[1], lng: searchCenter[0], radiusMiles: filterRadiusMiles ?? 2.0 },
            { center: searchCenter, filterRadiusMiles: filterRadiusMiles ?? 2.0 },
        );
    }, [userId, searchCenter, filterRadiusMiles]);

    // Firestore paid listings listener
    useEffect(() => {
        if (!showPaid) return;
        if (!db || !userId) return;
        const q = query(collection(db, "listings"));
        const unsubscribe = onSnapshot(q, (snapshot) => {
            let list = snapshot.docs.map(d => {
                const data = d.data();
                return {
                    id: d.id,
                    lat: data.lat || NYC_CENTER[1],
                    lng: data.lng || NYC_CENTER[0],
                    type: 'paid' as const,
                    status: 'available' as const,
                    title: data.title || 'Private Spot',
                    pricePerHour: data.pricePerHour || 1.50,
                    description: data.description || 'Secure parking space',
                    rawSpot: { id: d.id, ...data }
                };
            });
            setPaidListings(list);
        }, (err) => {
            console.warn("Listings snapshot listener error:", err);
        });
        return () => unsubscribe();
    }, [db, userId, showPaid]);

    // Filtered on read, not on snapshot, so a block or unblock applies without
    // waiting for the feed to change.
    const freeSpots = useMemo(() => {
        if (!blockedUsers?.length) return allFreeSpots;
        return allFreeSpots.filter(item => !item.finderId || !blockedUsers.includes(item.finderId) || (item as any).interestedUserId === userId);
    }, [allFreeSpots, blockedUsers, userId]);
    const activeSpots = useMemo(() => {
        if (!blockedUsers?.length) return allActiveSpots;
        return allActiveSpots.filter(spot => !spot.finderId || !blockedUsers.includes(spot.finderId) || (spot as any).interestedUserId === userId);
    }, [allActiveSpots, blockedUsers, userId]);

    const radiusFilteredItems = useMemo(() => {
        const withinRadius = (items: MapItem[], centerLat: number, centerLng: number, radiusMiles: number) =>
            items.filter(item => {
                const distanceVal = getDistance(centerLat, centerLng, item.lat, item.lng);
                const distanceInMiles = distanceVal * 0.621371;
                return distanceInMiles <= radiusMiles;
            });

        const visibleItems: MapItem[] = [];
        // freeSpots is bounded to the area the server answered for — it
        // must be filtered against activeRegion (the center/radius the data
        // was actually queried for), not the raw, possibly-ahead-of-the-data
        // searchCenter/filterRadiusMiles props, or a pending region change
        // would filter the still-active OLD dataset against the NEW desired
        // center and briefly empty the map (see geoRegionSubscription.ts).
        if (showFree) {
            visibleItems.push(...withinRadius(freeSpots, activeRegion.center[1], activeRegion.center[0], activeRegion.filterRadiusMiles));
        }
        // paidListings has no such transition — it's a single unbounded
        // listener that's always current, so it filters against the live
        // (debounced) props directly.
        if (showPaid) {
            visibleItems.push(...withinRadius(paidListings, searchCenter[1], searchCenter[0], filterRadiusMiles ?? 2.0));
        }

        return visibleItems;
    }, [showFree, showPaid, freeSpots, paidListings, activeRegion, searchCenter, filterRadiusMiles]);

    return {
        freeSpots,
        paidListings,
        activeSpots,
        feedAnswered,
        radiusFilteredItems,
        pendingUpdatesCount,
        setPendingUpdatesCount,
    };
}
