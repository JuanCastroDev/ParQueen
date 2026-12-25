import React from 'react';
import { MapItem } from './types';
import { t, useLang } from '../../i18n';
import { OwnPingSheet, type OwnPingStop } from './ping/OwnPingSheet';
import { AvailableDetails, ClaimedByOther, OnTheWay, ReservedSpot } from './finder/DriverSheets';
import type { ArrivalLocationReading } from './arrivalLocation';

// QUICK_REPLIES moved inside SpotDetailsCardInner so they re-resolve on language change

interface SpotDetailsCardProps {
    /** Drivers this account must not see details of or contact (blocked either way). */
    hiddenUsers?: readonly string[];
    selectedItem: any;
    freeSpots: MapItem[];
    user: any;
    userLocation: [number, number] | null;
    spotAddress: string;
    onHeadingThere: () => void;
    onScheduledClaim?: () => void;
    onCommitToHeading?: () => void;
    onOwnerLeaveNow?: () => void;
    onEditSpot: (spot: any) => void;
    onDeletePing: () => void;
    /** The inline Stop sharing confirmation for the viewer's own Ping. */
    ownStop?: Omit<OwnPingStop, 'onRequest'>;
    /** The driver left for an outside maps app; the sheet steps aside for the claim bar. */
    onOpenedMaps?: () => void;
    onArrival: () => void;
    onCancelByFinder: (reason: string) => void | Promise<void>;
    onCancelByClaimer: (reason: string) => void;
    cancelingClaim?: boolean;
    claiming?: boolean;
    arriving?: boolean;
    /** Legacy test/caller compatibility; finder confirmation is no longer rendered. */
    onDriverArrived?: () => void;
    onMessageUser: (userId: string, context: string, returnSpotId?: string) => void;
    interestError: string | null;
    estDriveMinutes: number | null;
    isWithinArrivalRange: boolean;
    /** Present on the live map. Absent keeps the legacy proximity-disabled button for older callers. */
    arrivalLocation?: ArrivalLocationReading;
    onRetryArrivalLocation?: () => void;
    arrivalLocationRetrying?: boolean;
    arrivalNowMs?: number;
    maxEtaMinutes: number;
    nowMs?: number;
    backLabel?: string;
    onBack?: () => void;
}

export const SpotDetailsCard: React.FC<SpotDetailsCardProps> = ({
    selectedItem, freeSpots, user, userLocation, spotAddress,
    onHeadingThere, onScheduledClaim, onCommitToHeading, onOwnerLeaveNow,
    onEditSpot, onDeletePing, ownStop, onOpenedMaps, onArrival,
    onCancelByFinder, onCancelByClaimer, cancelingClaim = false, claiming = false, arriving = false, onMessageUser,
    interestError, estDriveMinutes, isWithinArrivalRange, arrivalLocation, onRetryArrivalLocation,
    arrivalLocationRetrying = false, arrivalNowMs, maxEtaMinutes, nowMs = Date.now(),
    backLabel, onBack, hiddenUsers,
}) => {
    if (!selectedItem) return null;

    return (
        <>
            {onBack && (
                <button
                    onClick={onBack}
                    className="flex items-center gap-1 text-xs font-semibold text-[var(--color-text-secondary)] hover:text-[var(--color-text)] transition-colors mb-3"
                >
                    <span>‹</span>
                    <span>{backLabel ?? 'Back'}</span>
                </button>
            )}
            <SpotDetailsCardInner {...{ selectedItem, freeSpots, user, userLocation, spotAddress, onHeadingThere, onScheduledClaim, onCommitToHeading, onOwnerLeaveNow, onEditSpot, onDeletePing, ownStop, onOpenedMaps, onArrival, onCancelByFinder, onCancelByClaimer, cancelingClaim, claiming, arriving, onMessageUser, interestError, estDriveMinutes, isWithinArrivalRange, arrivalLocation, onRetryArrivalLocation, arrivalLocationRetrying, arrivalNowMs, maxEtaMinutes, nowMs, hiddenUsers }} />
        </>
    );
};

const SpotDetailsCardInner: React.FC<Omit<SpotDetailsCardProps, 'backLabel' | 'onBack'>> = ({
    selectedItem, freeSpots, user, userLocation, spotAddress,
    onHeadingThere, onScheduledClaim, onCommitToHeading, onOwnerLeaveNow,
    onEditSpot, onDeletePing, ownStop, onOpenedMaps, onArrival,
    onCancelByFinder, onCancelByClaimer, cancelingClaim = false, claiming = false, arriving = false, onMessageUser,
    interestError, estDriveMinutes, isWithinArrivalRange, arrivalLocation, onRetryArrivalLocation,
    arrivalLocationRetrying = false, arrivalNowMs, maxEtaMinutes, nowMs = Date.now(), hiddenUsers,
}) => {
    useLang();

    const isFinder = user?.id === selectedItem.finderId;
    const isInterestedUser = user?.id === selectedItem.interestedUserId;
    // Visual only. The hook refs still decide whether a second write starts.
    const handoffWriteInFlight = claiming || arriving || cancelingClaim;
    const spotStatus = selectedItem.status;

    // The sharer's own Ping lives with the rest of the Ping experience.
    if (isFinder) {
        return (
            <OwnPingSheet
                key={selectedItem.id}
                ping={selectedItem}
                restricted={!!hiddenUsers?.includes(selectedItem.interestedUserId)}
                address={selectedItem.address || selectedItem.title || spotAddress || t('map.your_spot')}
                nowMs={nowMs}
                disabled={handoffWriteInFlight}
                cancelingClaim={cancelingClaim}
                error={interestError}
                stop={{
                    open: false, busy: false, error: null, onKeep: () => {}, onConfirm: () => {},
                    ...ownStop, onRequest: onDeletePing,
                }}
                onEdit={() => onEditSpot(selectedItem)}
                onMessage={onMessageUser}
                onLeaveNow={onOwnerLeaveNow}
                onCancelHandoff={onCancelByFinder}
            />
        );
    }

    type CardState = 'available' | 'my_claim' | 'my_scheduled_claim' | 'third_party';
    const isCommitted = spotStatus === 'interested' && selectedItem.claimState === 'committed';
    let state: CardState;
    if (isInterestedUser && isCommitted) state = 'my_scheduled_claim';
    else if (isInterestedUser && spotStatus === 'interested') state = 'my_claim';
    else if (spotStatus === 'available') state = 'available';
    else state = 'third_party';

    // The driver's side lives in ./finder. Keys reset local confirm steps when the Ping changes.
    // After a block the claim stays, without the other driver's name, vehicle or Message.
    const restricted = !!hiddenUsers?.includes(selectedItem.finderId);
    const claimerProps = {
        restricted,
        spot: restricted ? { ...selectedItem, finderName: null, finderTitle: null } : selectedItem, userLocation, disabled: handoffWriteInFlight, canceling: cancelingClaim,
        error: interestError, onMessageUser, onCancel: onCancelByClaimer,
    };

    if (state === 'my_claim') {
        return (
            <OnTheWay
                key={selectedItem.id}
                {...claimerProps}
                arriving={arriving}
                isWithinArrivalRange={isWithinArrivalRange}
                arrivalLocation={arrivalLocation}
                arrivalLocationRetrying={arrivalLocationRetrying}
                arrivalNowMs={arrivalNowMs}
                onRetryArrivalLocation={onRetryArrivalLocation}
                onArrival={onArrival}
                onOpenedMaps={onOpenedMaps}
            />
        );
    }

    if (state === 'my_scheduled_claim') {
        return <ReservedSpot key={selectedItem.id} {...claimerProps} claiming={claiming} onStartHeading={onCommitToHeading} />;
    }

    if (state === 'available') {
        return (
            <AvailableDetails
                spot={selectedItem}
                userLocation={userLocation}
                nowMs={nowMs}
                claiming={claiming}
                disabled={handoffWriteInFlight}
                estDriveMinutes={estDriveMinutes}
                maxEtaMinutes={maxEtaMinutes}
                error={interestError}
                onClaim={onHeadingThere}
                onReserve={onScheduledClaim}
                onMessageUser={onMessageUser}
            />
        );
    }

    // Third party — spot is taken
    return <ClaimedByOther spot={selectedItem} />;
};
