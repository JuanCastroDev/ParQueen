import { getMapboxToken } from './browserCredentials';

/** A Ping is shared without an address rather than late. */
export const STORABLE_ADDRESS_WAIT_MS = 6000;

/**
 * The street address of a point that is going to be stored: on a Ping, or with the saved car.
 * Mapbox lets an address be stored only when it was asked for with `permanent=true`. Every other lookup in
 * the app is for showing on the screen and must not be stored. No answer gives '': the screens then name the
 * place without an address.
 */
export async function storableAddress(lng: number, lat: number): Promise<string> {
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
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  } finally {
    clearTimeout(limit);
  }
}
