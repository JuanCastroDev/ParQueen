/**
 * P3: hand the destination to a maps app that exists on this phone. The claim is
 * untouched. Apple Maps is never offered on Android. iOS offers Apple Maps only:
 * telling whether Google Maps is installed needs a native plugin the app does not
 * ship. Every choice is a link the system can still open in a browser.
 */
export type MapsPlatform = 'ios' | 'android' | 'web';

export interface MapsChoice {
  id: 'apple' | 'google' | 'other';
  url: string;
}

export function mapsChoices(platform: MapsPlatform, userAgent: string, lat: number, lng: number): MapsChoice[] {
  const at = `${lat},${lng}`;
  const apple: MapsChoice = { id: 'apple', url: `https://maps.apple.com/?daddr=${at}&dirflg=d` };
  const google: MapsChoice = { id: 'google', url: `https://www.google.com/maps/dir/?api=1&destination=${at}&travelmode=driving` };
  if (platform === 'ios') return [apple];
  if (platform === 'android') return [google, { id: 'other', url: `geo:${at}?q=${at}` }];
  return /iPhone|iPad|Macintosh/.test(userAgent) ? [apple, google] : [google];
}
