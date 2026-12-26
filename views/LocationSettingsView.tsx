import React from 'react';
import { ChevronLeft, MapPin } from 'lucide-react';
import { t, useLang } from '../i18n';
import { locationPermissionCTAKind, type LocationPermissionState, type LocationCallbacks } from '../utils/nearbyActivity';

interface LocationSettingsViewProps {
    onBack: () => void;
    returnsToMap?: boolean;
    permissionState: LocationPermissionState;
    callbacks: LocationCallbacks;
}

function permissionStatusLabel(state: LocationPermissionState): string {
    switch (state) {
        case 'granted': return t('settings.location_allowed');
        case 'not_determined': return t('settings.location_not_enabled');
        case 'denied_requestable': return t('settings.location_not_allowed');
        case 'permanently_blocked': return t('settings.location_blocked');
        case 'services_disabled': return t('settings.location_services_off');
    }
}

function permissionCTA(state: LocationPermissionState, callbacks: LocationCallbacks): { label: string; action: () => void } | null {
    switch (locationPermissionCTAKind(state, callbacks)) {
        case 'enable':
            return { label: t('settings.location_enable'), action: callbacks.requestLocationPermission };
        case 'openSettings':
            return { label: t('settings.location_open_settings'), action: callbacks.openAppSettings };
        case 'openLocationServices':
            return { label: t('settings.location_open_settings'), action: callbacks.openLocationServicesSettings };
        case 'recheck':
            return { label: t('settings.location_check_again'), action: callbacks.recheckPermission };
        case null:
            return null;
    }
}

export const LocationSettingsView: React.FC<LocationSettingsViewProps> = ({ onBack, returnsToMap = false, permissionState, callbacks }) => {
    useLang();

    const cta = permissionCTA(permissionState, callbacks);
    const isGranted = permissionState === 'granted';

    return (
        <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] mobile-safe-top md:pt-4 pb-20 px-4">
            <div className="max-w-md mx-auto flex flex-col">

                {/* Header */}
                <div className="flex items-center justify-between mb-4">
                    <button onClick={onBack} aria-label={t(returnsToMap ? 'settings.location_settings_back_map_aria' : 'settings.location_settings_back_aria')} className="w-11 h-11 rounded-full flex items-center justify-center bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 active:scale-95 transition-all shrink-0">
                        <ChevronLeft size={20} />
                    </button>
                    <h1 className="text-xl font-bold text-[var(--color-text)] tracking-wide">{t('settings.location_settings_title')}</h1>
                    <div className="w-11" />
                </div>

                <div className="space-y-3">

                    {/* Location Access */}
                    <div className="bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl overflow-hidden">
                        <div className="px-4 pt-3.5 pb-2 border-b border-[var(--color-border)]">
                            <p className="text-xs font-bold text-[var(--color-text-secondary)] uppercase tracking-wider">{t('settings.location_access_section')}</p>
                        </div>
                        <div className="p-4 flex items-center justify-between gap-3">
                            <div className="flex items-center gap-3.5 min-w-0">
                                <div className="bg-[#1e75ff]/10 p-2.5 rounded-xl text-[var(--color-info)] shrink-0"><MapPin size={18} /></div>
                                <div className="min-w-0">
                                    <h3 className="font-bold text-[var(--color-text)] text-sm">{t('settings.location')}</h3>
                                    <p className={`text-xs mt-0.5 ${isGranted ? 'text-[var(--color-success)]' : 'text-[var(--color-warning)]'}`}>{permissionStatusLabel(permissionState)}</p>
                                </div>
                            </div>
                            {cta && (
                                <button onClick={cta.action} className="shrink-0 text-xs font-bold text-[var(--color-info)] hover:text-[#60caff] transition-colors active:scale-95">
                                    {cta.label}
                                </button>
                            )}
                        </div>
                    </div>

                    {/* ParQueen has no precision setting of its own; the phone decides. */}
                    <p className="text-xs text-[var(--color-text-secondary)] leading-relaxed px-1">{t('settings.location_phone_decides')}</p>
                </div>
            </div>
        </div>
    );
};
