import React from 'react';
import { ChevronRight, Clock, Zap } from 'lucide-react';
import { t, useLang } from '../../i18n';
import type { DiscoveryCounts } from '../../utils/pingDiscovery';
import './mapActivityStatus.css';

interface MapActivityStatusProps {
    /** Pings the viewer could still take, near the visible map (utils/pingDiscovery). */
    counts: DiscoveryCounts;
    /** The feed has answered, and the viewer has no Ping of their own or claimed one to look at instead. */
    showEmpty: boolean;
    onOpenList: () => void;
}

const part = (kind: 'available' | 'upcoming', count: number) =>
    count === 1 ? t(`map.count_${kind}_one`) : t(`map.count_${kind}`, { count });

/** The line under the map search: what is shared nearby, or an invitation when nothing is. */
export const MapActivityStatus: React.FC<MapActivityStatusProps> = ({ counts, showEmpty, onOpenList }) => {
    useLang();
    const { available, upcoming } = counts;

    if (available + upcoming > 0) {
        const parts = [available > 0 && part('available', available), upcoming > 0 && part('upcoming', upcoming)].filter(Boolean);
        return (
            <button
                type="button"
                onClick={onOpenList}
                aria-label={`${parts.join(', ')}. ${t('map.show_list')}`}
                className="map-status-chip is-available active:opacity-80 transition-opacity motion-reduce:transition-none"
            >
                <span className="map-activity-counts">
                    {available > 0 && <span className="is-now"><Zap size={16} strokeWidth={2.4} aria-hidden="true" />{part('available', available)}</span>}
                    {upcoming > 0 && <span className="is-upcoming"><Clock size={16} strokeWidth={2.4} aria-hidden="true" />{part('upcoming', upcoming)}</span>}
                </span>
                <span className="map-activity-list">{t('map.list')}<ChevronRight size={17} aria-hidden="true" /></span>
            </button>
        );
    }

    if (!showEmpty) return null;
    return (
        <div role="status" className="map-status-chip map-empty-card">
            <span className="map-empty-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M19.9 12.7A8 8 0 0 0 20 11.5 8 8 0 0 0 4 11.5c0 4.5 4.9 9 7.1 10.8a1.4 1.4 0 0 0 1.8 0c.6-.5 1.4-1.2 2.2-2" />
                    <circle cx="12" cy="11.5" r="2.6" />
                    <path d="M18 16v6" />
                    <path d="M15 19h6" />
                </svg>
            </span>
            <span className="map-empty-text">
                <span className="map-empty-title">{t('map.no_spots_nearby')}</span>
                <span className="map-empty-sub">{t('map.no_spots_invite')}</span>
            </span>
        </div>
    );
};
