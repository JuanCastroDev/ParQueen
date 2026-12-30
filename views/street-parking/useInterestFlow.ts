import { useState, useEffect, useRef, useCallback } from 'react';
import { db } from '../../firebase';
import { doc, updateDoc, deleteDoc, Timestamp, collection, query, where, getDocs, getDoc, addDoc, setDoc, onSnapshot, orderBy, limit } from 'firebase/firestore';
import { MapItem } from './types';
import { getDistance, drawRoute, clearRoute, NYC_CENTER } from './utils';
import { getPingExpiresAtMs } from '../../utils/pingLifecycle';
import { storableAddress } from '../../utils/storableAddress';
import { commitPingCreate, PING_SCHEDULE_HORIZON_MS, PingCreateRejected } from './pingCreateBounds';
import { cancelClaimCallable, cancelLegacyClaimCallable } from './cancelClaimCallable';
import {
    claimSpotCallable,
    prepareClaimIntentCallable,
    revokeClaimIntentCallable,
    type ClaimSpotMode,
    type ClaimSpotOutcome,
    type ClaimSpotResult,
    type RevokeOutcome,
} from './claimSpotCallable';
import {
    createClaimAttemptId,
    isClaimGenerationId,
    isGenerationless,
    legacyClaimStartedAt,
    type LegacyClaimStartedAt,
} from './claimIdentity';
import {
    recoverableClaim,
    readRecoverableClaims,
    RECOVERY_CHANGED,
    RECOVERY_CHECK_FAILED,
    RECOVERY_RELEASED,
    type RecoveredClaim,
} from './recoverActiveClaim';
import { ALREADY_CLAIMED_MESSAGE, markClaimArrived } from './activeIncomingClaim';
import { commitClaimToHeading } from './commitToHeading';
import { reservedUntilMs } from './pingMarkerPlan';
import { notifyOwnerLeaving, ownerLeaveNow, type OwnerLeaveNowResult } from './ownerLeaveNow';
import { isRepeatLeavingNotice } from './leavingNotice';
import { ft } from './finder/format';
import type { EndedClaim } from './finder/DriverSheets';
import { reportClaimFailure, reportClaimCancelFailure } from './claimFailureReporting';
import { finderCancelSpot } from './finderCancelSpot';
import { captureClientException, reportCriticalActionFailure } from '../../utils/errorReporting';
import { t } from '../../i18n';
import { completeTerminalHandoff } from './completeTerminalHandoff';
import { attestParticipantSuccess } from './attestParticipantSuccess';
import { completeHandoffSuccessCallable } from './completeHandoffSuccessCallable';
import { isHandoffFailureReason } from '../../utils/spotFeedback';
import {
    claimerArrivedSpotsQuery,
    claimerTerminalFeedbackQuery,
    selectUnfinishedHandoff,
    terminalSpotIdsFromFeedback,
    type ClaimerSpotRecord,
    type UnfinishedHandoff,
} from './unfinishedHandoff';
import { ARRIVAL_DISTANCE_KM } from './arrivalLocation';
import { isConfirmedServerHandoffSuccess, recordParkingAnalyticsEvent } from '../../utils/parkingAnalytics';

interface UseInterestFlowOptions {
    selectedItem: any;
    setSelectedItem: React.Dispatch<React.SetStateAction<any>>;
    user: any;
    freeSpots: MapItem[];
    userLocation: [number, number] | null;
    mapRef: React.RefObject<mapboxgl.Map | null>;
    activeRouteDestinationRef: React.MutableRefObject<[number, number] | null>;
}

/** Maps a departure re-ping denial to copy. Does not decide whether the write is allowed. */
export function departurePingDenialCopy(error: unknown): { title: string; message: string } {
    const title = t('ping_errors.denied_title');
    if (error instanceof PingCreateRejected && error.reason === 'rate') {
        return { title, message: t('ping_errors.rate_limit', { min: error.minutesLeft ?? 1 }) };
    }
    if (error instanceof PingCreateRejected && error.reason === 'origin') {
        return { title, message: t('ping_errors.origin') };
    }
    if (error instanceof PingCreateRejected && error.reason === 'horizon') {
        return { title, message: t('ping_errors.horizon') };
    }
    if (error instanceof PingCreateRejected && error.reason === 'area') {
        return { title, message: t('ping_errors.area') };
    }
    return { title, message: t('ping_errors.save_failed') };
}

const MAX_ETA_MINUTES = 7;
const MAX_CLAIM_MINUTES = 15;
const HANDOFF_CONFIRMATION_TIMEOUT_MS = 15_000;
const ETA_OPTIONS = [2, 5, 8, 10];
const kmToEstMinutes = (km: number) => Math.ceil((km / 25) * 60);

// A lost response: the attempt id is kept, so a retry cannot claim twice.
const NETWORK_CODES = new Set(['functions/unavailable', 'functions/deadline-exceeded', 'unavailable', 'deadline-exceeded']);

type CancelAttempt =
    | { spotId: string; claimGenerationId: string }
    | { spotId: string; legacyClaimStartedAt: LegacyClaimStartedAt };

// S7 T2-G1: a generationless claim held by this user (made by a pre-callable
// client). Only the exact stored claimStartedAt is echoed; the server rereads
// the claim and decides. A stored generation of any value is never legacy.
function legacyClaimFingerprint(data: Record<string, unknown> | undefined, uid: string): LegacyClaimStartedAt | null {
    if (!data || !isGenerationless(data) || data.interestedUserId !== uid) return null;
    return legacyClaimStartedAt(data.claimStartedAt);
}

// S7 T2-G3: the Ping looks available but still stores a leftover generation.
// Only then does claimSpot opt in to recovery; the server proves the orphan.
function showsLeftoverGeneration(spot: Record<string, any> | null | undefined): boolean {
    if (!spot) return false;
    const generation = spot.claimGenerationId ?? spot.rawSpot?.claimGenerationId;
    return spot.status === 'available'
        && spot.interestedUserId == null
        && spot.claimState == null
        && generation !== undefined
        && generation !== null;
}

export function useInterestFlow({
    selectedItem, setSelectedItem, user, freeSpots, userLocation, mapRef, activeRouteDestinationRef
}: UseInterestFlowOptions) {
    const [trackedItemId, setTrackedItemId] = useState<string | null>(null);
    const [interestError, setInterestError] = useState<string | null>(null);
    const [recoveredClaims, setRecoveredClaims] = useState<RecoveredClaim[]>([]);
    const [recoveryError, setRecoveryError] = useState<string | null>(null);
    const [recoveryAck, setRecoveryAck] = useState<string | null>(null);
    const recoveredClaimsRef = useRef<RecoveredClaim[]>([]);
    recoveredClaimsRef.current = recoveredClaims;
    const [cancelingClaim, setCancelingClaim] = useState(false);
    const cancelingClaimRef = useRef(false);
    // In-memory only. A retry of this attempt keeps the spot and generation
    // captured at confirmation. A listener refresh must not replace them.
    // Sheet dismiss and dismissCancelAttempt drop the pair. It is not stored.
    const cancelAttemptRef = useRef<CancelAttempt | null>(null);
    // In-memory only. A lost claimSpot response retries this attempt id.
    // A completed response, a spot change, and sheet dismiss drop it.
    const claimAttemptRef = useRef<{
        spotId: string;
        attemptId: string;
        mode: ClaimSpotMode;
        etaMinutes: number | null;
        sent?: boolean;
    } | null>(null);
    const abandonedAttemptsRef = useRef(new Set<string>());
    const pendingRevokeRef = useRef<{
        spotId: string;
        attemptId: string;
        mode: ClaimSpotMode;
        etaMinutes?: number;
    } | null>(null);
    const selectedSpotIdRef = useRef<string | null>(null);
    selectedSpotIdRef.current = selectedItem?.id ?? null;
    // Session UX guards only. A1 still decides whether a claim or arrival write commits.
    const [claiming, setClaiming] = useState(false);
    const claimingRef = useRef(false);
    const [arriving, setArriving] = useState(false);
    const arrivingRef = useRef(false);
    const lastWrittenEtaRef = useRef<number | null>(null);
    const etaWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const expiryWarnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [handoffStep, setHandoffStep] = useState<'outcome' | 'celebration' | 'failure_reason' | 'waiting' | null>(null);
    const handoffStepRef = useRef(handoffStep);
    handoffStepRef.current = handoffStep;
    const [handoffSubmitError, setHandoffSubmitError] = useState<string | null>(null);
    const [handoffSubmitting, setHandoffSubmitting] = useState(false);
    const handoffSubmitLock = useRef(false);
    const lastTerminalAttempt = useRef<
        | { outcome: 'success' }
        | { outcome: 'failed'; reason: string }
        | null
    >(null);
    const [handoffFinderName, setHandoffFinderName] = useState<string | null>(null);
    const [handoffAddress, setHandoffAddress] = useState<string>('');
    const handoffSpotRef = useRef<{
        id: string; lat: number; lng: number; address?: string;
        finderId: string; finderName: string; geohash?: string;
    } | null>(null);
    const [handoffSpotCoords, setHandoffSpotCoords] = useState<{ lat: number; lng: number; address: string } | null>(null);
    const [unfinishedHandoff, setUnfinishedHandoff] = useState<UnfinishedHandoff | null>(null);
    const arrivedSpotsRef = useRef<ClaimerSpotRecord[]>([]);
    const terminalSpotIdsRef = useRef<Set<string>>(new Set());
    const optimisticTerminalRef = useRef<Set<string>>(new Set());
    const awardUnsubRef = useRef<(() => void) | null>(null);
    const awardTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const awardDeliveredRef = useRef<Set<string>>(new Set());
    const successAnalyticsRecordedRef = useRef<Set<string>>(new Set());
    const resumeReadyRef = useRef({ spots: false, feedback: false });
    const resumeUserIdRef = useRef<string | undefined>(user?.id);
    resumeUserIdRef.current = user?.id;
    const [finderToast, setFinderToast] = useState<string | null>(null);
    const [finderToastTitle, setFinderToastTitle] = useState<string | null>(null);
    const [finderToastVariant, setFinderToastVariant] = useState<'success' | 'info'>('success');
    const [driverNotification, setDriverNotification] = useState<string | null>(null);
    const [driverNotifTitle, setDriverNotifTitle] = useState<string | null>(null);
    const [driverNotifVariant, setDriverNotifVariant] = useState<'success' | 'warning' | 'info'>('info');

    // A claim that ended without the driver doing anything (P8).
    const [claimEnded, setClaimEnded] = useState<EndedClaim | null>(null);
    const heldClaimRef = useRef<{ spotId: string; address: string; name?: string; releaseAtMs?: number; expiresAtMs?: number; claimedAtMs?: number } | null>(null);
    useEffect(() => {
        const held = freeSpots.find((s: any) => s.interestedUserId === user?.id && s.status === 'interested') as any;
        if (!held) {
            // An immediate claim that runs out sends no notification: the spot just comes back as available.
            const previous = heldClaimRef.current;
            if (!previous?.expiresAtMs || Date.now() < previous.expiresAtMs
                || !freeSpots.some((s: any) => s.id === previous.spotId && s.status === 'available')) return;
            heldClaimRef.current = null;
            setClaimEnded({ kind: 'expired', address: previous.address });
            setTrackedItemId(null);
            activeRouteDestinationRef.current = null;
            if (mapRef.current) clearRoute(mapRef.current);
            setSelectedItem(null);
            return;
        }
        setClaimEnded(null);
        heldClaimRef.current = {
            spotId: held.id,
            address: held.address || held.title || '',
            name: held.finderName,
            releaseAtMs: held.claimAutoReleaseAt?.toMillis?.(),
            claimedAtMs: held.claimStartedAt?.toMillis?.(),
            // A reservation that is not started is released by its own notification.
            expiresAtMs: held.claimAutoReleaseAt ? undefined : held.interestExpiresAt?.toMillis?.(),
        };
    }, [freeSpots, user?.id]);
    const dismissClaimEnded = useCallback(() => setClaimEnded(null), []);

    // Listen for notifications targeted at this user (as the interested driver)
    useEffect(() => {
        if (!user?.id) return;
        const q = query(
            collection(db, 'spotNotifications'),
            where('targetUserId', '==', user.id),
            orderBy('createdAt', 'desc'),
            limit(1)
        );
        const unsub = onSnapshot(q, (snap) => {
            snap.docChanges().forEach(change => {
                if (change.type === 'added') {
                    const data = change.doc.data();
                    if (data.type === 'owner_leaving_now' && isRepeatLeavingNotice(`${user.id}:${data.spotId}`,
                        heldClaimRef.current?.spotId === data.spotId ? heldClaimRef.current?.claimedAtMs : undefined)) {
                        deleteDoc(change.doc.ref).catch(() => {});
                        return;
                    }
                    const notifMeta: Record<string, { title: string; variant: 'success' | 'warning' | 'info' }> = {
                        cancelled: { title: t('claim_toast.spot_cancelled'), variant: 'warning' },
                        claimer_cancelled: { title: t('claim_toast.spot_available'), variant: 'success' },
                        owner_leaving_now: { title: t('claim_toast.owner_leaving'), variant: 'info' },
                        scheduled_claim_auto_released: { title: t('claim_toast.claim_released'), variant: 'warning' },
                        handoff_success: { title: t('handoff.youre_parked'), variant: 'success' },
                        delayed: { title: t('claim_toast.small_delay'), variant: 'info' },
                    };
                    const meta = notifMeta[data.type] ?? { title: t('claim_toast.update'), variant: 'info' as const };
                    const bodies: Record<string, string> = {
                        cancelled: t('claim_toast.body_cancelled'),
                        claimer_cancelled: t('claim_toast.body_claimer_cancelled'),
                        owner_leaving_now: t('claim_toast.body_owner_leaving'),
                        scheduled_claim_auto_released: t('claim_toast.body_released'),
                        scheduled_claim_released_owner: t('claim_toast.body_released_owner'),
                        delayed: t('claim_toast.body_delayed'),
                        handoff_success: t('claim_toast.body_handoff_success'),
                        nearby_spot: t('claim_toast.body_nearby'),
                        scheduled_claim_reminder: t('claim_toast.body_reminder'),
                    };
                    const body = bodies[data.type] ?? data.message;
                    setDriverNotification(body);
                    setDriverNotifTitle(meta.title);
                    setDriverNotifVariant(meta.variant);
                    setTimeout(() => { setDriverNotification(null); setDriverNotifTitle(null); }, 5000);
                    const held = heldClaimRef.current;
                    if (held && held.spotId === data.spotId
                        && (data.type === 'cancelled' || data.type === 'scheduled_claim_auto_released')) {
                        setClaimEnded({
                            kind: data.type === 'cancelled' ? 'owner' : 'released',
                            address: held.address,
                            name: held.name,
                            releaseAtMs: held.releaseAtMs,
                        });
                        heldClaimRef.current = null;
                    }
                    if (data.type === 'cancelled') {
                        setTrackedItemId(null);
                        activeRouteDestinationRef.current = null;
                        if (mapRef.current) clearRoute(mapRef.current);
                        setSelectedItem(null);
                    }
                    if (data.type === 'owner_leaving_now') {
                        // UI updates via live snapshot; toast is the only action here
                    }
                    if (data.type === 'scheduled_claim_auto_released') {
                        setTrackedItemId(null);
                        setSelectedItem(null);
                    }
                    if (data.type === 'handoff_success') {
                        setFinderToast(body);
                        setFinderToastTitle(t('claim_toast.confirmed'));
                        setFinderToastVariant('success');
                        setTimeout(() => setFinderToast(null), 6000);
                    }
                    deleteDoc(change.doc.ref).catch(() => {});
                }
            });
        });
        return () => unsub();
    }, [user?.id]);

    // Claimer-scoped resume. Occupied arrived Pings are not on the public map
    // feed. Dismissing the sheet does not write; only terminal feedback clears this.
    useEffect(() => {
        if (!user?.id || !db) {
            arrivedSpotsRef.current = [];
            terminalSpotIdsRef.current = new Set();
            optimisticTerminalRef.current = new Set();
            awardDeliveredRef.current = new Set();
            successAnalyticsRecordedRef.current = new Set();
            awardUnsubRef.current?.();
            awardUnsubRef.current = null;
            if (awardTimeoutRef.current) clearTimeout(awardTimeoutRef.current);
            awardTimeoutRef.current = null;
            resumeReadyRef.current = { spots: false, feedback: false };
            setUnfinishedHandoff(null);
            return;
        }
        const uid = user.id;
        let cancelled = false;
        arrivedSpotsRef.current = [];
        terminalSpotIdsRef.current = new Set();
        optimisticTerminalRef.current = new Set();
        awardDeliveredRef.current = new Set();
        successAnalyticsRecordedRef.current = new Set();
        awardUnsubRef.current?.();
        awardUnsubRef.current = null;
        if (awardTimeoutRef.current) clearTimeout(awardTimeoutRef.current);
        awardTimeoutRef.current = null;
        resumeReadyRef.current = { spots: false, feedback: false };

        const publish = () => {
            if (cancelled || !resumeReadyRef.current.spots || !resumeReadyRef.current.feedback) return;
            setUnfinishedHandoff(selectUnfinishedHandoff(
                arrivedSpotsRef.current,
                terminalSpotIdsRef.current,
                uid,
            ));
        };

        const unsubSpots = onSnapshot(
            claimerArrivedSpotsQuery(db, uid),
            (snap) => {
                arrivedSpotsRef.current = snap.docs.map((spotDoc) => ({ id: spotDoc.id, data: spotDoc.data() }));
                resumeReadyRef.current.spots = true;
                publish();
            },
            () => {
                arrivedSpotsRef.current = [];
                resumeReadyRef.current.spots = true;
                publish();
            },
        );
        const unsubFeedback = onSnapshot(
            claimerTerminalFeedbackQuery(db, uid),
            (snap) => {
                const ids = terminalSpotIdsFromFeedback(snap.docs);
                for (const id of optimisticTerminalRef.current) ids.add(id);
                terminalSpotIdsRef.current = ids;
                resumeReadyRef.current.feedback = true;
                publish();
            },
            () => {
                resumeReadyRef.current.feedback = false;
                if (!cancelled) setUnfinishedHandoff(null);
            },
        );
        return () => {
            cancelled = true;
            unsubSpots();
            unsubFeedback();
            awardUnsubRef.current?.();
            awardUnsubRef.current = null;
            if (awardTimeoutRef.current) clearTimeout(awardTimeoutRef.current);
            awardTimeoutRef.current = null;
        };
    }, [user?.id]);

    const noteTerminalHandoff = useCallback((spotId: string) => {
        optimisticTerminalRef.current.add(spotId);
        terminalSpotIdsRef.current.add(spotId);
        const uid = resumeUserIdRef.current;
        if (!uid || !resumeReadyRef.current.spots || !resumeReadyRef.current.feedback) {
            setUnfinishedHandoff((current) => (current?.id === spotId ? null : current));
            return;
        }
        setUnfinishedHandoff(selectUnfinishedHandoff(
            arrivedSpotsRef.current,
            terminalSpotIdsRef.current,
            uid,
        ));
    }, []);

    const resumeUnfinishedHandoff = useCallback(() => {
        if (!unfinishedHandoff) return;
        handoffSpotRef.current = {
            id: unfinishedHandoff.id,
            lat: unfinishedHandoff.lat,
            lng: unfinishedHandoff.lng,
            address: unfinishedHandoff.address,
            finderId: unfinishedHandoff.finderId,
            finderName: unfinishedHandoff.finderName,
            geohash: unfinishedHandoff.geohash,
        };
        setHandoffFinderName(unfinishedHandoff.finderName || null);
        setHandoffAddress(unfinishedHandoff.address || '');
        // Kill, refresh, and sheet dismiss all reopen at the outcome step.
        setHandoffStep('outcome');
    }, [unfinishedHandoff]);

    // Dynamic ETA: debounce-write claimer's estimated drive time back to Firestore
    useEffect(() => {
        if (!trackedItemId || !userLocation || !db) return;
        const spot = freeSpots.find(s => s.id === trackedItemId);
        if (!spot) return;
        // Don't write ETA for committed claims — claimer isn't heading there yet
        if (spot.claimState === 'committed') return;

        const km = getDistance(userLocation[1], userLocation[0], spot.lat, spot.lng);
        const estMinutes = Math.max(1, Math.ceil((km / 25) * 60));

        if (lastWrittenEtaRef.current !== null && Math.abs(estMinutes - lastWrittenEtaRef.current) < 1) return;

        if (etaWriteTimerRef.current) clearTimeout(etaWriteTimerRef.current);
        etaWriteTimerRef.current = setTimeout(async () => {
            try {
                await updateDoc(doc(db, 'spots', trackedItemId), { etaMinutes: estMinutes });
                lastWrittenEtaRef.current = estMinutes;
            } catch {}
        }, 30_000);

        return () => { if (etaWriteTimerRef.current) clearTimeout(etaWriteTimerRef.current); };
    }, [trackedItemId, userLocation, freeSpots]);

    // Pre-expiry warning: notify claimer 2 minutes before claim expires
    useEffect(() => {
        if (expiryWarnTimerRef.current) clearTimeout(expiryWarnTimerRef.current);
        if (!trackedItemId) return;
        const spot = freeSpots.find(s => s.id === trackedItemId);
        // A scheduled hold ends at its auto-release, not at the Ping's expiry.
        const expiresMs = spot ? reservedUntilMs(spot, Date.now()) : null;
        if (!expiresMs) return;

        const delay = expiresMs - 2 * 60 * 1000 - Date.now();
        if (delay <= 0) return;

        expiryWarnTimerRef.current = setTimeout(() => {
            setDriverNotification(t('claim_toast.claim_expiring'));
            setDriverNotifTitle(t('claim_toast.heads_up'));
            setDriverNotifVariant('warning');
            setTimeout(() => { setDriverNotification(null); setDriverNotifTitle(null); }, 8000);
        }, delay);

        return () => { if (expiryWarnTimerRef.current) clearTimeout(expiryWarnTimerRef.current); };
    }, [trackedItemId, freeSpots]);

    const getEstDriveMinutes = (spot: MapItem): number | null => {
        if (!userLocation) return null;
        const km = getDistance(userLocation[1], userLocation[0], spot.lat, spot.lng);
        return kmToEstMinutes(km);
    };

    const isWithinArrivalRange = (spot: MapItem): boolean => {
        if (!userLocation) return false;
        return getDistance(userLocation[1], userLocation[0], spot.lat, spot.lng) <= ARRIVAL_DISTANCE_KM;
    };

    const checkAlreadyInterested = async (): Promise<boolean> => {
        if (!user?.id) return false;
        const q = query(collection(db, 'spots'), where('interestedUserId', '==', user.id), where('status', '==', 'interested'));
        const snap = await getDocs(q);
        return !snap.empty;
    };

    // checkAlreadyInterested is a UX hint only. The transaction + Rules are
    // the authority. A rules denial while another interested Ping exists is
    // the multi-claim rejection; other denials keep the generic fallback.
    const claimErrorMessage = async (error: any, fallback: string): Promise<string> => {
        if (error?.message === ALREADY_CLAIMED_MESSAGE) return t('claim_flow.already_claimed');
        if (error?.code === 'permission-denied') {
            try {
                if (await checkAlreadyInterested()) return t('claim_flow.already_claimed');
            } catch {
                // Fall through to the generic message.
            }
        }
        // With no connection the callable SDK reports a bare "internal"; never show that word.
        if (NETWORK_CODES.has(error?.code) || error?.message === 'internal') return ft('err_network');
        // Server and SDK messages are English and written for logs, so the driver gets the app's words.
        return fallback;
    };

    const claimOrArriveInFlight = () =>
        claimingRef.current || arrivingRef.current || cancelingClaimRef.current;

    const beginClaimAttempt = (spotId: string, mode: ClaimSpotMode, etaMinutes: number | null) => {
        const current = claimAttemptRef.current;
        if (
            current
            && current.spotId === spotId
            && current.mode === mode
            && current.etaMinutes === etaMinutes
            && !abandonedAttemptsRef.current.has(current.attemptId)
        ) {
            return current.attemptId;
        }
        const attemptId = createClaimAttemptId();
        claimAttemptRef.current = { spotId, attemptId, mode, etaMinutes };
        return attemptId;
    };

    const responseStillCurrent = (spotId: string, attemptId: string) => (
        claimAttemptRef.current?.attemptId === attemptId && selectedSpotIdRef.current === spotId
    );

    const reconcileClaim = async (spotId: string, result: ClaimSpotResult) => {
        if (result.spotId !== spotId) return false;
        if (result.outcome !== 'claimed' && result.outcome !== 'already_held') return false;
        if (!isClaimGenerationId(result.claimGenerationId)) return false;
        const snap = await getDoc(doc(db, 'spots', spotId));
        if (!snap.exists()) return false;
        const data = snap.data() as Record<string, unknown>;
        if (data.interestedUserId !== user.id) return false;
        if (data.claimGenerationId !== result.claimGenerationId) return false;
        if (data.status !== 'interested') return false;
        const state = data.claimState;
        return state == null || state === 'heading' || state === 'committed';
    };

    const finishReconciledClaim = async (
        spot: { id: string; lat: number; lng: number },
        attemptId: string,
        result: ClaimSpotResult,
        drawNavigation: boolean,
    ) => {
        if (!responseStillCurrent(spot.id, attemptId)) return;
        if (result.outcome === 'already_held') {
            // Observation of a hold this attempt did not create. The returned
            // id is not acquisition, navigation, analytics, or cancel authority.
            claimAttemptRef.current = null;
            return;
        }
        if (result.outcome === 'already_claimed') {
            claimAttemptRef.current = null;
            setInterestError(t('claim_flow.already_claimed'));
            return;
        }
        if (result.outcome === 'unavailable') {
            claimAttemptRef.current = null;
            setInterestError(ft('err_unavailable'));
            return;
        }
        if (
            result.outcome === 'refused_stale_generation'
            || result.outcome === 'expired'
            || result.outcome === 'revoked'
            || result.outcome === 'released'
            || result.outcome === 'stale_precondition'
        ) {
            claimAttemptRef.current = null;
            setInterestError(ft(result.outcome === 'expired'
                ? 'err_attempt_expired'
                : result.outcome === 'revoked' || result.outcome === 'released' ? 'err_released' : 'err_stale'));
            return;
        }
        const active = await reconcileClaim(spot.id, result);
        if (!responseStillCurrent(spot.id, attemptId)) return;
        if (!active || !isClaimGenerationId(result.claimGenerationId)) {
            claimAttemptRef.current = null;
            setInterestError(ft('err_released'));
            return;
        }
        if (result.outcome === 'claimed') recordParkingAnalyticsEvent('parking_claim_started');
        claimAttemptRef.current = null;
        setTrackedItemId(spot.id);
        if (drawNavigation) {
            const dest: [number, number] = [spot.lng, spot.lat];
            activeRouteDestinationRef.current = dest;
            if (mapRef.current) drawRoute(mapRef.current, userLocation || NYC_CENTER, dest);
        }
    };

    const CONFIRMED_REVOKE = new Set<RevokeOutcome>([
        'revoked',
        'released',
        'generation_unchanged',
        'already_resolved',
        'expired',
        'unavailable',
        'already_held',
        'already_claimed',
        'refused_stale_generation',
        'stale_precondition',
        'permission_denied',
    ]);

    const revokePayload = (attempt: { spotId: string; attemptId: string; mode: ClaimSpotMode; etaMinutes: number | null }) => ({
        spotId: attempt.spotId,
        attemptId: attempt.attemptId,
        mode: attempt.mode,
        ...(attempt.etaMinutes == null ? {} : { etaMinutes: attempt.etaMinutes }),
    });

    const retryPendingRevoke = async () => {
        const pending = pendingRevokeRef.current;
        if (!pending) return;
        try {
            const result = await revokeClaimIntentCallable(pending);
            if (CONFIRMED_REVOKE.has(result.outcome)) pendingRevokeRef.current = null;
        } catch {
            // The server has not acknowledged the release. Leave it pending.
        }
    };

    const abandonClaimAttempt = (attempt: NonNullable<typeof claimAttemptRef.current>) => {
        if (!attempt.sent) {
            if (claimAttemptRef.current?.attemptId === attempt.attemptId) claimAttemptRef.current = null;
            return;
        }
        abandonedAttemptsRef.current.add(attempt.attemptId);
        if (claimAttemptRef.current?.attemptId === attempt.attemptId) claimAttemptRef.current = null;
        const payload = revokePayload(attempt);
        void revokeClaimIntentCallable(payload).then((result) => {
            if (!CONFIRMED_REVOKE.has(result.outcome)) {
                pendingRevokeRef.current = payload;
                setInterestError(ft('err_revoke'));
                return;
            }
            if (pendingRevokeRef.current?.attemptId === attempt.attemptId) pendingRevokeRef.current = null;
        }).catch(() => {
            pendingRevokeRef.current = payload;
            setInterestError(ft('err_revoke'));
        });
    };

    const acquirePreparedClaim = async (
        spot: { id: string; lat: number; lng: number; [key: string]: any },
        mode: ClaimSpotMode,
        etaMinutes: number | null,
        drawNavigation: boolean,
    ) => {
        await retryPendingRevoke();
        const attemptId = beginClaimAttempt(spot.id, mode, etaMinutes);
        if (claimAttemptRef.current?.attemptId === attemptId) claimAttemptRef.current.sent = true;
        const prepared = await prepareClaimIntentCallable({
            spotId: spot.id,
            attemptId,
            mode,
            ...(etaMinutes == null ? {} : { etaMinutes }),
        });
        if (abandonedAttemptsRef.current.has(attemptId) || !responseStillCurrent(spot.id, attemptId)) return;
        if (prepared.state !== 'prepared' && prepared.state !== 'claimed') {
            await finishReconciledClaim(spot, attemptId, {
                outcome: prepared.state as ClaimSpotOutcome,
                claimGenerationId: null,
                spotId: spot.id,
                mode,
            }, drawNavigation);
            return;
        }
        const claimResult = await claimSpotCallable({
            spotId: spot.id,
            attemptId,
            mode,
            ...(etaMinutes == null ? {} : { etaMinutes }),
            ...(showsLeftoverGeneration(spot) ? { recoverLeftoverGeneration: true as const } : {}),
        });
        if (abandonedAttemptsRef.current.has(attemptId) || !responseStillCurrent(spot.id, attemptId)) return;
        await finishReconciledClaim(spot, attemptId, claimResult, drawNavigation);
    };

    const handleExpressInterest = async (etaMinutes: number) => {
        const spot = selectedItem;
        if (!spot || !user || !db || claimOrArriveInFlight()) return;
        setInterestError(null);

        const estMinutes = getEstDriveMinutes(spot);
        if (estMinutes !== null && estMinutes > MAX_ETA_MINUTES) {
            setInterestError(t('claim_flow.too_far_drive', { min: Math.round(estMinutes) }));
            return;
        }
        if (!Number.isInteger(etaMinutes) || etaMinutes < 1 || etaMinutes > MAX_ETA_MINUTES) {
            setInterestError(ft('err_claim'));
            return;
        }

        claimingRef.current = true;
        setClaiming(true);
        try {
            try {
                await acquirePreparedClaim(spot, 'immediate', etaMinutes, true);
            } catch (e: any) {
                reportClaimFailure(e, 'immediate');
                setInterestError(await claimErrorMessage(e, ft('err_claim')));
            }
        } finally {
            claimingRef.current = false;
            setClaiming(false);
        }
    };

    const handleCancelByFinder = async (_reason: string) => {
        if (!selectedItem || !user || !db) return;
        const confirmedSpot = {
            finderId: user.id,
            status: selectedItem.status,
            interestedUserId: selectedItem.interestedUserId ?? null,
            claimState: selectedItem.claimState ?? null,
            claimGenerationId: selectedItem.claimGenerationId ?? selectedItem.rawSpot?.claimGenerationId ?? null,
            claimStartedAt: selectedItem.claimStartedAt ?? selectedItem.rawSpot?.claimStartedAt ?? null,
        };
        try {
            const outcome = await finderCancelSpot({
                db,
                spotId: selectedItem.id,
                finderId: user.id,
                confirmedSpot,
            });
            if (outcome === 'deleted' || outcome === 'already_deleted') {
                setSelectedItem(null);
                return;
            }
            try {
                const fresh = await getDoc(doc(db, 'spots', selectedItem.id));
                if (!fresh.exists()) {
                    setSelectedItem(null);
                    return;
                }
                const data = fresh.data() || {};
                setSelectedItem({
                    ...selectedItem,
                    status: data.status || selectedItem.status,
                    interestedUserId: data.interestedUserId ?? null,
                    interestedUserName: data.interestedUserName ?? null,
                    claimState: data.claimState ?? null,
                    claimGenerationId: data.claimGenerationId ?? null,
                    claimStartedAt: data.claimStartedAt ?? null,
                    rawSpot: { id: selectedItem.id, ...data },
                });
            } catch (refreshError) {
                captureClientException(refreshError, { component: 'finderCancelSpot' });
            }
            setInterestError(t(outcome === 'unproven_identity'
                ? 'claim_flow.cancel_unproven'
                : outcome === 'stale'
                    ? 'claim_flow.cancel_stale'
                    : 'claim_flow.cancel_error'));
        } catch (error) {
            captureClientException(error, { component: 'finderCancelSpot' });
            setInterestError(t('claim_flow.cancel_error'));
        }
    };

    const showAwardedCrowns = () => {
        // Claimer copy is +1. Finder reward information arrives through the
        // server-authored notification, never a confirmation task.
        if (handoffStepRef.current === 'waiting') {
            handoffStepRef.current = 'celebration';
            setHandoffStep('celebration');
            return;
        }
        setDriverNotification(t('handoff.crown_earned'));
        setDriverNotifTitle(t('handoff.youre_parked'));
        setDriverNotifVariant('success');
        setTimeout(() => { setDriverNotification(null); setDriverNotifTitle(null); }, 6000);
    };

    const watchForServerAward = (spotId: string) => {
        awardUnsubRef.current?.();
        awardUnsubRef.current = null;
        if (awardTimeoutRef.current) clearTimeout(awardTimeoutRef.current);
        awardTimeoutRef.current = null;
        if (!db) return;
        let unsubscribe = () => {};
        let settled = false;
        const stop = () => {
            if (settled) return;
            settled = true;
            unsubscribe();
            if (awardUnsubRef.current === unsubscribe) awardUnsubRef.current = null;
            if (awardTimeoutRef.current) clearTimeout(awardTimeoutRef.current);
            awardTimeoutRef.current = null;
        };
        const confirm = (snap: any): boolean => {
            const data = typeof snap?.data === 'function' ? snap.data() as Record<string, any> | undefined : undefined;
            const claimState = data?.claimState;
            if (claimState === 'unconfirmed') {
                stop();
                if (handoffStepRef.current === 'waiting') {
                    handoffStepRef.current = null;
                    setHandoffStep(null);
                }
                return true;
            }
            if (claimState !== 'completed_success') return false;
            const serverConfirmed = isConfirmedServerHandoffSuccess(claimState, snap.metadata);
            // Cached state never unlocks success UI or Crowns. Only a fresh
            // server snapshot proves the authoritative transaction committed.
            if (!serverConfirmed) return false;
            if (!successAnalyticsRecordedRef.current.has(spotId)) {
                successAnalyticsRecordedRef.current.add(spotId);
                recordParkingAnalyticsEvent('handoff_success_recorded');
            }
            if (!awardDeliveredRef.current.has(spotId)) {
                awardDeliveredRef.current.add(spotId);
                showAwardedCrowns();
            }
            lastTerminalAttempt.current = null;
            setHandoffSubmitError(null);
            stop();
            return true;
        };
        const reconcileOrRetry = async () => {
            if (settled) return;
            try {
                const fresh = await getDoc(doc(db, 'spots', spotId));
                if (confirm(fresh)) return;
            } catch (error) {
                captureClientException(error, { component: 'completeHandoffSuccessReconcile' });
            }
            stop();
            lastTerminalAttempt.current = { outcome: 'success' };
            setHandoffSubmitError(t('handoff.submit_error'));
            handoffStepRef.current = 'outcome';
            setHandoffStep('outcome');
        };
        unsubscribe = onSnapshot(doc(db, 'spots', spotId), (snap) => {
            confirm(snap);
        }, () => { void reconcileOrRetry(); });
        awardUnsubRef.current = unsubscribe;
        awardTimeoutRef.current = setTimeout(() => { void reconcileOrRetry(); }, HANDOFF_CONFIRMATION_TIMEOUT_MS);
    };

    const enterAttestationWaiting = (
        spotId: string,
    ) => {
        setFinderToast(null);
        setFinderToastTitle(null);
        handoffStepRef.current = 'waiting';
        setHandoffStep('waiting');
        watchForServerAward(spotId);
    };

    const selectedSpotId = selectedItem?.id ?? null;
    useEffect(() => {
        const pending = claimAttemptRef.current;
        if (!selectedSpotId) {
            if (pending) abandonClaimAttempt(pending);
            else claimAttemptRef.current = null;
            cancelAttemptRef.current = null;
            setInterestError(null);
            return;
        }
        if (cancelAttemptRef.current && cancelAttemptRef.current.spotId !== selectedSpotId) {
            cancelAttemptRef.current = null;
            setInterestError(null);
        }
        if (pending && pending.spotId !== selectedSpotId) {
            abandonClaimAttempt(pending);
            setInterestError(null);
        }
    }, [selectedSpotId]);

    useEffect(() => {
        let cancelled = false;
        if (!user?.id || !db) {
            setRecoveredClaims([]);
            setRecoveryError(null);
            setRecoveryAck(null);
            return undefined;
        }
        const uid = user.id;
        setRecoveredClaims([]);
        setRecoveryAck(null);
        void (async () => {
            try {
                const claims = await readRecoverableClaims(db, uid);
                if (cancelled) return;
                setRecoveredClaims(claims);
                setRecoveryError(null);
            } catch {
                if (cancelled) return;
                setRecoveryError(RECOVERY_CHECK_FAILED);
            }
        })();
        return () => { cancelled = true; };
    }, [user?.id]);

    const inspectRecoveredClaim = (spotId: string) => {
        const claim = recoveredClaimsRef.current.find((item) => item.spotId === spotId);
        if (!claim || !user?.id) return;
        setSelectedItem({
            id: claim.spotId,
            lat: claim.lat ?? 0,
            lng: claim.lng ?? 0,
            status: 'interested',
            interestedUserId: user.id,
            claimState: claim.claimState,
            claimGenerationId: claim.claimGenerationId,
            address: claim.label,
            title: claim.label,
            type: 'free',
            finderId: claim.finderId,
        });
    };

    const releaseRecoveredClaim = async (spotId: string) => {
        if (!user?.id || !db || cancelingClaimRef.current || claimingRef.current || arrivingRef.current) return;
        const shown = recoveredClaimsRef.current.find((item) => item.spotId === spotId);
        if (!shown) return;

        cancelingClaimRef.current = true;
        setCancelingClaim(true);
        setRecoveryAck(null);
        setRecoveryError(null);
        try {
            const snap = await getDoc(doc(db, 'spots', spotId));
            const live = snap.exists()
                ? recoverableClaim(spotId, snap.data() as Record<string, unknown>, user.id)
                : null;
            if (!live || live.claimGenerationId !== shown.claimGenerationId) {
                setRecoveryError(RECOVERY_CHANGED);
                try {
                    setRecoveredClaims(await readRecoverableClaims(db, user.id));
                } catch {
                    setRecoveryError(RECOVERY_CHECK_FAILED);
                }
                return;
            }
            const claimGenerationId = shown.claimGenerationId;
            cancelAttemptRef.current = { spotId, claimGenerationId };
            const outcome = await cancelClaimCallable({
                spotId,
                claimGenerationId,
                reason: 'changed_mind',
            });
            if (outcome !== 'cancelled' && outcome !== 'already_resolved' && outcome !== 'stale_claim') {
                throw new Error('Invalid cancellation response.');
            }
            if (outcome === 'stale_claim') {
                setRecoveryError(t('claim_flow.cancel_error'));
                return;
            }
            cancelAttemptRef.current = null;
            setRecoveryAck(RECOVERY_RELEASED);
            setRecoveredClaims((current) => current.filter((item) => item.spotId !== spotId));
            if (selectedSpotIdRef.current === spotId) {
                setTrackedItemId(null);
                activeRouteDestinationRef.current = null;
                if (mapRef.current) clearRoute(mapRef.current);
                setSelectedItem(null);
            }
        } catch (error) {
            reportClaimCancelFailure(error);
            setRecoveryError(t('claim_flow.cancel_error'));
        } finally {
            cancelingClaimRef.current = false;
            setCancelingClaim(false);
        }
    };

    const dismissRecoveryAck = useCallback(() => {
        setRecoveryAck(null);
    }, []);

    const dismissCancelAttempt = useCallback(() => {
        cancelAttemptRef.current = null;
    }, []);

    const handleCancelByClaimer = async (reason: string) => {
        // Cancelling is the driver's own action, so no "your claim ended" notice follows it.
        heldClaimRef.current = null;
        if (!user || !db || cancelingClaimRef.current || claimingRef.current || arrivingRef.current) return;
        const openAttempt = cancelAttemptRef.current;
        if (!openAttempt && !selectedItem?.id) return;

        cancelingClaimRef.current = true;
        setCancelingClaim(true);
        setInterestError(null);

        try {
            let attempt: CancelAttempt;
            if (openAttempt) {
                attempt = openAttempt;
            } else {
                const currentId = selectedItem?.id;
                if (!currentId) return;
                const snap = await getDoc(doc(db, 'spots', currentId));
                const data = snap.exists() ? (snap.data() as Record<string, unknown>) : undefined;
                const stored = data?.claimGenerationId;
                if (isClaimGenerationId(stored)) {
                    attempt = { spotId: currentId, claimGenerationId: stored };
                } else {
                    const legacy = legacyClaimFingerprint(data, user.id);
                    if (!legacy) {
                        setInterestError(t('claim_flow.cancel_error'));
                        return;
                    }
                    attempt = { spotId: currentId, legacyClaimStartedAt: legacy };
                }
                cancelAttemptRef.current = attempt;
            }
            const spotId = attempt.spotId;

            const outcome = 'claimGenerationId' in attempt
                ? await cancelClaimCallable({
                    spotId,
                    claimGenerationId: attempt.claimGenerationId,
                    reason,
                })
                : await cancelLegacyClaimCallable({
                    spotId,
                    legacyClaimStartedAt: attempt.legacyClaimStartedAt,
                    reason,
                });
            if (outcome !== 'cancelled' && outcome !== 'already_resolved' && outcome !== 'stale_claim') {
                throw new Error('Invalid cancellation response.');
            }

            // A refused generation leaves the live claim in place, so the sheet stays open.
            // A response for a spot the user has left must not close or alter the newer selection.
            if (selectedSpotIdRef.current !== spotId) return;
            if (outcome === 'stale_claim') {
                setInterestError(t('claim_flow.cancel_error'));
                return;
            }

            cancelAttemptRef.current = null;
            setTrackedItemId(null);
            activeRouteDestinationRef.current = null;
            if (mapRef.current) clearRoute(mapRef.current);
            setSelectedItem(null);
        } catch (e) {
            reportClaimCancelFailure(e);
            // Never leak raw SDK error text (e.g. transaction-ordering errors) to the UI.
            setInterestError(t('claim_flow.cancel_error'));
        } finally {
            cancelingClaimRef.current = false;
            setCancelingClaim(false);
        }
    };

    const handleArrival = async () => {
        if (!selectedItem || !user || !db || claimOrArriveInFlight()) return;
        arrivingRef.current = true;
        setArriving(true);
        try {
            handoffSpotRef.current = {
                id: selectedItem.id,
                lat: selectedItem.lat,
                lng: selectedItem.lng,
                address: selectedItem.title || selectedItem.address,
                finderId: selectedItem.finderId,
                finderName: selectedItem.finderName,
                geohash: selectedItem.geohash,
            };
            setHandoffFinderName(selectedItem.finderName || null);
            setHandoffAddress(selectedItem.title || selectedItem.address || '');
            await markClaimArrived(db, selectedItem.id, user.id);
            setTrackedItemId(null);
            activeRouteDestinationRef.current = null;
            if (mapRef.current) clearRoute(mapRef.current);
            setHandoffStep('outcome');
        } finally {
            arrivingRef.current = false;
            setArriving(false);
        }
    };

    const showTerminalSubmitFailure = (error: unknown) => {
        // A rejected terminal write used to be an uncaught promise, so the
        // reason row looked like it had never received the click.
        reportCriticalActionFailure('terminal_handoff', error);
        setHandoffSubmitError(t('handoff.submit_failed'));
    };

    const handleHandoffOutcome = async (outcome: 'success' | 'failed') => {
        // The lock covers every terminal choice, including the local step
        // change for "No luck". An in-flight success retry must not walk
        // the outcome screen onto the failure-reason path.
        if (handoffSubmitLock.current) return;

        const spotSnap = handoffSpotRef.current;
        if (!spotSnap || !user) {
            if (outcome === 'success') showTerminalSubmitFailure(new Error('Handoff participants changed'));
            return;
        }

        if (outcome === 'failed') {
            setHandoffSubmitError(null);
            setHandoffStep('failure_reason');
            return;
        }

        handoffSubmitLock.current = true;
        lastTerminalAttempt.current = { outcome: 'success' };
        setHandoffSubmitting(true);
        setHandoffSubmitError(null);
        try {
            await attestParticipantSuccess(db, {
                spotId: spotSnap.id,
                claimerId: user.id,
                finderId: spotSnap.finderId,
                // Not the Ping's: the other driver's app may have used a lookup whose answer must not be stored.
                address: await storableAddress(spotSnap.lng, spotSnap.lat),
                role: 'claimer',
                actorId: user.id,
            });
            // Always re-enter the idempotent server transaction. Besides
            // reducing trigger latency, this repairs a valid immutable
            // attestation written by a legacy client before this protocol.
            await completeHandoffSuccessCallable({
                spotId: spotSnap.id,
                finderId: spotSnap.finderId,
            });

            // The client never declares success from the callable response.
            // Leave Finish-your-handoff recoverable and wait for the fresh
            // server snapshot before any Crowns copy or success UI.
            setHandoffSpotCoords({ lat: spotSnap.lat, lng: spotSnap.lng, address: spotSnap.address || '' });
            enterAttestationWaiting(spotSnap.id);
        } catch (error) {
            showTerminalSubmitFailure(error);
        } finally {
            handoffSubmitLock.current = false;
            setHandoffSubmitting(false);
        }
    };

    const handleFailureReason = async (reason: string) => {
        const spotSnap = handoffSpotRef.current;
        if (!spotSnap || !user) {
            showTerminalSubmitFailure(new Error('Handoff participants changed'));
            return;
        }
        if (!isHandoffFailureReason(reason)) {
            throw new Error('Invalid handoff failure reason');
        }
        if (handoffSubmitLock.current) return;
        handoffSubmitLock.current = true;
        lastTerminalAttempt.current = { outcome: 'failed', reason };
        setHandoffSubmitting(true);
        setHandoffSubmitError(null);
        try {
            const recorded = await completeTerminalHandoff(db, {
                spotId: spotSnap.id,
                driverId: user.id,
                driverName: user.username || 'Someone',
                finderId: spotSnap.finderId,
                address: await storableAddress(spotSnap.lng, spotSnap.lat), // as in handleHandoffOutcome
                outcome: 'failed',
                failureReason: reason,
            });
            if (recorded === 'created') recordParkingAnalyticsEvent('handoff_failure_recorded');

            noteTerminalHandoff(spotSnap.id);
            setHandoffStep(null);
            setHandoffFinderName(null);
            setHandoffAddress('');
            handoffSpotRef.current = null;
            setSelectedItem(null);
            lastTerminalAttempt.current = null;
            return true;
        } catch (error) {
            showTerminalSubmitFailure(error);
        } finally {
            handoffSubmitLock.current = false;
            setHandoffSubmitting(false);
        }
    };

    const retryTerminalHandoff = () => {
        if (handoffSubmitLock.current) return;
        const attempt = lastTerminalAttempt.current;
        if (!attempt) return;
        if (attempt.outcome === 'success') return handleHandoffOutcome('success');
        return handleFailureReason(attempt.reason);
    };

    const showDeparturePingDenial = (copy: { title: string; message: string }) => {
        setDriverNotification(copy.message);
        setDriverNotifTitle(copy.title);
        setDriverNotifVariant('warning');
        setTimeout(() => { setDriverNotification(null); setDriverNotifTitle(null); }, 6000);
    };

    const handleDeparturePing = async (durationMinutes: number) => {
        const spotSnap = handoffSpotRef.current;
        if (!spotSnap || !user) return;
        // Deny rather than clamp. Preset departure reminders are 30–120 minutes.
        if (durationMinutes * 60_000 > PING_SCHEDULE_HORIZON_MS) return;

        const now = Date.now();
        const reportedAt = Timestamp.fromMillis(now + durationMinutes * 60000);
        const expiresAt = Timestamp.fromMillis(getPingExpiresAtMs(reportedAt));
        recordParkingAnalyticsEvent('ping_creation_started');

        try {
            await commitPingCreate(db, {
                uid: user.id,
                spotRef: doc(collection(db, 'spots')),
                originSpotId: spotSnap.id,
                data: {
                    lat: spotSnap.lat,
                    lng: spotSnap.lng,
                    type: 'free',
                    status: 'available',
                    finderId: user.id,
                    finderName: user.username || user.fullName || 'Anonymous',
                    pingMode: 'later',
                    reportedAt,
                    expiresAt,
                    geohash: spotSnap.geohash || '',
                    // As in handleHandoffOutcome: never the address of the other driver's Ping.
                    address: await storableAddress(spotSnap.lng, spotSnap.lat),
                    originSpotId: spotSnap.id,
                },
            });
            recordParkingAnalyticsEvent('ping_creation_succeeded');
        } catch (error) {
            // Rules stay the authority. Preflight already labels rate vs origin;
            // a generic permission-denied still has to be visible.
            showDeparturePingDenial(departurePingDenialCopy(error));
            return;
        }

        setHandoffStep(null);
        setHandoffFinderName(null);
        setHandoffAddress('');
        handoffSpotRef.current = null;
        setSelectedItem(null);
    };

    const handleScheduledClaim = async () => {
        const spot = selectedItem;
        if (!spot || !user || !db || claimOrArriveInFlight()) return;
        setInterestError(null);

        claimingRef.current = true;
        setClaiming(true);
        try {
            try {
                await acquirePreparedClaim(spot, 'scheduled', null, false);
            } catch (e: any) {
                reportClaimFailure(e, 'scheduled');
                setInterestError(await claimErrorMessage(e, ft('err_claim')));
            }
        } finally {
            claimingRef.current = false;
            setClaiming(false);
        }
    };

    const handleCommitToHeading = async () => {
        const spot = selectedItem;
        if (!spot || !user || !db || claimOrArriveInFlight()) return;

        const etaMinutes = getEstDriveMinutes(spot) ?? 5;
        const claimMinutes = Math.min(etaMinutes + 5, MAX_CLAIM_MINUTES);

        claimingRef.current = true;
        setClaiming(true);
        setInterestError(null);
        try {
            let outcome: 'committed' | 'already_heading' | 'rejected';
            try {
                outcome = await commitClaimToHeading(db, {
                    spotId: spot.id,
                    uid: user.id,
                    etaMinutes,
                    claimMinutes,
                });
            } catch {
                // Permission denial or contention after auto-release: do not start
                // navigation against a Ping this commit did not win.
                if (selectedSpotIdRef.current === spot.id) setInterestError(ft('err_heading'));
                return;
            }
            if (outcome === 'rejected') {
                if (selectedSpotIdRef.current === spot.id) setInterestError(ft('err_heading_ended'));
                return;
            }

            const dest: [number, number] = [spot.lng, spot.lat];
            activeRouteDestinationRef.current = dest;
            if (mapRef.current) drawRoute(mapRef.current, userLocation || NYC_CENTER, dest);
        } finally {
            claimingRef.current = false;
            setClaiming(false);
        }
    };

    const ownerLeaveRef = useRef(false);
    const handleOwnerLeaveNow = async () => {
        const spot = selectedItem;
        if (!spot || !user || !db || ownerLeaveRef.current) return;
        ownerLeaveRef.current = true;
        setInterestError(null);
        try {
            let result: OwnerLeaveNowResult;
            try {
                result = await ownerLeaveNow(db, {
                    spotId: spot.id,
                    ownerUid: user.id,
                    claimerUid: spot.interestedUserId,
                    claimGenerationId: spot.claimGenerationId,
                });
            } catch (error) {
                captureClientException(error, { component: 'ownerLeaveNow' });
                setInterestError(ft('err_owner_leave'));
                return;
            }
            // Already heading keeps the driver's deadline; the live Ping shows it.
            if (result === 'already_heading') return;
            if (result === 'rejected') {
                setInterestError(ft('err_owner_leave'));
                return;
            }
            if (!spot.interestedUserId) return;
            // The Ping is updated. A lost notice must not read as a failed update.
            await notifyOwnerLeaving(db, {
                spotId: spot.id,
                senderId: user.id,
                senderName: user.username || user.fullName,
                targetUserId: spot.interestedUserId,
                onLost: (error) => captureClientException(error, { component: 'ownerLeaveNow' }),
            });
        } finally {
            ownerLeaveRef.current = false;
        }
    };

    const handleSkipDeparture = () => {
        handoffStepRef.current = null;
        setHandoffStep(null);
        setHandoffSubmitError(null);
        setHandoffSubmitting(false);
        handoffSubmitLock.current = false;
        lastTerminalAttempt.current = null;
        setHandoffFinderName(null);
        setHandoffAddress('');
        setHandoffSpotCoords(null);
        handoffSpotRef.current = null;
        setSelectedItem(null);
    };

    const clearDriverNotification = useCallback(() => {
        setDriverNotification(null);
        setDriverNotifTitle(null);
    }, []);
    const clearFinderToast = useCallback(() => setFinderToast(null), []);

    return {
        trackedItemId,
        interestError,
        setInterestError,
        handoffStep,
        handoffSubmitError,
        handoffSubmitting,
        retryTerminalHandoff,
        handoffFinderName,
        handoffAddress,
        handoffSpotCoords,
        unfinishedHandoff,
        resumeUnfinishedHandoff,
        finderToast,
        finderToastTitle,
        finderToastVariant,
        clearFinderToast,
        driverNotification,
        driverNotifTitle,
        driverNotifVariant,
        clearDriverNotification,
        handleExpressInterest,
        handleScheduledClaim,
        handleCommitToHeading,
        handleOwnerLeaveNow,
        handleCancelByFinder,
        handleCancelByClaimer,
        dismissCancelAttempt,
        claimEnded,
        dismissClaimEnded,
        recoveredClaims,
        recoveryError,
        recoveryAck,
        inspectRecoveredClaim,
        releaseRecoveredClaim,
        dismissRecoveryAck,
        cancelingClaim,
        claiming,
        arriving,
        handleArrival,
        handleHandoffOutcome,
        handleFailureReason,
        handleDeparturePing,
        handleSkipDeparture,
        getEstDriveMinutes,
        isWithinArrivalRange,
        ETA_OPTIONS,
        MAX_ETA_MINUTES,
    };
}
