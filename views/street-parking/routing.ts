import mapboxgl from 'mapbox-gl';
import { getMapboxToken } from '../../utils/browserCredentials';

/** Drivers drive to a Ping; they walk back to their own parked car. */
export type RouteProfile = 'driving' | 'walking';
type LngLat = [number, number];
interface RouteState {
    profile: RouteProfile;
    origin: LngLat;
    destination: LngLat;
    requestedAt: number;
    geometry: GeoJSON.Geometry | null;
}

/** The latest request per map. Identity doubles as the request token: a late answer for a cleared or replaced route is dropped. */
const routes = new WeakMap<mapboxgl.Map, RouteState>();
const ROUTE = 'route';

/** A moving driver gets a fresh route at most this often, and only after really moving. */
export const ROUTE_REFRESH_MIN_MS = 8_000;
export const ROUTE_REFRESH_MIN_METERS = 25;

const metersBetween = (a: LngLat, b: LngLat) => {
    const rad = Math.PI / 180;
    const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad);
    const y = (b[1] - a[1]) * rad;
    return Math.hypot(x, y) * 6_371_000;
};

const asFeature = (geometry: GeoJSON.Geometry): GeoJSON.Feature => ({ type: 'Feature', properties: {}, geometry });

function paintRoute(map: mapboxgl.Map, geometry: GeoJSON.Geometry) {
    const source = map.getSource(ROUTE) as mapboxgl.GeoJSONSource | undefined;
    if (source) {
        source.setData(asFeature(geometry));
        return;
    }
    map.addSource(ROUTE, { type: 'geojson', data: asFeature(geometry) });
    map.addLayer({
        id: ROUTE,
        type: 'line',
        source: ROUTE,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#3B82F6', 'line-width': 6, 'line-opacity': 0.85 },
    });
}

export const clearRoute = (map: mapboxgl.Map) => {
    routes.delete(map);
    if (map.getLayer(ROUTE)) map.removeLayer(ROUTE);
    if (map.getSource(ROUTE)) map.removeSource(ROUTE);
};

export const drawRoute = async (
    map: mapboxgl.Map,
    start: LngLat,
    end: LngLat,
    { profile = 'driving' }: { profile?: RouteProfile } = {},
) => {
    const ready = map.isStyleLoaded();
    const state: RouteState = {
        profile,
        origin: start,
        destination: end,
        // Not requested yet while the style loads: the next GPS report may retry at once, with this profile.
        requestedAt: ready ? Date.now() : 0,
        geometry: routes.get(map)?.geometry ?? null,
    };
    routes.set(map, state);
    if (!ready) return;
    const mapboxToken = getMapboxToken();

    try {
        const response = await fetch(
            `https://api.mapbox.com/directions/v5/mapbox/${profile}/${start[0]},${start[1]};${end[0]},${end[1]}?geometries=geojson&access_token=${mapboxToken}`
        );
        const data = await response.json();
        // Cleared (selection closed, claim ended) or replaced by a newer request while this one was in flight.
        if (routes.get(map) !== state) return;
        if (!data.routes || data.routes.length === 0) return;

        const geometry = data.routes[0].geometry;
        state.geometry = geometry;
        paintRoute(map, geometry);

        const coordinates = geometry.coordinates;
        if (coordinates.length > 0) {
            const bounds = new mapboxgl.LngLatBounds(coordinates[0], coordinates[0]);
            for (const coord of coordinates) bounds.extend(coord);
            map.fitBounds(bounds, {
                padding: { top: 80, bottom: 280, left: 50, right: 50 },
                // A route of a few metres (the driver is at the spot) must not zoom into a blank street.
                maxZoom: 17,
                duration: 1000
            });
        }
    } catch (error) {
        console.error("Error drawing route:", (error as Error)?.name ?? 'unknown');
    }
};

/**
 * Follows the driver along the current route. GPS reports about once a second; without this gate every
 * report was a Directions request. Keeps the profile the route was first drawn with.
 */
export const refreshRoute = (map: mapboxgl.Map, start: LngLat, end: LngLat) => {
    const current = routes.get(map);
    if (current && current.destination[0] === end[0] && current.destination[1] === end[1]) {
        if (Date.now() - current.requestedAt < ROUTE_REFRESH_MIN_MS) return;
        if (current.geometry && metersBetween(current.origin, start) < ROUTE_REFRESH_MIN_METERS) return;
    }
    void drawRoute(map, start, end, { profile: current?.profile });
};

/** A style reload (theme switch) drops every added source; put the line back without a new request. */
export const restoreRoute = (map: mapboxgl.Map) => {
    const geometry = routes.get(map)?.geometry;
    if (geometry) paintRoute(map, geometry);
};
