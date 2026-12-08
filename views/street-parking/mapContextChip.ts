/**
 * Small contextual status chip that replaces the old floating "My Ping" / "My Parked Car" CTA.
 * It only carries state the docked nav cannot show (parked-car distance / arrival, active Ping) and,
 * when tapped, runs the same handlePrimaryMapAction branch the CTA ran. Creating a Ping stays on the
 * centre nav Ping, so there is no chip for the "Ping Your Spot" state.
 */
export const ARRIVED_DISTANCE_LABEL = "You're here";

export interface MapContextChipInput {
    signedIn: boolean;
    /** leaving_later: the parking session belongs to the active Ping. legacy: a private saved location with no linked Ping. */
    sessionRole: 'leaving_later' | 'legacy' | null;
    /** myCarDistanceLabel from StreetParkingView: "You're here" | "N ft away" | "N.N mi away" | null */
    distanceLabel: string | null;
    hasActivePing: boolean;
    labels: { parkedCar: string; arrived: string; myPing: string; savedParking: string };
}

export type MapContextChip = { kind: 'saved' | 'ping'; text: string; arrived: boolean } | null;

export function getMapContextChip({ signedIn, sessionRole, distanceLabel, hasActivePing, labels }: MapContextChipInput): MapContextChip {
    if (!signedIn) return null;
    // Ping is the primary parking experience. A Leaving later session opens as that Ping.
    if (sessionRole === 'leaving_later') return { kind: 'ping', text: labels.myPing, arrived: false };
    if (hasActivePing) return { kind: 'ping', text: labels.myPing, arrived: false };
    // A saved location with no Ping stays private and is only a recovery path.
    if (sessionRole === 'legacy') {
        if (distanceLabel === ARRIVED_DISTANCE_LABEL) return { kind: 'saved', text: labels.arrived, arrived: true };
        return {
            kind: 'saved',
            text: distanceLabel ? `${labels.savedParking} · ${distanceLabel}` : labels.savedParking,
            arrived: false,
        };
    }
    return null;
}
