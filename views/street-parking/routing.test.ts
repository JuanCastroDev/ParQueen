import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('mapbox-gl', () => ({ default: { LngLatBounds: class { extend() {} } } }));
vi.mock('../../utils/browserCredentials', () => ({ getMapboxToken: () => 'test-token' }));

import { ROUTE_REFRESH_MIN_MS, clearRoute, drawRoute, refreshRoute, restoreRoute } from './routing';

const fakeMap = () => {
  const sources = new Map<string, any>();
  const layers = new Set<string>();
  return {
    isStyleLoaded: () => true,
    getSource: (id: string) => sources.get(id),
    addSource: vi.fn((id: string) => { sources.set(id, { setData: vi.fn() }); }),
    removeSource: (id: string) => { sources.delete(id); },
    getLayer: (id: string) => (layers.has(id) ? {} : undefined),
    addLayer: vi.fn((layer: { id: string }) => { layers.add(layer.id); }),
    removeLayer: (id: string) => { layers.delete(id); },
    fitBounds: vi.fn(),
    reload: () => { sources.clear(); layers.clear(); },
  };
};
const answer = { json: async () => ({ routes: [{ geometry: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } }] }) };
const urls = () => vi.mocked(fetch).mock.calls.map(call => String(call[0]));

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', vi.fn(async () => answer)); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('routing', () => {
  it('drives to a Ping by default and keeps a walking profile across refreshes', async () => {
    const map = fakeMap() as any;
    await drawRoute(map, [0, 0], [1, 1]);
    await drawRoute(map, [0, 0], [2, 2], { profile: 'walking' });
    vi.advanceTimersByTime(ROUTE_REFRESH_MIN_MS);
    refreshRoute(map, [0.01, 0], [2, 2]);
    expect(urls().map(url => url.match(/mapbox\/(\w+)\//)![1])).toEqual(['driving', 'walking', 'walking']);
  });

  it('does not request again until enough time has passed and the driver has really moved', async () => {
    const map = fakeMap() as any;
    await drawRoute(map, [0, 0], [1, 1]);
    refreshRoute(map, [0.01, 0], [1, 1]);
    vi.advanceTimersByTime(ROUTE_REFRESH_MIN_MS);
    refreshRoute(map, [0.00001, 0], [1, 1]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that arrives after the route was cleared', async () => {
    const map = fakeMap() as any;
    const pending = drawRoute(map, [0, 0], [1, 1]);
    clearRoute(map);
    await pending;
    expect(map.addSource).not.toHaveBeenCalled();
  });

  it('restores the line after a style reload without a new request', async () => {
    const map = fakeMap();
    await drawRoute(map as any, [0, 0], [1, 1]);
    map.reload();
    restoreRoute(map as any);
    expect(map.getLayer('route')).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
