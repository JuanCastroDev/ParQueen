/**
 * "Leaving now" says one thing once, so a second copy for the same claim is not shown again. Remembered for the
 * app session, because the map view remounts.
 */
const shownFor = new Map<string, number | undefined>();

/** `claim` is when the driver's claim started, when known: a new claim on the same Ping is told again. */
export function isRepeatLeavingNotice(key: string, claim: number | undefined): boolean {
  const seen = shownFor.get(key);
  const repeat = shownFor.has(key) && (seen === undefined || claim === undefined || seen === claim);
  shownFor.set(key, claim ?? seen);
  return repeat;
}
