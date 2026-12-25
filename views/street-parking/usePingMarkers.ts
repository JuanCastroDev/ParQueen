import { useEffect, useRef, type RefObject } from 'react';
import type mapboxgl from 'mapbox-gl';
import { t, useLang, type Lang } from '../../i18n';
import type { MapItem } from './types';
import { createPingMarkerLayer, type PingMarkerLayer } from './pingMarkerLayer';
import { planPingMarkers, type MarkerText } from './pingMarkerPlan';

interface UsePingMarkersOptions {
    mapRef: RefObject<mapboxgl.Map | null>;
    mapReady: boolean;
    items: MapItem[];
    /** The Ping linked to My Car has its own marker; it is left out here. */
    linkedPingIdRef: RefObject<string | null>;
    linkedPingId: string | null;
    nowMs: number;
    viewerId?: string;
    selectedId?: string;
    onOpenPing: (item: MapItem) => void;
    onOpenStack: (items: MapItem[]) => void;
}

const markerText = (lang: Lang): MarkerText => ({
    time: ms => new Date(ms).toLocaleTimeString(lang === 'es' ? 'es-US' : 'en-US', { hour: 'numeric', minute: '2-digit' }),
    availableNow: t('map.pin_available_now'),
    reservedUntil: time => t('map.pin_reserved_until', { time }),
    reserved: t('map.pin_reserved'),
    pinStack: count => t('map.pin_stack_label', { count }),
    pinAvailable: address => t('map.pin_available_label', { address }),
    pinUpcoming: (address, time) => t('map.pin_upcoming_label', { address, time }),
    pinReserved: address => t('map.pin_reserved_label', { address }),
    unnamedSpot: t('map.nearby_shared_spot'),
});

/** Keeps the map's Ping markers in step with the feed, the clock, the selection and the language. */
export function usePingMarkers({
    mapRef, mapReady, items, linkedPingIdRef, linkedPingId, nowMs, viewerId, selectedId, onOpenPing, onOpenStack,
}: UsePingMarkersOptions): void {
    const lang = useLang();
    const layerRef = useRef<{ map: mapboxgl.Map; layer: PingMarkerLayer } | null>(null);
    const open = useRef({ onOpenPing, onOpenStack });
    open.current = { onOpenPing, onOpenStack };

    useEffect(() => {
        const map = mapRef.current;
        if (!map) return;
        if (layerRef.current?.map !== map) {
            layerRef.current?.layer.destroy();
            layerRef.current = {
                map,
                layer: createPingMarkerLayer(map, ({ members }) => {
                    if (members.length > 1) open.current.onOpenStack(members);
                    else open.current.onOpenPing(members[0]);
                }),
            };
        }
        const linked = linkedPingIdRef.current;
        layerRef.current.layer.sync(planPingMarkers(
            items.filter(item => item.id !== linked),
            { nowMs, viewerId, selectedId, text: markerText(lang) },
        ));
    }, [mapRef, mapReady, items, linkedPingIdRef, linkedPingId, nowMs, viewerId, selectedId, lang]);

    useEffect(() => () => {
        layerRef.current?.layer.destroy();
        layerRef.current = null;
    }, []);
}
