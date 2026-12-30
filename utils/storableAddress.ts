import { getMapboxToken } from './browserCredentials';

/**
 * The street address of a point that is going to be stored: on a Ping, or with the saved car.
 * Mapbox lets an address be stored only when it was asked for with `permanent=true`. Every other lookup in
 * the app is for showing on the screen and must not be stored. No answer gives '': the screens then name the
 * place without an address.
 */
export async function storableAddress(lng: number, lat: number): Promise<string> {
  try {
    const response = await fetch(
      `https://api.mapbox.com/search/geocode/v6/reverse?longitude=${lng}&latitude=${lat}` +
      `&types=address&limit=1&permanent=true&access_token=${getMapboxToken()}`,
    );
    if (!response.ok) return '';
    const name = (await response.json())?.features?.[0]?.properties?.name;
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}
