import { useEffect, useRef } from 'react';
import { checkLocationPermission, type LocationPermissionSnapshot } from '../utils/geolocation';
import { resolveGeolocationPath } from '../utils/geolocationPlatform';
import {
  forgetLocationOff, locationOffSince, persistReconciledAccess, readPersistedAccess, reconcileLocationAccess,
  rememberLocationOff, type LocationAccess,
} from '../utils/locationAccess';
import { addNativeResumeListener } from '../utils/savedSpotLifecycle';
import { cutStoredGeohash } from '../utils/storedGeohash';

/** What this phone knows about location right now; differs as soon as the person decides something. */
const known = () => `${readPersistedAccess()}:${locationOffSince()}`;

/**
 * Takes over what the phone says about location. Only a clear answer counts: "not decided yet" and a check that
 * could not be made change nothing. Location switched off for the whole phone is a clear answer
 * (`locationServicesEnabled` is false only then), although it leaves the permission of the app as it is.
 */
function takeOver(snap: LocationPermissionSnapshot, onTakenBack: (access: LocationAccess) => void): void {
  if (snap.locationServicesEnabled === false) return rememberLocationOff();
  if (snap.status === 'granted') return forgetLocationOff();
  if (snap.status === 'denied') rememberLocationOff();
  if (readPersistedAccess() !== 'granted') return;
  const access = reconcileLocationAccess(snap.status, 'granted', resolveGeolocationPath());
  if (access === 'granted') return;
  persistReconciledAccess(access);
  onTakenBack(access);
}

/**
 * Turning location off takes the stored area of the signed-in person with it, whichever screen the app opens on.
 * Runs at the start, after signing in, when the choice in the app changes, and on every return to the app: a phone
 * does not close the app when location is turned off in its settings.
 */
export function useLocationOff(
  uid: string | null,
  access: LocationAccess,
  onTakenBack: (access: LocationAccess) => void,
): void {
  const onTakenBackRef = useRef(onTakenBack);
  onTakenBackRef.current = onTakenBack;

  useEffect(() => {
    if (!uid) return;
    let latest = 0;
    const settle = async () => {
      const turn = ++latest;
      const before = known();
      const snap = await checkLocationPermission().catch(() => null);
      if (turn !== latest) return;
      // An answer that arrives after the person decided something else says nothing any more.
      if (snap && known() === before) takeOver(snap, next => onTakenBackRef.current(next));
      await cutStoredGeohash(uid);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void settle(); };
    void settle();
    document.addEventListener('visibilitychange', onVisible);
    const removeResume = addNativeResumeListener(() => { void settle(); });
    return () => {
      latest = -1;
      document.removeEventListener('visibilitychange', onVisible);
      removeResume();
    };
  }, [uid, access]);
}
