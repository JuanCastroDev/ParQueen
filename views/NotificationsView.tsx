import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useFocusOnMount } from '../hooks/useFocusOnMount';
import { t, useLang } from '../i18n';
import { useModalAccessibility } from '../hooks/useModalAccessibility';
import { MapPin, Bell, BellOff, LocateFixed, WifiOff, ChevronRight } from 'lucide-react';
import { db } from '../firebase';
import { collection, query, where, onSnapshot, orderBy, Timestamp } from 'firebase/firestore';
import { deriveNearbyState, resolveBlockedCTA, type LocationPermissionState, type LocationCallbacks } from '../utils/nearbyActivity';
import { usePingPhaseClock } from './street-parking/usePingPhaseClock';
import { isPingDiscoverable } from '../utils/pingDiscovery';
import { combineHiddenUserIds } from '../utils/hiddenUsers';
import { buildGeoQueryRanges } from './street-parking/geoQuery';
import { GeoRegionSubscription } from './street-parking/geoRegionSubscription';
import { NotificationEnableCard } from '../components/NotificationEnableCard';
import { SectionLoader } from '../components/LoadingScreen';
import type { NotificationRuntimeState } from '../utils/notificationRegistration';
import { AppView } from '../types';
import { NavigationBar } from './street-parking/NavigationBar';
import { doc, updateDoc } from 'firebase/firestore';
import { RADIUS_OPTIONS, normalizeRadius, formatRadius } from '../utils/notificationRadius';
import {
    distanceKm, kmToMiles, summarizeFeed, MAX_VISIBLE_PINGS,
} from '../utils/nearbyFeed';
import { Btn } from './street-parking/finder/parts';
import { ft } from './street-parking/finder/format';
import { SpotSections } from './street-parking/finder/SpotList';
import { deriveNotificationPresentation } from '../utils/notificationPresentation';
import { getCurrentPosition, isGeolocationAvailable } from '../utils/geolocation';

interface NotificationsViewProps {
    user: any;
    onBack: () => void;
    onSelectSpot?: (spotId: string) => void;
    permissionState: LocationPermissionState;
    callbacks: LocationCallbacks;
    notificationRuntime?: NotificationRuntimeState | null;
    notificationBusy?: boolean;
    onEnableNotifications?: () => void;
    onRecheckNotifications?: () => void;
    setView?: (view: AppView) => void;
    unreadMessagesCount?: number;
    pendingUpdatesCount?: number;
}


const LOCATION_NEEDED: LocationPermissionState[] = [
    'not_determined', 'denied_requestable', 'permanently_blocked', 'services_disabled',
];

export const NotificationsView: React.FC<NotificationsViewProps> = ({
    user, onBack, onSelectSpot, permissionState, callbacks,
    notificationRuntime, notificationBusy = false,
    onEnableNotifications, onRecheckNotifications, setView,
    unreadMessagesCount = 0, pendingUpdatesCount = 0,
}) => {
    const [spots, setSpots] = useState<any[]>([]);
    const [spotsLoading, setSpotsLoading] = useState(true);
    const [spotsError, setSpotsError] = useState(false);
    const [userLocation, setUserLocation] = useState<[number, number] | null>(null);
    const [locating, setLocating] = useState(false);
    const [locationError, setLocationError] = useState(false);
    const [requesting, setRequesting] = useState(false);
    const headingRef = useRef<HTMLHeadingElement>(null);
    useFocusOnMount(headingRef);
    useLang();

    // Fetch coordinates only when granted
    const fetchLocation = useCallback(() => {
        if (!isGeolocationAvailable()) { setLocationError(true); return; }
        setLocating(true);
        setLocationError(false);
        const timer = setTimeout(() => { setLocating(false); setLocationError(true); }, 10000);
        void getCurrentPosition({ enableHighAccuracy: true, timeout: 10000 })
            .then(pos => {
                clearTimeout(timer);
                setUserLocation([pos.coords.latitude, pos.coords.longitude]);
                setLocating(false);
            })
            .catch(() => { clearTimeout(timer); setLocating(false); setLocationError(true); });
    }, []);

    useEffect(() => {
        if (permissionState === 'granted' && !userLocation) fetchLocation();
        setRequesting(false);
    }, [permissionState]); // eslint-disable-line react-hooks/exhaustive-deps

    // One source of truth: the same notificationRadius preference that controls
    // push alerts also bounds this feed. It streams in live from the private
    // preferences snapshot in App.tsx, so changing it anywhere re-runs the
    // subscription effect below and the feed follows immediately.
    const radiusMiles = normalizeRadius(user?.notificationRadius);
    const [radiusSheetOpen, setRadiusSheetOpen] = useState(false);
    const radiusDialogRef = useRef<HTMLDivElement>(null);
    useModalAccessibility({ isOpen: radiusSheetOpen, dialogRef: radiusDialogRef, onEscape: () => setRadiusSheetOpen(false) });
    const [radiusSaving, setRadiusSaving] = useState(false);
    const [radiusSaveError, setRadiusSaveError] = useState(false);

    const setRadius = useCallback(async (miles: number) => {
        setRadiusSheetOpen(false);
        if (!user?.id || miles === radiusMiles) return;
        setRadiusSaving(true);
        setRadiusSaveError(false);
        try {
            // The existing preference write path — the same document
            // NotificationsSettingsView writes, so alerts and feed cannot drift.
            await updateDoc(doc(db, 'users', user.id, 'private', 'preferences'), {
                notificationRadius: miles,
            });
        } catch {
            setRadiusSaveError(true);
        } finally {
            setRadiusSaving(false);
        }
    }, [user?.id, radiusMiles]);

    // One navigation per tap. A fast double-tap on a card would otherwise fire
    // onSelectSpot/onBack twice and push two view transitions.
    const navigatingRef = useRef(false);
    const selectSpot = useCallback((spotId: string) => {
        if (navigatingRef.current) return;
        navigatingRef.current = true;
        onSelectSpot?.(spotId);
        onBack();
    }, [onSelectSpot, onBack]);

    const subscriptionRef = useRef<GeoRegionSubscription<any, undefined> | null>(null);
    const hasUsableLocation = permissionState === 'granted' && !!userLocation && !locationError;

    // Geo-bound spots listener: one Firestore range subscription per geohash
    // range covering the user's chosen alert radius around the resolved location,
    // reusing the same GeoRegionSubscription/buildGeoQueryRanges
    // infrastructure the map already relies on (see street-parking/useSpotData.ts).
    // Without a usable location there is no bare/citywide fallback — the
    // subscription is disposed (zero listeners, zero reads) instead.
    useEffect(() => {
        if (!db) return;

        if (!hasUsableLocation) {
            if (subscriptionRef.current) {
                subscriptionRef.current.dispose();
                subscriptionRef.current = null;
            }
            setSpots([]);
            return;
        }

        const [lat, lng] = userLocation!;
        // Fixed once per subscription generation — every range in this
        // generation shares this exact Timestamp rather than each computing
        // its own `Timestamp.now()`, matching the PR #75 expiration contract.
        const subscriptionTimestamp = Timestamp.now();
        const ranges = buildGeoQueryRanges(lat, lng, radiusMiles);

        const subscription = new GeoRegionSubscription<any, undefined>({
            subscribeRange: (range, onSnapshotCb, onErrorCb) => {
                const q = query(
                    collection(db, 'spots'),
                    where('status', '==', 'available'),
                    where('expiresAt', '>', subscriptionTimestamp),
                    where('geohash', '>=', range.start),
                    where('geohash', '<=', range.end),
                    orderBy('geohash'),
                );
                return onSnapshot(
                    q,
                    snap => onSnapshotCb(snap.docs.map(d => ({ id: d.id, data: { id: d.id, ...d.data() } as any }))),
                    err => onErrorCb(err),
                );
            },
            onData: merged => {
                const all = Array.from(merged.values())
                    .filter((s: any) => isPingDiscoverable(s, { viewerId: user?.id }, Date.now()));
                all.sort((a: any, b: any) => (b.reportedAt?.toMillis() || 0) - (a.reportedAt?.toMillis() || 0));
                setSpots(all);
                setSpotsLoading(false);
            },
            onActiveListenerError: () => { setSpotsLoading(false); setSpotsError(true); },
            onPendingListenerError: () => { setSpotsLoading(false); setSpotsError(true); },
        });

        subscriptionRef.current = subscription;
        subscription.setRegion(ranges);

        return () => {
            subscription.dispose();
            if (subscriptionRef.current === subscription) subscriptionRef.current = null;
        };
    }, [user?.id, hasUsableLocation, userLocation, radiusMiles]);

    // Reuses the same self-rescheduling clock the map already uses
    // (usePingPhaseClock/pingDiscovery) so a spot disappears at its
    // real expiresAt boundary even with zero further Firestore activity —
    // the query's `expiresAt > Timestamp.now()` bound is only evaluated once,
    // at subscription-creation time, and Firestore listeners don't re-fire
    // on wall-clock advancement alone.
    const nowMs = usePingPhaseClock(spots);
    const unexpiredSpots = spots.filter(s => isPingDiscoverable(s, { viewerId: user?.id, blockedUsers: combineHiddenUserIds(user?.blockedUsers, user?.hiddenUserIds) }, nowMs));

    const filteredSpots = userLocation
        ? unexpiredSpots.filter(s =>
            kmToMiles(distanceKm(userLocation[0], userLocation[1], s.lat, s.lng)) <= radiusMiles)
        : unexpiredSpots;
    // The displayed count and the queried radius come from the same numbers,
    // so the summary line can never claim a different radius than it filtered on.
    const feedCounts = summarizeFeed(filteredSpots.length);
    const nearbySpots = filteredSpots.slice(0, MAX_VISIBLE_PINGS);
    const widerRadius = RADIUS_OPTIONS.find(r => r > radiusMiles);
    const hasMore = feedCounts.hiddenByCap > 0;
    const showNoLocationBanner = !userLocation && spots.length > 0 && permissionState === 'granted';

    const renderState = deriveNearbyState({
        permissionState,
        locating,
        locationError,
        userLocation,
        spotsLoading,
        spotsError,
        nearbyCount: nearbySpots.length,
    });

    const isLocationNeeded = (LOCATION_NEEDED as string[]).includes(renderState);

    // Runtime capability stays authoritative — a compact "Alerts on" chip is
    // only shown for a genuinely registered runtime, never for the product
    // preference alone. Anything needing action keeps the full card.
    const notifPresentation = deriveNotificationPresentation(
        user?.notificationsEnabled !== false,
        notificationRuntime ?? null,
    );
    const notifNeedsAction = notifPresentation.action !== 'none'
        || notifPresentation.kind === 'ios_install_required'
        || notifPresentation.kind === 'ios_native_unavailable'
        || notifPresentation.kind === 'unsupported';
    const notifCompact = !notifNeedsAction && notifPresentation.kind !== 'checking';

    // CTA for each location-needed sub-state — label and action are capability-derived
    // so a web button never says "Open Settings" when it can't open settings.
    const blockedAction = resolveBlockedCTA(renderState, callbacks);
    const locationCTA = blockedAction === 'openSettings'
        ? { label: t('nearby_activity.open_settings'), action: callbacks.openAppSettings }
        : blockedAction === 'openLocationServices'
        ? { label: t('nearby_activity.turn_on_services'), action: callbacks.openLocationServicesSettings }
        : blockedAction === 'recheck'
        ? { label: t('nearby_activity.check_again'), action: callbacks.recheckPermission }
        : {
            label: requesting ? t('nearby_activity.enable_requesting') : t('nearby_activity.enable_cta'),
            action: () => { setRequesting(true); callbacks.requestLocationPermission(); },
        };

    return (
        <div className="mobile-primary-screen h-full bg-[var(--color-bg)] flex flex-col">
            {/* Header — no Back control. This is a primary bottom-nav
                destination (Map | Nearby | Ping | Messages | Profile), and a
                back arrow made it read as a pushed secondary screen. `onBack`
                is still used to return to the map when a Ping is selected. */}
            <div
                className="pqf pqf-nearby shrink-0"
                style={{ paddingTop: 'calc(env(safe-area-inset-top) + 18px)', paddingBottom: 0 }}
            >
                <div className="pqf-head">
                    <h1 ref={headingRef} tabIndex={-1} className="focus:outline-none">{ft('nearby')}</h1>
                    <button
                        type="button"
                        onClick={() => setRadiusSheetOpen(true)}
                        disabled={radiusSaving || !user?.id}
                        aria-haspopup="dialog"
                        aria-expanded={radiusSheetOpen}
                        aria-label={t('nearby_activity.radius_aria', { radius: formatRadius(radiusMiles) })}
                        className="pqf-radius"
                    >
                        {formatRadius(radiusMiles)}
                        <ChevronRight size={15} aria-hidden="true" className="rotate-90" />
                    </button>
                </div>

                {/* Alerts are promised only for a registered runtime with the
                    preference on. Anything needing action gets the card below. */}
                {notifCompact && (
                    <p className="pqf-alerts">
                        {notifPresentation.kind === 'enabled'
                            ? <Bell size={16} className="is-on" aria-hidden="true" />
                            : <BellOff size={16} aria-hidden="true" />}
                        {notifPresentation.kind === 'enabled'
                            ? ft('alerts_on', { radius: formatRadius(radiusMiles) })
                            : ft('alerts_off')}
                    </p>
                )}
                {radiusSaveError && (
                    <p role="alert" className="mt-2 text-[12px] font-medium text-[var(--color-danger)]">
                        {t('nearby_activity.radius_save_error')}
                    </p>
                )}
            </div>

            {/* Body */}
            {/* Column flex so the empty state can take the leftover height and
                sit centred between the header and the nav. */}
            <div className="flex-1 overflow-y-auto no-scrollbar flex flex-col">
                {onEnableNotifications && onRecheckNotifications && notifNeedsAction && (
                    <div className="px-4 pt-4 w-full max-w-md mx-auto">
                        <NotificationEnableCard
                            runtime={notificationRuntime ?? null}
                            productPreferenceEnabled={user?.notificationsEnabled !== false}
                            busy={notificationBusy}
                            onEnable={onEnableNotifications}
                            onRecheck={onRecheckNotifications}
                        />
                    </div>
                )}

                {/* ── Unified location-needed state ───────────────────────── */}
                {isLocationNeeded && (
                    <div className="flex-1 flex flex-col items-center justify-center px-6 pt-4 pb-14 text-center gap-4">
                        {/* Illustration */}
                        <div className="relative mb-2">
                            <div className="w-24 h-24 rounded-full bg-[#1e75ff]/10 border border-[#1e75ff]/20 flex items-center justify-center">
                                <div className="w-16 h-16 rounded-full bg-[#1e75ff]/15 border border-[#1e75ff]/30 flex items-center justify-center">
                                    <MapPin size={28} className="text-[var(--color-info)]" />
                                </div>
                            </div>
                            <div
                                className="absolute inset-0 rounded-full border border-[#1e75ff]/20 animate-ping"
                                style={{ animationDuration: '2s' }}
                            />
                        </div>

                        <p
                            className="text-[20px] font-bold text-[var(--color-text)] leading-tight"
                            style={{ textWrap: 'balance' } as React.CSSProperties}
                        >
                            {t('nearby_activity.enable_headline')}
                        </p>
                        <p className="text-[14px] text-[var(--color-text-secondary)] leading-relaxed max-w-[260px]">
                            {t('nearby_activity.enable_body')}
                        </p>

                        <button
                            type="button"
                            onClick={locationCTA.action}
                            disabled={requesting && renderState !== 'permanently_blocked' && renderState !== 'services_disabled'}
                            className="w-full max-w-[280px] h-[54px] rounded-full font-semibold text-[16px] text-white active:scale-[0.985] transition-transform disabled:opacity-70 mt-2"
                            style={{ background: 'linear-gradient(90deg, var(--color-brand), var(--color-brand-2))' }}
                        >
                            {locationCTA.label}
                        </button>

                        <p className="pq-helper-text text-[12px] leading-snug max-w-[240px]">
                            {t('nearby_activity.enable_reassurance')}
                        </p>

                        {/* Concise browser guidance for permanently_blocked on web */}
                        {blockedAction === 'recheck' && renderState === 'permanently_blocked' && (
                            <p className="pq-helper-text text-[11px] leading-snug max-w-[240px] text-center">
                                {t('nearby_activity.blocked_web_hint')}
                            </p>
                        )}
                    </div>
                )}

                {/* ── locating ────────────────────────────────────────────── */}
                {renderState === 'locating' && (
                    <SectionLoader size={48} className="gap-4 h-48">
                        <p className="text-[14px] font-semibold text-[var(--color-text)]">
                            {t('nearby_activity.locating_headline')}
                        </p>
                        <p className="text-[13px] text-[var(--color-text-secondary)]">
                            {t('nearby_activity.locating_body')}
                        </p>
                    </SectionLoader>
                )}

                {/* ── location_error ──────────────────────────────────────── */}
                {renderState === 'location_error' && (
                    <div className="flex flex-col items-center justify-center px-6 py-12 text-center gap-4">
                        <div className="w-16 h-16 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center mb-1">
                            <LocateFixed size={24} className="text-[var(--color-warning)]" />
                        </div>
                        <p className="text-[17px] font-bold text-[var(--color-text)]">
                            {t('nearby_activity.error_headline')}
                        </p>
                        <p className="text-[13px] text-[var(--color-text-secondary)] leading-relaxed max-w-[240px]">
                            {t('nearby_activity.error_body')}
                        </p>
                        <button
                            type="button"
                            onClick={fetchLocation}
                            className="mt-2 px-8 h-[44px] rounded-full font-semibold text-[14px] text-white border border-[#1e75ff]/40 active:scale-[0.985] transition-transform"
                            style={{ background: '#0d1a2e' }}
                        >
                            {t('nearby_activity.error_retry')}
                        </button>
                    </div>
                )}

                {/* ── pings_loading ───────────────────────────────────────── */}
                {renderState === 'pings_loading' && (
                    <SectionLoader size={48} className="gap-4 h-48">
                        <p className="text-[14px] font-semibold text-[var(--color-text)]">
                            {t('nearby_activity.loading_headline')}
                        </p>
                    </SectionLoader>
                )}

                {/* ── empty ───────────────────────────────────────────────── */}
                {renderState === 'empty' && (
                    // No create CTA here: the nav's central Ping is the one
                    // share action, and this tab is for watching, not creating.
                    <div className="pqf pqf-nearby">
                        <div className="pqf-empty">
                            <span className="pqf-empty-art" aria-hidden="true">
                                <span /><span />
                                <img src="/Parqueen_Logo.png" alt="" />
                            </span>
                            <h2>{ft('empty_title')}</h2>
                            <p>
                                {ft(notifPresentation.kind === 'enabled' ? 'empty_alerts' : 'empty_plain',
                                    { radius: formatRadius(radiusMiles) })}
                            </p>
                            {widerRadius !== undefined && !!user?.id && (
                                <div className="pqf-actions">
                                    <Btn kind="secondary" disabled={radiusSaving} onClick={() => void setRadius(widerRadius)}>
                                        {ft('empty_widen', { radius: formatRadius(widerRadius) })}
                                    </Btn>
                                </div>
                            )}
                            <p className="pqf-fine">{ft('empty_tip')}</p>
                        </div>
                    </div>
                )}

                {/* Distinct from a location failure: the subscription itself
                    errored. Kept as its own state with its own retry rather
                    than folded into a generic error. */}
                {renderState === 'query_error' && (
                    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                        <div className="w-16 h-16 rounded-full bg-rose-500/10 border border-rose-500/25 flex items-center justify-center">
                            <WifiOff size={24} className="text-[var(--color-danger)]" aria-hidden="true" />
                        </div>
                        <h2 className="text-[18px] font-extrabold text-[var(--color-text)] mt-5">
                            {t('nearby_activity.query_error_headline')}
                        </h2>
                        <p className="text-[13px] text-[var(--color-text-secondary)] leading-relaxed max-w-[260px] mt-1.5">
                            {t('nearby_activity.query_error_body')}
                        </p>
                        <button
                            type="button"
                            onClick={() => { setSpotsError(false); setSpotsLoading(true); }}
                            className="pq-cta mt-6 px-8 h-[44px] rounded-2xl font-bold text-[14px] text-white focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none"
                        >
                            {t('nearby_activity.query_error_retry')}
                        </button>
                    </div>
                )}

                {renderState === 'results' && (
                    <div className="pqf pqf-nearby">
                        {showNoLocationBanner && (
                            <div className="pqf-error" role="status">
                                <span><b>{t('common.location_off')}</b> {t('common.location_off_body')}</span>
                            </div>
                        )}
                        {/* The count and the radius are the values the filter used,
                            so it cannot overstate. Sections show it visually. */}
                        <p className="sr-only" aria-live="polite" aria-atomic="true">
                            {userLocation
                                ? t(feedCounts.total === 1 ? 'nearby_activity.count_one' : 'nearby_activity.count_many',
                                    { count: String(feedCounts.total), radius: formatRadius(radiusMiles) })
                                : t(feedCounts.total === 1 ? 'nearby_activity.count_one_nolocation' : 'nearby_activity.count_many_nolocation',
                                    { count: String(feedCounts.total) })}
                        </p>
                        <div>
                            <SpotSections
                                spots={filteredSpots}
                                origin={userLocation}
                                nowMs={nowMs}
                                limit={MAX_VISIBLE_PINGS}
                                onOpen={spot => selectSpot(spot.id)}
                            />
                        </div>

                        {hasMore && (
                            <p className="pqf-fine is-center">
                                {userLocation
                                    ? t('nearby_activity.showing_closest', { more: String(feedCounts.hiddenByCap) })
                                    : t('nearby_activity.showing_recent', { more: String(feedCounts.hiddenByCap) })}
                            </p>
                        )}
                        <p className="pqf-fine is-center">{ft('no_guarantee')}</p>
                    </div>
                )}
            </div>
            {radiusSheetOpen && (
                <div
                    data-modal-root=""
                    className="pq-sheet-overlay fixed inset-0 flex items-end justify-center"
                >
                    <button
                        type="button"
                        aria-label={t('common.close')}
                        onClick={() => setRadiusSheetOpen(false)}
                        className="absolute inset-0 bg-black/60"
                    />
                    <div
                        ref={radiusDialogRef}
                        className="pq-sheet relative w-full max-w-md rounded-t-[26px] p-5"
                        role="dialog"
                        aria-modal="true"
                        aria-label={t('nearby_activity.radius_sheet_title')}
                        // Clears the fixed bottom nav; inline so it beats
                        // the Tailwind padding utility emitted after our CSS.
                        style={{ paddingBottom: 'calc(var(--mobile-primary-nav-space, 104px) + 8px)' }}
                    >
                        <h2 className="text-[17px] font-extrabold text-[var(--color-text)]">
                            {t('nearby_activity.radius_sheet_title')}
                        </h2>
                        <p className="text-[12px] text-[var(--color-text-secondary)] mt-1 leading-relaxed">
                            {t('nearby_activity.radius_sheet_body')}
                        </p>
                        <div className="grid grid-cols-4 gap-2 mt-4">
                            {RADIUS_OPTIONS.map(r => (
                                <button
                                    key={r}
                                    type="button"
                                    onClick={() => setRadius(r)}
                                    aria-pressed={r === radiusMiles}
                                    className={r === radiusMiles ? 'pq-radius-opt pq-radius-opt--on' : 'pq-radius-opt'}
                                >
                                    {r} mi
                                </button>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {setView && (
                <NavigationBar
                    currentView={AppView.NOTIFICATIONS}
                    setView={setView}
                    unreadMessagesCount={unreadMessagesCount}
                    pendingUpdatesCount={pendingUpdatesCount}
                />
            )}
        </div>
    );
};
