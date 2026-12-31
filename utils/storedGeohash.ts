import { doc, runTransaction, serverTimestamp, setDoc } from 'firebase/firestore';
import { auth, db } from '../firebaseConfig';
import { forgetLocationOff, locationOffSince, rememberLocationOff } from './locationAccess';
import { storedGeohashWasCut } from './userLocationGeohash';

/** The account and decision that were already dealt with in this app session. */
let settled: string | null = null;

/** Stores the area of the signed-in person for nearby alerts. */
export async function writeStoredGeohash(uid: string, geohash: string): Promise<void> {
  await setDoc(doc(db, 'userLocations', uid), {
    lastGeohash: geohash,
    lastGeohashUpdatedAt: serverTimestamp(),
  }, { merge: true });
  if (locationOffSince() === null) return;
  // Location was turned off while this was on its way. It landed after that decision, but it is not a newer
  // location of another phone: the decision counts from now, so that this goes too.
  forgetLocationOff();
  rememberLocationOff();
  settled = null;
  await cutStoredGeohash(uid);
}

/**
 * Location is off on this phone, so the stored area goes. The rules let nobody delete the record, so the code is cut
 * to its first letter, which only says which part of the continent, and which no nearby alert can match.
 *
 * It happens once per account and decision, only for the signed-in person, only while location is still off, and
 * never to an area that was stored after the decision: that one comes from another phone with location on.
 * 'failed' is tried again at the next start or return to the app.
 */
export async function cutStoredGeohash(uid: string): Promise<'cut' | 'nothing' | 'newer' | 'stopped' | 'failed'> {
  const since = locationOffSince();
  if (since === null) return 'stopped';
  const decision = `${uid}:${since}`;
  if (settled === decision) return 'nothing';
  const stillValid = () => locationOffSince() === since && auth.currentUser?.uid === uid;
  try {
    const result = await runTransaction(db, async tx => {
      const ref = doc(db, 'userLocations', uid);
      const stored = (await tx.get(ref)).data();
      if (!stillValid()) return 'stopped' as const;
      const code: unknown = stored?.lastGeohash;
      if (typeof code !== 'string' || code.length <= 1) return 'nothing' as const;
      const storedAt = stored?.lastGeohashUpdatedAt?.toMillis?.() ?? 0;
      // A server time ahead of this phone's clock only shows that the clock is slow.
      if (storedAt > since && storedAt <= Date.now()) return 'newer' as const;
      tx.set(ref, { lastGeohash: code.slice(0, 1), lastGeohashUpdatedAt: serverTimestamp() }, { merge: true });
      return 'cut' as const;
    });
    if (result === 'cut') storedGeohashWasCut();
    if (result !== 'stopped') settled = decision;
    return result;
  } catch (e) {
    console.warn('Failed to clear lastGeohash:', (e as { code?: string })?.code ?? 'unknown');
    return 'failed';
  }
}
