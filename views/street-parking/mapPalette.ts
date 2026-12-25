import type mapboxgl from 'mapbox-gl';

/**
 * ParQueen's approved basemap colours (main map "Refined V3"), painted over Mapbox's stock
 * dark-v11 / light-v11 styles at runtime. Safe to run any number of times on the same style.
 */
export type MapTheme = 'dark' | 'light';

interface MapPalette {
    land: string; landuse: string; park: string; water: string;
    building: string; buildingOutline: string;
    roadMinor: string; roadMajor: string; roadCase: string; path: string;
    /** Quieter grid at neighbourhood zoom (dark only). */
    roadMinorLow?: string; roadMajorLow?: string;
    /** 1px edge on both sides of every street (light only). */
    roadCasing?: string;
    roadLabel: string; roadHalo: string; roadHaloWidth: number;
    placeLabel: string; placeHalo: string;
    poiLabel: string; waterLabel: string; admin: string;
}

export const MAP_PALETTES: Record<MapTheme, MapPalette> = {
    dark: {
        land: '#121b29', landuse: '#141f2e', park: '#13261e', water: '#0b2a47',
        building: '#1a2536', buildingOutline: '#223047',
        roadMinor: '#283750', roadMajor: '#33476a', roadCase: '#0f1724', path: '#1f2b3f',
        roadMinorLow: '#1c283b', roadMajorLow: '#2d3f5e',
        roadLabel: '#b7c3d4', roadHalo: '#0d1522', roadHaloWidth: 1.3,
        placeLabel: '#d5deea', placeHalo: '#0d1522',
        poiLabel: '#8e9db3', waterLabel: '#6f9cc8', admin: '#3a4a63',
    },
    light: {
        land: '#edf0f3', landuse: '#e8ecf0', park: '#d3e6cf', water: '#b8d4ee',
        building: '#dbe1e8', buildingOutline: '#c3ccd7',
        roadMinor: '#ffffff', roadMajor: '#ffffff', roadCase: '#c5cdd8', path: '#dae0e7',
        roadCasing: '#cdd4de',
        roadLabel: '#263140', roadHalo: '#ffffff', roadHaloWidth: 1.6,
        placeLabel: '#212c3a', placeHalo: '#ffffff',
        poiLabel: '#4d5a6b', waterLabel: '#3d70a1', admin: '#a9b4c2',
    },
};

export const STREET_CASING_LAYER = 'pq-street-casing';
export const STREET_CASING_MIN_ZOOM = 13;

const PARK_CLASSES = ['park', 'grass', 'pitch', 'wood', 'scrub', 'cemetery', 'golf_course', 'agriculture'];
const MAJOR_ROADS = ['motorway', 'trunk', 'primary', 'secondary', 'motorway_link', 'trunk_link', 'primary_link'];
const byRoadClass = (major: string, minor: string) => ['match', ['get', 'class'], MAJOR_ROADS, major, minor];

type Paint = Array<[property: string, value: unknown]>;

/** Colours for one basemap layer, chosen by its role. An unknown layer keeps Mapbox's own look. */
export function paintForLayer({ id, type }: { id: string; type: string }, p: MapPalette): Paint {
    if (type === 'background') return [['background-color', p.land]];
    if (type === 'fill') {
        if (id === 'land') return [['fill-color', p.land]];
        if (/national-park/.test(id)) return [['fill-color', p.park]];
        // One landuse layer carries every class: parks and green space get the park tone.
        if (/landuse/.test(id)) return [['fill-color', ['match', ['get', 'class'], PARK_CLASSES, p.park, p.landuse]]];
        if (/land-structure/.test(id)) return [['fill-color', p.landuse]];
        if (/^water$|water-shadow/.test(id)) return [['fill-color', p.water]];
        if (/building/.test(id)) return [['fill-color', p.building], ['fill-outline-color', p.buildingOutline]];
        return [];
    }
    if (type === 'line') {
        if (/waterway/.test(id)) return [['line-color', p.water]];
        if (/^(road|bridge|tunnel)-/.test(id)) {
            if (/case/.test(id)) return [['line-color', p.roadCase]];
            if (/rail|path|steps|pedestrian|footway|cycleway/.test(id)) return [['line-color', p.path]];
            const street = byRoadClass(p.roadMajor, p.roadMinor);
            return [['line-color', p.roadMajorLow && p.roadMinorLow
                ? ['interpolate', ['linear'], ['zoom'], 12.5, byRoadClass(p.roadMajorLow, p.roadMinorLow), 15.5, street]
                : street]];
        }
        if (/admin/.test(id)) return [['line-color', p.admin]];
        return [];
    }
    if (type === 'symbol') {
        if (/road-label|road-number|road-intersection/.test(id)) {
            return [['text-color', p.roadLabel], ['text-halo-color', p.roadHalo], ['text-halo-width', p.roadHaloWidth]];
        }
        if (/settlement|state-label|country-label/.test(id)) {
            return [['text-color', p.placeLabel], ['text-halo-color', p.placeHalo], ['text-halo-width', 1.4]];
        }
        if (/water.*label|waterway-label/.test(id)) return [['text-color', p.waterLabel], ['text-halo-color', p.roadHalo]];
        if (/poi-label|transit|airport|natural/.test(id)) {
            return [['text-color', p.poiLabel], ['text-halo-color', p.roadHalo], ['text-halo-width', 1.1]];
        }
    }
    return [];
}

/** Drawn under road-simple, reusing its own width as the gap, so the edge follows every zoom. */
function syncStreetCasing(map: mapboxgl.Map, layers: any[], color: string | undefined) {
    const existing = map.getLayer(STREET_CASING_LAYER);
    if (!color) {
        if (existing) map.removeLayer(STREET_CASING_LAYER);
        return;
    }
    if (existing) {
        map.setPaintProperty(STREET_CASING_LAYER, 'line-color', color);
        return;
    }
    const street = layers.find(layer => layer.id === 'road-simple');
    if (!street) return;
    map.addLayer({
        id: STREET_CASING_LAYER,
        type: 'line',
        source: street.source,
        'source-layer': street['source-layer'],
        minzoom: Math.max(street.minzoom ?? 0, STREET_CASING_MIN_ZOOM),
        layout: street.layout ?? {},
        paint: { 'line-color': color, 'line-width': 1, 'line-gap-width': map.getPaintProperty('road-simple', 'line-width') },
        ...(street.filter ? { filter: street.filter } : {}),
    } as any, 'road-simple');
}

export function applyMapPalette(map: mapboxgl.Map, theme: MapTheme): void {
    const palette = MAP_PALETTES[theme];
    const layers: any[] = map.getStyle()?.layers ?? [];
    for (const layer of layers) {
        if (layer.id === STREET_CASING_LAYER) continue;
        for (const [property, value] of paintForLayer(layer, palette)) {
            // Mapbox can change a hosted style at any time. One renamed property must not cost the other colours.
            try { map.setPaintProperty(layer.id, property as any, value as any); } catch { /* keep the stock colour */ }
        }
    }
    try { syncStreetCasing(map, layers, palette.roadCasing); } catch { /* streets stay readable without their edge */ }
}

export const mapStyleUrl = (theme: MapTheme) => `mapbox://styles/mapbox/${theme}-v11`;
export const currentMapTheme = (): MapTheme => (document.documentElement.classList.contains('dark') ? 'dark' : 'light');

/**
 * Keeps the basemap on the app's theme for the life of the map: paints every (re)loaded style, and swaps the style
 * when the theme changes while the map stays mounted. `onStyleReady` puts back what a style swap drops (the route).
 */
export function followAppTheme(map: mapboxgl.Map, initial: MapTheme, onStyleReady?: () => void): () => void {
    let theme = initial;
    const paint = () => {
        applyMapPalette(map, theme);
        onStyleReady?.();
    };
    map.on('style.load', paint);
    const observer = new MutationObserver(() => {
        const next = currentMapTheme();
        if (next === theme) return;
        theme = next;
        map.setStyle(mapStyleUrl(next), { diff: false } as any);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => {
        observer.disconnect();
        map.off('style.load', paint);
    };
}
