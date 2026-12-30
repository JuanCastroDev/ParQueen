import { getMapboxToken } from './browserCredentials';

/** A Ping is shared without an address rather than late. */
export const STORABLE_ADDRESS_WAIT_MS = 6000;

// One handoff stores the same point up to three times: its record, the saved car, the next Ping. Each lookup costs.
// Only the latest answer is kept, so this saves most repeats, not all: the same point is asked for again after no
// answer, after another point in between, after a restart, and by two lookups at the same time.
let latest: { point: string; address: string } | null = null;

/**
 * The street address of a point that is going to be stored: on a Ping, with the saved car, or in the record of
 * a handoff.
 * Mapbox lets an address be stored only when it was asked for with `permanent=true`. Every other lookup in
 * the app is for showing on the screen and must not be stored. No answer gives '': the screens then name the
 * place without an address.
 */
export async function storableAddress(lng: number, lat: number): Promise<string> {
  const point = `${lng},${lat}`;
  if (latest?.point === point) return latest.address;
  const controller = new AbortController();
  const limit = setTimeout(() => controller.abort(), STORABLE_ADDRESS_WAIT_MS);
  try {
    const response = await fetch(
      `https://api.mapbox.com/search/geocode/v6/reverse?longitude=${lng}&latitude=${lat}` +
      `&types=address&limit=1&permanent=true&access_token=${getMapboxToken()}`,
      { signal: controller.signal },
    );
    if (!response.ok) return '';
    const name = (await response.json())?.features?.[0]?.properties?.name;
    if (typeof name !== 'string' || !name) return '';
    latest = { point, address: name };
    return name;
  } catch {
    return '';
  } finally {
    clearTimeout(limit);
  }
}
