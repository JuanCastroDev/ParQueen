import React, { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { t } from '../../i18n';
import {
    INITIAL_ARRIVAL_RANGE_MEMORY,
    stabilizeArrivalLocation,
    type ArrivalLocationDecision,
    type ArrivalLocationReading,
    type ArrivalRangeStabilityMemory,
} from './arrivalLocation';
import { Btn, Note } from './finder/parts';

interface ArrivalGpsConfirmProps {
    spotId: string;
    spot: { lat: number; lng: number };
    reading: ArrivalLocationReading;
    /** Frozen clock for tests. Production ticks once a second. */
    nowMs?: number;
    arriving: boolean;
    handoffWriteInFlight: boolean;
    retrying: boolean;
    onArrival: () => void;
    onRetry?: () => void;
    /** The Navigate button, placed beside I've arrived and emphasised while the driver is still away. */
    navigate?: (emphasis: 'primary' | 'secondary') => React.ReactNode;
}

function useArrivalClock(frozenNowMs: number | undefined): number {
    const [now, setNow] = useState(() => frozenNowMs ?? Date.now());
    useEffect(() => {
        if (frozenNowMs != null) return;
        const id = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, [frozenNowMs]);
    // A fix that lands between ticks is newer than the last tick; reading it against that tick called it stale.
    return frozenNowMs ?? Math.max(now, Date.now());
}

/**
 * Proximity UI only. Every action that advances arrival calls `onArrival`,
 * which is the existing arrived_pending_outcome write. This component does
 * not award Crowns and does not submit coordinates.
 */
export const ArrivalGpsConfirm: React.FC<ArrivalGpsConfirmProps> = ({
    spotId,
    spot,
    reading,
    nowMs: frozenNowMs,
    arriving,
    handoffWriteInFlight,
    retrying,
    onArrival,
    onRetry,
    navigate,
}) => {
    const nowMs = useArrivalClock(frozenNowMs);
    const [rangeMemory, setRangeMemory] = useState<{ spotId: string; value: ArrivalRangeStabilityMemory }>({
        spotId,
        value: INITIAL_ARRIVAL_RANGE_MEMORY,
    });
    const previous = rangeMemory.spotId === spotId ? rangeMemory.value : INITIAL_ARRIVAL_RANGE_MEMORY;
    const stabilized = stabilizeArrivalLocation({
        reading,
        spot,
        nowMs,
        previous,
    });
    const decision = stabilized.decision;

    type SettledArrivalDecision = Exclude<ArrivalLocationDecision, { kind: 'pending' }>;
    const [settledDecision, setSettledDecision] = useState<{
        spotId: string;
        value: SettledArrivalDecision | null;
    }>({ spotId, value: null });
    const currentSettled = settledDecision.spotId === spotId ? settledDecision.value : null;

    // The sensor state may briefly pass through "pending" between platform fixes,
    // or later wobble back across the range boundary. Do not expose those raw
    // transitions as changing copy in the handoff sheet. Once the user has a
    // settled message, keep showing it while a new sample is being evaluated.
    // Once arrival has been confidently reached, keep "I've arrived" available
    // for the rest of this spot's handoff instead of revoking it on GPS drift.
    const visibleDecision: ArrivalLocationDecision = currentSettled?.kind === 'arrive'
        ? currentSettled
        : decision.kind === 'pending' && currentSettled
            ? currentSettled
            : decision;

    useEffect(() => {
        setSettledDecision(current => {
            const previousSettled = current.spotId === spotId ? current.value : null;

            if (previousSettled?.kind === 'arrive') {
                return current.spotId === spotId ? current : { spotId, value: previousSettled };
            }

            if (decision.kind === 'pending') {
                return current.spotId === spotId ? current : { spotId, value: null };
            }

            const sameDecision = previousSettled?.kind === decision.kind
                && (decision.kind !== 'override'
                    || (previousSettled.kind === 'override' && previousSettled.reason === decision.reason));
            if (current.spotId === spotId && sameDecision) return current;

            return { spotId, value: decision };
        });
    }, [
        spotId,
        decision.kind,
        decision.kind === 'override' ? decision.reason : null,
    ]);

    useEffect(() => {
        setRangeMemory(current => {
            const sameSpot = current.spotId === spotId;
            const sameValue = sameSpot
                && current.value.stable === stabilized.next.stable
                && current.value.candidate === stabilized.next.candidate
                && current.value.confirmations === stabilized.next.confirmations
                && current.value.lastSampleTimestampMs === stabilized.next.lastSampleTimestampMs;
            if (sameValue) return current;
            return { spotId, value: stabilized.next };
        });
    }, [
        spotId,
        stabilized.next.stable,
        stabilized.next.candidate,
        stabilized.next.confirmations,
        stabilized.next.lastSampleTimestampMs,
    ]);

    const decisionToken = visibleDecision.kind === 'override'
        ? `${spotId}:override:${visibleDecision.reason}`
        : `${spotId}:${visibleDecision.kind}`;
    const [ackedToken, setAckedToken] = useState<string | null>(null);
    const acknowledged = ackedToken === decisionToken;

    if (visibleDecision.kind === 'arrive' || visibleDecision.kind === 'pending') {
        const arrived = visibleDecision.kind === 'arrive';
        return (
            <div className={navigate ? 'pqf-row2 is-drive' : 'pqf-stack'}>
                {navigate?.(arrived ? 'secondary' : 'primary')}
                <Btn
                    kind={arrived ? 'primary' : 'secondary'}
                    onClick={arrived ? onArrival : undefined}
                    disabled={!arrived || handoffWriteInFlight}
                    busy={arrived && arriving}
                >
                    {t(arrived ? 'claim_flow.ive_arrived' : 'claim_flow.arrival_checking')}
                </Btn>
            </div>
        );
    }

    if (visibleDecision.kind === 'out_of_range') {
        return (
            <div className="pqf-stack">
                {navigate?.('primary')}
                <Note tone="warn" role="alert" icon={<AlertTriangle size={18} aria-hidden="true" />} title={t('claim_flow.arrival_far_title')}>
                    {t('claim_flow.arrival_far_body')}
                </Note>
                <Btn kind="secondary" onClick={() => onRetry?.()} disabled={retrying || handoffWriteInFlight || !onRetry} busy={retrying}>
                    {retrying ? t('claim_flow.arrival_retrying') : t('claim_flow.arrival_retry')}
                </Btn>
                {acknowledged ? (
                    <Btn onClick={onArrival} disabled={handoffWriteInFlight} busy={arriving}>{t('claim_flow.im_here_anyway')}</Btn>
                ) : (
                    <Btn kind="link" onClick={() => setAckedToken(decisionToken)} disabled={handoffWriteInFlight}>
                        {t('claim_flow.arrival_ack_far')}
                    </Btn>
                )}
            </div>
        );
    }

    const bodyKey = visibleDecision.reason === 'permission_denied'
        ? 'claim_flow.arrival_denied_body'
        : visibleDecision.reason === 'stale'
            ? 'claim_flow.arrival_stale_body'
            : 'claim_flow.arrival_unavailable_body';

    return (
        <div className="pqf-stack">
            {navigate?.('primary')}
            <Note tone="warn" role="alert" icon={<AlertTriangle size={18} aria-hidden="true" />} title={t('claim_flow.arrival_override_title')}>
                {t(bodyKey)}
            </Note>
            {acknowledged ? (
                <Btn onClick={onArrival} disabled={handoffWriteInFlight} busy={arriving}>{t('claim_flow.arrival_override')}</Btn>
            ) : (
                <Btn kind="secondary" onClick={() => setAckedToken(decisionToken)} disabled={handoffWriteInFlight}>
                    {t('claim_flow.arrival_ack_override')}
                </Btn>
            )}
        </div>
    );
};
