import React from 'react';
import { StreetSpot } from '../../types';
import { PingCreateSheet } from './ping/PingCreateSheet';
import { scheduledDeparture } from './ping/linkedPing';
import { t, useLang } from '../../i18n';

interface SpotModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSave: (departure: Date | null) => void;
    spot?: StreetSpot | null;
    spotAddress?: string;
    user?: any;
}

/** The map's create and edit entry to the Ping sheet. */
export const SpotModal: React.FC<SpotModalProps> = ({ isOpen, onClose, onSave, spot, spotAddress }) => {
    useLang();
    return (
        <PingCreateSheet
            isOpen={isOpen}
            origin={spot ? 'edit' : 'map'}
            address={spotAddress || t('ping_modal.locating')}
            initial={spot ? scheduledDeparture(spot) : null}
            saving={false}
            error={null}
            onSubmit={departure => onSave(departure.mode === 'later' ? departure.at : null)}
            onClose={onClose}
        />
    );
};
