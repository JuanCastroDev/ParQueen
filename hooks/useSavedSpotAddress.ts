import { useCallback, useEffect } from 'react';
import { storableSavedAddress, type SavedSpot } from '../utils/savedSpot';
import { storableAddress } from '../utils/storableAddress';
import type { SavedSpotSession } from './useSavedSpotSession';

// Module memory only: the map is mounted again and again, and every lookup costs money.
/** The lookup under way for a parking session, shared by everybody who needs its address. */
const lookups = new Map<string, Promise<string>>();
/** Sessions whose missing address was already asked for in this app session. */
const asked = new Set<string>();

/**
 * Gives a parking session an address that may be stored. One saved by an earlier version, or taken over from
 * another driver's Ping, is looked up again from the parked coordinates; until that worked it is only shown.
 *
 * The returned function answers with the address to store or publish, or '' when there is none. It never
 * changes the place, the session or its Ping.
 */
export function useSavedSpotAddress(session: SavedSpotSession): (spot: SavedSpot) => Promise<string> {
  const { current, update, savedSpot } = session;

  const addressFor = useCallback((spot: SavedSpot): Promise<string> => {
    const latest = current();
    const known = storableSavedAddress(latest?.sessionId === spot.sessionId ? latest : spot);
    if (known) return Promise.resolve(known);
    const running = lookups.get(spot.sessionId);
    if (running) return running;
    const lookup = storableAddress(spot.lng, spot.lat).then(address => {
      lookups.delete(spot.sessionId);
      // Keyed to the session and its account: one that ended meanwhile is not touched.
      if (address) update(spot.sessionId, now => ({ ...now, address, addressSource: 'permanent' }));
      return address;
    });
    lookups.set(spot.sessionId, lookup);
    return lookup;
  }, [current, update]);

  const sessionId = savedSpot?.sessionId;
  useEffect(() => {
    const spot = current();
    if (!spot || storableSavedAddress(spot) || asked.has(spot.sessionId)) return;
    asked.add(spot.sessionId);
    void addressFor(spot);
  }, [sessionId, current, addressFor]);

  return addressFor;
}
