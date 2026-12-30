import { doc, getDocFromServer, runTransaction, Timestamp } from 'firebase/firestore';
import { auth } from '../../firebase';
import { PING_LIVE_TTL_MS } from '../../utils/pingLifecycle';

/** Locked product cap: reportedAt may be at most 12 hours ahead of trusted time. */
export const PING_SCHEDULE_HORIZON_MS = 12 * 60 * 60 * 1000;

/** Locked product cap: 5 Ping creates per rolling hour per user. */
export const PING_CREATE_LIMIT = 5;

/** Rolling window that matches the client checkPingRateLimit hour. */
export const PING_CREATE_WINDOW_MS = 60 * 60 * 1000;

export function isReportedAtWithinHorizon(reportedAtMs: number, nowMs = Date.now()): boolean {
    return Number.isFinite(reportedAtMs) && reportedAtMs <= nowMs + PING_SCHEDULE_HORIZON_MS;
}

/** What the driver chose. Later has no time until one is picked, and that is never read as "now". */
export type PingDeparture = { mode: 'now' } | { mode: 'later'; at: Date | null };

export type DepartureProblem = 'none' | 'past' | 'horizon';

/**
 * Why a chosen departure cannot be submitted, checked at the moment of submission.
 * A time that was fine when it was picked and has since passed is 'past'.
 */
export function departureProblem(departure: PingDeparture, nowMs = Date.now()): DepartureProblem | null {
    if (departure.mode === 'now') return null;
    const atMs = departure.at?.getTime();
    if (atMs === undefined || !Number.isFinite(atMs)) return 'none';
    if (atMs <= nowMs) return 'past';
    return isReportedAtWithinHorizon(atMs, nowMs) ? null : 'horizon';
}

/**
 * Same create-time relationship Rules enforce. Honest clients already set
 * expiresAt = reportedAt + PING_LIVE_TTL_MS; this rejects anything wider.
 * Deny, do not clamp.
 */
export function isPingLifetimeWithinBounds(
    reportedAtMs: number,
    expiresAtMs: number,
    nowMs = Date.now(),
): boolean {
    if (!Number.isFinite(reportedAtMs) || !Number.isFinite(expiresAtMs)) return false;
    if (!isReportedAtWithinHorizon(reportedAtMs, nowMs)) return false;
    if (expiresAtMs <= nowMs) return false;
    if (expiresAtMs - reportedAtMs > PING_LIVE_TTL_MS) return false;
    if (reportedAtMs <= nowMs && expiresAtMs - nowMs > PING_LIVE_TTL_MS) return false;
    return true;
}

/**
 * The five boroughs with their water, as [longitude, latitude]: NYC Open Data wh2p-dxnf, reduced to corners that
 * leave the official line by no more than 250 m.
 */
const CITY_OUTLINE: ReadonlyArray<readonly [number, number]> = [
    [-74.0521, 40.5075], [-73.9499, 40.5255], [-73.8866, 40.4898], [-73.8768, 40.5012], [-73.8257, 40.5231], [-73.7688, 40.5338],
    [-73.7581, 40.5555], [-73.7552, 40.5856], [-73.7478, 40.5915], [-73.7374, 40.5931], [-73.7384, 40.6031], [-73.7458, 40.612],
    [-73.76, 40.6113], [-73.7667, 40.615], [-73.7688, 40.6243], [-73.7433, 40.638], [-73.74, 40.6351], [-73.7414, 40.6469],
    [-73.7252, 40.652], [-73.7303, 40.7222], [-73.7077, 40.7278], [-73.7, 40.7393], [-73.7016, 40.7525], [-73.7508, 40.7829],
    [-73.779, 40.8117], [-73.7751, 40.8309], [-73.7452, 40.8715], [-73.7977, 40.8846], [-73.8384, 40.8941], [-73.8414, 40.9042],
    [-73.8535, 40.9075], [-73.8511, 40.9104], [-73.8595, 40.9005], [-73.9183, 40.9177], [-73.9633, 40.8271], [-74.014, 40.7569],
    [-74.0262, 40.6998], [-74.0558, 40.6519], [-74.0868, 40.6516], [-74.1431, 40.642], [-74.1856, 40.646], [-74.2022, 40.6309],
    [-74.2038, 40.606], [-74.1995, 40.5975], [-74.2072, 40.5879], [-74.2153, 40.5602], [-74.2184, 40.557], [-74.2317, 40.5585],
    [-74.2474, 40.5492], [-74.2506, 40.5419], [-74.2461, 40.521], [-74.2585, 40.5081], [-74.2587, 40.497], [-74.2533, 40.4874],
    [-74.2281, 40.4774],
];
/** Covers the reduced outline and an ordinary GPS error at the city line. */
const CITY_MARGIN_M = 250;

/**
 * For now the app offers Pings in New York City only: a product limit of the app, not a security rule. Some other cities forbid helping anybody to reserve a street space, also for
 * free, so a new city is a decision, not a default.
 */
export function isInLaunchArea(lat: unknown, lng: unknown): boolean {
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    let inside = false;
    let nearest = Infinity;
    CITY_OUTLINE.forEach(([aLng, aLat], i) => {
        const [bLng, bLat] = CITY_OUTLINE[(i + 1) % CITY_OUTLINE.length];
        if ((aLat > lat) !== (bLat > lat) && lng < aLng + (lat - aLat) * (bLng - aLng) / (bLat - aLat)) inside = !inside;
        // Metres from the point to both ends of this side; flat is exact enough across one city.
        const [ax, ay, bx, by] = [(aLng - lng) * 84_400, (aLat - lat) * 111_320, (bLng - lng) * 84_400, (bLat - lat) * 111_320];
        const along = Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
        nearest = Math.min(nearest, Math.hypot(ax + along * (bx - ax), ay + along * (by - ay)));
    });
    return inside || nearest <= CITY_MARGIN_M;
}

/**
 * US numbers 555-0100 to 555-0199 are set aside for fiction, so no real driver can have one. The app stores' reviewers
 * sign in with such a number and are seldom in New York, so they may share a Ping where they are. The review notes say so.
 */
export function isFictionalNumber(phone: unknown): boolean {
    return typeof phone === 'string' && /^\+1[2-9]\d{2}55501\d{2}$/.test(phone);
}

export type PingCreateRejectReason = 'horizon' | 'ttl' | 'rate' | 'origin' | 'area';

/** Deny, do not clamp. minutesLeft is set for a rolling-hour rate denial. */
export class PingCreateRejected extends Error {
    readonly reason: PingCreateRejectReason;
    readonly minutesLeft?: number;

    constructor(reason: PingCreateRejectReason, minutesLeft?: number) {
        super(reason);
        this.name = 'PingCreateRejected';
        this.reason = reason;
        this.minutesLeft = minutesLeft;
    }
}

export interface PingRateState {
    spotIds: string[];
    createdAtsMs: number[];
}

/**
 * Drop the expired prefix and append this create. Throws once five creates
 * in the rolling hour would be exceeded. Order matches the Rules carry check:
 * entries are append-only, so expired ones are always a prefix.
 */
export function advancePingRate(state: PingRateState | null, spotId: string, nowMs: number): PingRateState {
    const spotIds = state?.spotIds ?? [];
    const createdAtsMs = state?.createdAtsMs ?? [];
    const windowStart = nowMs - PING_CREATE_WINDOW_MS;
    let start = 0;
    while (start < createdAtsMs.length && createdAtsMs[start] < windowStart) start += 1;
    if (createdAtsMs.length - start >= PING_CREATE_LIMIT) {
        const oldest = createdAtsMs[start];
        const minutesLeft = Math.max(1, Math.ceil((oldest + PING_CREATE_WINDOW_MS - nowMs) / 60000));
        throw new PingCreateRejected('rate', minutesLeft);
    }
    return {
        spotIds: [...spotIds.slice(start), spotId],
        createdAtsMs: [...createdAtsMs.slice(start), nowMs],
    };
}

export interface CommitPingCreateParams {
    uid: string;
    spotRef: any;
    data: Record<string, unknown>;
    deleteRefs?: any[];
    originSpotId?: string | null;
}

/** Whether the signed-in driver may share a Ping at this place. */
export function mayPingAt(lat: unknown, lng: unknown): boolean {
    return isInLaunchArea(lat, lng) || isFictionalNumber(auth?.currentUser?.phoneNumber);
}

type PingPlaceAndTime = { lat?: unknown; lng?: unknown; reportedAt?: unknown; expiresAt?: unknown };

/** Everything about a new Ping that can be refused without asking the server. */
function assertPlaceAndTime(data: PingPlaceAndTime): void {
    if (!mayPingAt(data.lat, data.lng)) throw new PingCreateRejected('area');
    const reportedAtMs = (data.reportedAt as { toMillis?: () => number } | undefined)?.toMillis?.();
    const expiresAtMs = (data.expiresAt as { toMillis?: () => number } | undefined)?.toMillis?.();
    if (reportedAtMs == null || expiresAtMs == null || !isPingLifetimeWithinBounds(reportedAtMs, expiresAtMs)) {
        throw new PingCreateRejected(
            reportedAtMs != null && !isReportedAtWithinHorizon(reportedAtMs) ? 'horizon' : 'ttl',
        );
    }
}

/**
 * Atomically writes the Ping, the rolling-hour quota doc, and — for a
 * departure re-ping — the create-once origin marker. Rules are the authority;
 * this helper only builds the same-commit shape they require.
 */
export async function commitPingCreate(db: any, params: CommitPingCreateParams): Promise<void> {
    assertPlaceAndTime(params.data);

    const rateRef = doc(db, 'users', params.uid, 'pingCreateRate', 'current');
    const originRef = params.originSpotId ? doc(db, 'originRePings', params.originSpotId) : null;

    await runTransaction(db, async (tx) => {
        const rateSnap = await tx.get(rateRef);
        const originSnap = originRef ? await tx.get(originRef) : null;
        if (originSnap?.exists()) throw new PingCreateRejected('origin');

        const now = Timestamp.now();
        const prev = rateSnap.exists()
            ? {
                spotIds: (rateSnap.data().spotIds ?? []) as string[],
                createdAtsMs: ((rateSnap.data().createdAts ?? []) as Array<{ toMillis: () => number }>)
                    .map((stamp) => stamp.toMillis()),
            }
            : null;
        const next = advancePingRate(prev, params.spotRef.id, now.toMillis());
        for (const ref of params.deleteRefs ?? []) tx.delete(ref);
        tx.set(params.spotRef, params.data);
        tx.set(rateRef, {
            spotIds: next.spotIds,
            createdAts: next.createdAtsMs.map((ms) => Timestamp.fromMillis(ms)),
        });
        if (originRef) {
            tx.set(originRef, {
                rePingSpotId: params.spotRef.id,
                finderId: params.uid,
                createdAt: now,
            });
        }
    });
}

/**
 * Throws PingCreateRejected when this Ping would be refused: its place, its times, or the
 * rolling-hour counter. Used before an irreversible step, never instead of
 * commitPingCreate's own checks.
 */
export async function assertPingCreateAllowed(db: any, uid: string, data: PingPlaceAndTime): Promise<void> {
    assertPlaceAndTime(data);
    const snap = await getDocFromServer(doc(db, 'users', uid, 'pingCreateRate', 'current'));
    if (!snap.exists()) return;
    const counter = snap.data();
    advancePingRate({
        spotIds: (counter.spotIds ?? []) as string[],
        createdAtsMs: ((counter.createdAts ?? []) as Array<{ toMillis: () => number }>).map((stamp) => stamp.toMillis()),
    }, '', Date.now());
}
