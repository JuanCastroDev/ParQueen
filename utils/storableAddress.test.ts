import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STORABLE_ADDRESS_WAIT_MS, storableAddress } from './storableAddress';

vi.mock('./browserCredentials', () => ({ getMapboxToken: () => 'pk.test' }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const answer = (body: unknown, ok = true) => {
  const fetch = vi.fn().mockResolvedValue({ ok, json: async () => body });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

describe('an address that is stored', () => {
  it('is asked for with the lookup Mapbox allows storing', async () => {
    const fetch = answer({ features: [{ properties: { name: '120 East 13th Street' } }] });
    expect(await storableAddress(-73.99, 40.73)).toBe('120 East 13th Street');
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.pathname).toBe('/search/geocode/v6/reverse');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      longitude: '-73.99', latitude: '40.73', types: 'address', limit: '1', permanent: 'true', access_token: 'pk.test',
    });
  });

  // A handoff's record, the saved car and the next Ping are one point.
  it('is not asked for again right after an answer for the same point, but is after no answer or another point', async () => {
    const fetch = answer({ features: [{ properties: { name: '7 Avenue A' } }] });
    expect([await storableAddress(-73.98, 40.72), await storableAddress(-73.98, 40.72)]).toEqual(['7 Avenue A', '7 Avenue A']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await storableAddress(-73.98, 40.7201)).toBe('7 Avenue A');
    expect(fetch).toHaveBeenCalledTimes(2);
    // Only the latest answer is kept, so nobody may promise one lookup for each handoff.
    await storableAddress(-73.98, 40.72);
    expect(fetch).toHaveBeenCalledTimes(3);
    await Promise.all([storableAddress(-73.96, 40.7), storableAddress(-73.96, 40.7)]);
    expect(fetch).toHaveBeenCalledTimes(5);

    answer({ features: [] });
    expect(await storableAddress(-73.97, 40.71)).toBe('');
    answer({ features: [{ properties: { name: '9 Avenue B' } }] });
    expect(await storableAddress(-73.97, 40.71)).toBe('9 Avenue B');
  });

  it('is empty when Mapbox refuses, knows no address or cannot be reached', async () => {
    answer({ message: 'no card on file' }, false);
    expect(await storableAddress(0, 0)).toBe('');
    answer({ features: [] });
    expect(await storableAddress(0, 0)).toBe('');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    expect(await storableAddress(0, 0)).toBe('');
  });

  // Sharing a Ping waits for it, also "Leaving now".
  it('is empty when no answer comes in time', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
    })));
    const address = storableAddress(0, 0);
    await vi.advanceTimersByTimeAsync(STORABLE_ADDRESS_WAIT_MS);
    expect(await address).toBe('');
  });

  it('is what every Ping and the saved car use', () => {
    const view = readFileSync(resolve(__dirname, '../views/StreetParkingView.tsx'), 'utf8');
    expect(view.match(/address: await storableAddress\(/g)).toHaveLength(3);
    expect(view).not.toMatch(/address: await (?!storableAddress\()/);
    // The parked car: every place that publishes asks for the address that may be stored (one per flow), and the
    // reminder timer keeps no other. savedSpot.address is only put on the screen.
    expect(view.match(/await savedSpotAddress\(savedSpot\)/g)).toHaveLength(3);
    expect(view).toContain('startTimer(minutes, storableSavedAddress(savedSpot),');
    expect(view.match(/savedSpot\??\.address/g)).toHaveLength(view.match(/address=\{savedSpot\??\.address/g)!.length);
  });

  // The record of a handoff that worked, of one that did not, and the next Ping. The address of the other
  // driver's Ping is only put on the screen.
  it('is what a handoff stores', () => {
    const flow = readFileSync(resolve(__dirname, '../views/street-parking/useInterestFlow.ts'), 'utf8');
    expect(flow.match(/address: await storableAddress\(spotSnap\.lng, spotSnap\.lat\)/g)).toHaveLength(3);
    expect(flow.match(/spotSnap\.address/g)).toHaveLength(1);
    expect(flow).toContain("setHandoffSpotCoords({ lat: spotSnap.lat, lng: spotSnap.lng, address: spotSnap.address || '' });");
  });
});
