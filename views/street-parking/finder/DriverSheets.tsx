import React, { useEffect, useState } from 'react';
import { Clock, Info, Timer, XCircle, CheckCircle2 } from 'lucide-react';
import { derivePingLifecycle, timestampToMillis } from '../../../utils/pingLifecycle';
import { getDistance } from '../utils';
import { ArrivalGpsConfirm } from '../ArrivalGpsConfirm';
import type { ArrivalLocationReading } from '../arrivalLocation';
import { t, useLang } from '../../../i18n';
import {
    agoText, claimWindowMinutes, distText, driverNameOf, ft, fmtTime, scheduledHold,
    spotAddressOf, timerText, titleText, vehicleText,
} from './format';
import { Btn, ErrorNote, Note, Person, Status } from './parts';

/** The driver's side of a Ping: details, claim, reservation, on the way, cancel and ended states. */

type MessageUser = (userId: string, context: string, returnSpotId?: string) => void;

const distanceKmOf = (spot: any, userLocation: [number, number] | null) =>
    userLocation ? getDistance(userLocation[1], userLocation[0], spot.lat, spot.lng) : null;

const finderVehicle = (spot: any) => vehicleText({
    color: spot.finderVehicleColor, brand: spot.finderVehicleBrand, type: spot.finderVehicleType,
});

const personSub = (spot: any) => [titleText(spot.finderTitle), finderVehicle(spot)].filter(Boolean).join(' · ');

const messageContext = (spot: any) => `Spot pinged by ${spot.finderName || 'Driver'}`;

interface AvailableProps {
    spot: any;
    userLocation: [number, number] | null;
    nowMs: number;
    claiming: boolean;
    disabled: boolean;
    estDriveMinutes: number | null;
    maxEtaMinutes: number;
    error: string | null;
    onClaim: () => void;
    onReserve?: () => void;
    onMessageUser: MessageUser;
}

export function AvailableDetails({
    spot, userLocation, nowMs, claiming, disabled, estDriveMinutes, maxEtaMinutes, error, onClaim, onReserve, onMessageUser,
}: AvailableProps) {
    useLang();
    const scheduled = derivePingLifecycle(spot, nowMs, undefined).phase === 'scheduled';
    const departureMs = timestampToMillis(spot.reportedAt);
    const expiresMs = timestampToMillis(spot.expiresAt);
    const km = distanceKmOf(spot, userLocation);
    const name = driverNameOf(spot.finderName);
    const hold = scheduled && departureMs ? scheduledHold(departureMs, nowMs) : null;
    const tooFar = !scheduled && estDriveMinutes !== null && estDriveMinutes > maxEtaMinutes;

    return (
        <div className="pqf pqf-sheet">
            <div className="pqf-status-row">
                <Status kind={scheduled ? 'up' : 'now'}>{ft(scheduled ? 'upcoming' : 'available_now')}</Status>
                {!scheduled && departureMs > 0 && (
                    <span className="pqf-sub">{ft('shared_ago', { ago: agoText(departureMs, nowMs) })}</span>
                )}
            </div>

            {scheduled && departureMs > 0 && (
                <div className="pqf-when">
                    <p className="pqf-when-label">{ft('plans_to_leave', { name })}</p>
                    <p className="pqf-when-time">{fmtTime(departureMs)}</p>
                </div>
            )}

            <dl className="pqf-stats">
                {km !== null && (
                    <div><dt>{ft('distance')}</dt><dd>{distText(km)}</dd><dd className="is-note">{ft('straight_line')}</dd></div>
                )}
                {!scheduled && expiresMs > 0 && (
                    <div><dt>{ft('ping_ends')}</dt><dd>{fmtTime(expiresMs)}</dd></div>
                )}
                {!scheduled && !tooFar && estDriveMinutes !== null && (
                    <div><dt>{ft('held_for')}</dt><dd>{claimWindowMinutes(estDriveMinutes)} min</dd><dd className="is-note">{ft('if_claim')}</dd></div>
                )}
                {hold && (
                    <div><dt>{ft('held_until_label')}</dt><dd>{fmtTime(hold.releaseAtMs)}</dd><dd className="is-note">{ft('if_reserve')}</dd></div>
                )}
                {hold?.reminderAtMs != null && (
                    <div><dt>{ft('reminder')}</dt><dd>{fmtTime(hold.reminderAtMs)}</dd><dd className="is-note">{ft('before_leave')}</dd></div>
                )}
            </dl>

            <Person
                name={spot.finderName}
                sub={personSub(spot)}
                onMessage={() => onMessageUser(spot.finderId, messageContext(spot), spot.id)}
            />

            {error && <ErrorNote>{error}</ErrorNote>}

            {tooFar ? (
                <Note tone="warn" icon={<Info size={18} aria-hidden="true" />} title={ft('too_far_title')}>
                    {ft('too_far_body', { min: maxEtaMinutes })}
                </Note>
            ) : (
                <>
                    <div className="pqf-actions">
                        <Btn
                            onClick={scheduled ? onReserve : onClaim}
                            busy={claiming}
                            busyLabel={ft(scheduled ? 'reserving' : 'claiming')}
                            disabled={disabled}
                        >
                            {ft(scheduled ? 'reserve' : 'claim')}
                        </Btn>
                    </div>
                    <p className="pqf-fine">{ft(scheduled ? 'fine_scheduled' : 'fine_live', { name })}</p>
                </>
            )}
        </div>
    );
}

export function ClaimedByOther({ spot }: { spot: any }) {
    useLang();
    return (
        <div className="pqf pqf-sheet">
            <Status kind="muted">{ft('claimed_other')}</Status>
            <p className="pqf-sub">{ft('claimed_other_body')}</p>
            <Person name={spot.finderName} sub={titleText(spot.finderTitle)} />
        </div>
    );
}

interface ClaimerProps {
    spot: any;
    userLocation: [number, number] | null;
    disabled: boolean;
    canceling: boolean;
    error: string | null;
    onMessageUser: MessageUser;
    onCancel: (reason: string) => void;
}

/** Stored reason values are unchanged; only what the driver reads is translated. */
const CANCEL_REASONS = [
    { key: 'claim_flow.cancel_reason_found_other', value: 'Found parking elsewhere' },
    { key: 'claim_flow.cancel_reason_traffic', value: 'Traffic is too heavy' },
    { key: 'claim_flow.cancel_reason_changed_mind', value: 'Changed my mind' },
];

/** P6: cancelling takes a reason (when already driving) and then a confirmation. */
function CancelConfirm({ title, body, keepLabel, withReason, disabled, canceling, error, onKeep, onCancel }: {
    title: string; body: string; keepLabel: string; withReason: boolean; disabled: boolean; canceling: boolean;
    error: string | null; onKeep: () => void; onCancel: (reason: string) => void;
}) {
    const [reason, setReason] = useState<string | null>(withReason ? null : 'Changed my mind');
    return (
        <div className="pqf pqf-sheet">
            <h2 className="pqf-title is-sheet">{title}</h2>
            <p className="pqf-sub">{body}</p>
            {withReason && (
                <div className="pqf-list pqf-gap" role="radiogroup" aria-label={ft('cancel_reason')}>
                    {CANCEL_REASONS.map(({ key, value }) => (
                        <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={reason === value}
                            className="pqf-choice"
                            disabled={disabled}
                            onClick={() => setReason(value)}
                        >
                            <b>{t(key)}</b><i aria-hidden="true" />
                        </button>
                    ))}
                </div>
            )}
            {error && <ErrorNote>{error}</ErrorNote>}
            <div className="pqf-actions">
                <Btn kind="danger" busy={canceling} busyLabel={ft('cancel_busy')} disabled={disabled || !reason} onClick={() => reason && onCancel(reason)}>
                    {ft('cancel_claim')}
                </Btn>
                <Btn kind="secondary" disabled={disabled} onClick={onKeep}>{keepLabel}</Btn>
            </div>
        </div>
    );
}

interface OnTheWayProps extends ClaimerProps {
    arriving: boolean;
    isWithinArrivalRange: boolean;
    arrivalLocation?: ArrivalLocationReading;
    arrivalLocationRetrying: boolean;
    arrivalNowMs?: number;
    onRetryArrivalLocation?: () => void;
    onArrival: () => void;
}

function useSecondClock(): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
    }, []);
    return now;
}

export function OnTheWay({
    spot, userLocation, disabled, canceling, error, onMessageUser, onCancel, arriving, isWithinArrivalRange,
    arrivalLocation, arrivalLocationRetrying, arrivalNowMs, onRetryArrivalLocation, onArrival,
}: OnTheWayProps) {
    useLang();
    const [confirming, setConfirming] = useState(false);
    const now = useSecondClock();
    const endsMs = timestampToMillis(spot.interestExpiresAt);
    const km = distanceKmOf(spot, userLocation);
    const name = driverNameOf(spot.finderName);

    if (confirming) {
        return (
            <CancelConfirm
                title={ft('cancel_title')}
                body={ft('cancel_body', { name })}
                keepLabel={ft('cancel_keep')}
                withReason
                disabled={disabled}
                canceling={canceling}
                error={error}
                onKeep={() => setConfirming(false)}
                onCancel={onCancel}
            />
        );
    }

    return (
        <div className="pqf pqf-sheet">
            <div className="pqf-status-row">
                <Status kind="ok">{ft('on_your_way')}</Status>
                {endsMs > 0 && (
                    <span className={`pqf-timer${endsMs - now <= 2 * 60_000 ? ' is-warn' : ''}`}>
                        <Timer size={16} aria-hidden="true" />{timerText(endsMs, now)}
                    </span>
                )}
            </div>
            <h2 className="pqf-title">{spotAddressOf(spot)}</h2>
            {endsMs > 0 && <p className="pqf-sub">{ft('claim_ends_at', { time: fmtTime(endsMs) })}</p>}
            <Person
                name={spot.finderName}
                sub={personSub(spot)}
                onMessage={() => onMessageUser(spot.finderId, messageContext(spot), spot.id)}
            />
            {error && <ErrorNote>{error}</ErrorNote>}
            <div className="pqf-actions">
                {arrivalLocation ? (
                    <ArrivalGpsConfirm
                        spotId={spot.id}
                        spot={{ lat: spot.lat, lng: spot.lng }}
                        reading={arrivalLocation}
                        nowMs={arrivalNowMs}
                        arriving={arriving}
                        handoffWriteInFlight={disabled}
                        retrying={arrivalLocationRetrying}
                        onArrival={onArrival}
                        onRetry={onRetryArrivalLocation}
                    />
                ) : (
                    <Btn onClick={onArrival} busy={arriving} disabled={!isWithinArrivalRange || disabled}>
                        {isWithinArrivalRange || km === null
                            ? t('claim_flow.ive_arrived')
                            : t('claim_flow.dist_away', { dist: distText(km) })}
                    </Btn>
                )}
                <Btn kind="link" className="is-cancel" disabled={disabled} onClick={() => setConfirming(true)}>
                    {ft('cancel_claim')}
                </Btn>
            </div>
        </div>
    );
}

interface ReservedProps extends ClaimerProps {
    claiming: boolean;
    onStartHeading?: () => void;
}

export function ReservedSpot({
    spot, disabled, canceling, claiming, error, onMessageUser, onCancel, onStartHeading,
}: ReservedProps) {
    useLang();
    const [confirming, setConfirming] = useState(false);
    const name = driverNameOf(spot.finderName);
    const departureMs = timestampToMillis(spot.reportedAt);
    const releaseMs = timestampToMillis(spot.claimAutoReleaseAt);
    const reminderMs = timestampToMillis(spot.claimReminderAt);
    const early = !!spot.ownerLeavingNow;

    if (confirming) {
        return (
            <CancelConfirm
                title={ft('cancel_sched_title')}
                body={ft('cancel_sched_body', { address: spotAddressOf(spot), name })}
                keepLabel={ft('cancel_sched_keep')}
                withReason={false}
                disabled={disabled}
                canceling={canceling}
                error={error}
                onKeep={() => setConfirming(false)}
                onCancel={onCancel}
            />
        );
    }

    return (
        <div className="pqf pqf-sheet">
            <Status kind="ok">{ft('reserved_for_you')}</Status>
            <h2 className="pqf-title">{spotAddressOf(spot)}</h2>
            {early ? (
                <div className="pqf-when is-early" role="status">
                    <p className="pqf-when-label">{ft('leaving_early', { name })}</p>
                    {releaseMs > 0 && (
                        <p className="pqf-when-time">{fmtTime(releaseMs)}<span>{ft('get_there_by')}</span></p>
                    )}
                    {departureMs > 0 && releaseMs > 0 && (
                        <p className="pqf-when-meta">{ft('planned_now_held', { time: fmtTime(departureMs), until: fmtTime(releaseMs) })}</p>
                    )}
                </div>
            ) : departureMs > 0 && (
                <div className="pqf-when">
                    <p className="pqf-when-label">{ft('plans_to_leave', { name })}</p>
                    <p className="pqf-when-time">{fmtTime(departureMs)}</p>
                    {releaseMs > 0 && (
                        <p className="pqf-when-meta"><Clock size={15} aria-hidden="true" />{ft('held_until', { time: fmtTime(releaseMs) })}</p>
                    )}
                    {reminderMs > 0 && <p className="pqf-when-meta">{ft('reminder_at', { time: fmtTime(reminderMs) })}</p>}
                </div>
            )}
            <Person
                name={spot.finderName}
                sub={personSub(spot)}
                onMessage={() => onMessageUser(spot.finderId, messageContext(spot), spot.id)}
            />
            {error && <ErrorNote>{error}</ErrorNote>}
            <div className="pqf-actions">
                <Btn onClick={onStartHeading} busy={claiming} busyLabel={ft('starting')} disabled={disabled}>
                    {ft('start_heading')}
                </Btn>
                <Btn kind="link" className="is-cancel" busy={canceling} busyLabel={ft('cancel_busy')} disabled={disabled} onClick={() => setConfirming(true)}>
                    {ft('cancel_claim')}
                </Btn>
            </div>
        </div>
    );
}

export interface EndedClaim {
    /** 'owner': the driver who shared it cancelled. 'released': a reservation was not started in time. */
    kind: 'owner' | 'released';
    address: string;
    name?: string | null;
    releaseAtMs?: number;
}

/** A claim that ended without the driver doing anything. It stays until dismissed. */
export function ClaimEnded({ ended, onDone }: { ended: EndedClaim; onDone: () => void }) {
    useLang();
    const address = ended.address || ft('address_unknown');
    const owner = ended.kind === 'owner';
    const Icon = owner ? XCircle : CheckCircle2;
    return (
        <div className="pqf pqf-sheet">
            <div className="pqf-done" role="alert">
                <span className="pqf-done-icon is-muted"><Icon size={30} aria-hidden="true" /></span>
                <h2>{owner ? ft('end_owner_title', { name: driverNameOf(ended.name) }) : ft('end_released_title')}</h2>
                <p>
                    {owner
                        ? ft('end_owner_body', { address })
                        : ft('end_released_body', { address, time: fmtTime(ended.releaseAtMs || Date.now()) })}
                </p>
            </div>
            <div className="pqf-actions"><Btn onClick={onDone}>{ft('done')}</Btn></div>
        </div>
    );
}
