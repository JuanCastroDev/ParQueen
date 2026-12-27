import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { NYC_CENTER, centreOnFirstFix } from './utils';

const mapAt = (lng: number, lat: number) => ({ getCenter: () => ({ lng, lat }), jumpTo: vi.fn() });
const driver: [number, number] = [-73.9855, 40.758];

describe('first location fix after the map opened on the citywide fallback', () => {
    it('moves a map that is still on the fallback centre to the driver', () => {
        const map = mapAt(...NYC_CENTER);
        centreOnFirstFix(map, driver);
        expect(map.jumpTo).toHaveBeenCalledWith({ center: driver });
    });

    it('leaves the camera alone once it has been moved', () => {
        const map = mapAt(-73.95, 40.69);
        centreOnFirstFix(map, driver);
        expect(map.jumpTo).not.toHaveBeenCalled();
    });

    it('is applied to the first fix only', () => {
        const view = readFileSync('views/StreetParkingView.tsx', 'utf8');
        expect(view).toContain('if (!hasFirstFix) centreOnFirstFix(mapRef.current, newLocation);');
        expect(view).toContain('hasFirstFix = true;');
    });
});
