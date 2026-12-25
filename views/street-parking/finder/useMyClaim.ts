import { useCallback, useEffect, useRef, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { timestampToMillis } from '../../../utils/pingLifecycle';

/** The one live claim the signed-in driver holds, wherever they are in the app. */
export interface MyClaim {
  spotId: string;
  address: string;
  scheduled: boolean;
  finderId?: string | null;
  finderName: string | null;
  departureMs: number;
  startedMs: number;
  endsMs: number;
  lat: number;
  lng: number;
}

export interface MyClaimState {
  claim: MyClaim | null;
  /** The claim is only known from this phone's memory: no timer and no Open until the server answers. */
  checking: boolean;
  /** The live claim could not be read; the recovery check stands in. */
  failed: boolean;
  /** 'restored': it was already held when the app opened. 'maps': the driver left for directions. */
  returned: 'restored' | 'maps' | null;
  markOpened: () => void;
  markMaps: () => void;
}

const LIVE_STATES = [null, undefined, 'heading', 'committed'];

export function myClaimFrom(docs: ReadonlyArray<{ id: string; data: () => Record<string, any> }>, uid: string): MyClaim | null {
  for (const entry of docs) {
    const spot = entry.data();
    if (spot.interestedUserId !== uid || spot.finderId === uid || spot.status !== 'interested') continue;
    if (!LIVE_STATES.includes(spot.claimState)) continue;
    const scheduled = spot.claimState === 'committed';
    return {
      spotId: entry.id,
      address: typeof spot.address === 'string' ? spot.address.trim() : '',
      scheduled,
      finderId: typeof spot.finderId === 'string' ? spot.finderId : null,
      finderName: typeof spot.finderName === 'string' ? spot.finderName : null,
      departureMs: timestampToMillis(spot.reportedAt),
      startedMs: timestampToMillis(spot.claimStartedAt),
      endsMs: timestampToMillis(scheduled ? spot.claimAutoReleaseAt : spot.interestExpiresAt),
      lat: spot.lat,
      lng: spot.lng,
    };
  }
  return null;
}

/** A blocked pair's claim keeps its place and deadline, not the other driver's name. */
export function withoutHiddenFinder(claim: MyClaim, hiddenUsers: readonly string[]): MyClaim {
  return claim.finderId && hiddenUsers.includes(claim.finderId) ? { ...claim, finderName: null } : claim;
}

/** A claim known only from this phone's memory gets no pin until the server answers. */
export function withoutUnverifiedClaim<T extends { id: string }>(items: T[], state: MyClaimState | undefined): T[] {
  const unverified = state?.checking ? state.claim?.spotId : undefined;
  return unverified ? items.filter(item => item.id !== unverified) : items;
}

export function useMyClaim(db: any, uid: string | null | undefined): MyClaimState {
  const [state, setState] = useState<{ claim: MyClaim | null; checking: boolean }>({ claim: null, checking: false });
  const [returned, setReturned] = useState<MyClaimState['returned']>(null);
  // Only the first answer from the server can say the claim was already there.
  const answered = useRef(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setState({ claim: null, checking: false });
    setReturned(null);
    setFailed(false);
    answered.current = false;
    if (!db || !uid) return;
    const lost = (error: unknown) => {
      console.warn('Claim listener failed:', (error as { code?: string })?.code ?? 'unknown');
      setState({ claim: null, checking: false });
      setFailed(true);
    };
    // The bar is an addition to every screen: if it cannot listen, the app must still open.
    try {
      return onSnapshot(
        query(collection(db, 'spots'), where('interestedUserId', '==', uid), where('status', '==', 'interested')),
        { includeMetadataChanges: true },
        snapshot => {
          const claim = myClaimFrom(snapshot.docs, uid);
          const fromCache = !!snapshot.metadata?.fromCache;
          if (!fromCache && !answered.current) {
            answered.current = true;
            if (claim) setReturned('restored');
          }
          setState({ claim, checking: fromCache && !answered.current });
        },
        lost,
      );
    } catch (error) {
      lost(error);
      return;
    }
  }, [db, uid]);

  const markOpened = useCallback(() => setReturned(null), []);
  const markMaps = useCallback(() => setReturned('maps'), []);
  return { ...state, failed, returned: state.claim ? returned : null, markOpened, markMaps };
}
