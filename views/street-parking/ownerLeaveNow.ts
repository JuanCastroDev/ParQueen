import { addDoc, collection, doc, runTransaction, serverTimestamp, Timestamp } from 'firebase/firestore';
import { decideOwnerLeaveNow, ownerLeaveReleaseMs, type OwnerLeaveNowDecision } from '../../utils/commitToHeadingDecision';

export type OwnerLeaveNowResult = 'left' | Exclude<OwnerLeaveNowDecision, 'leave'>;

export interface OwnerLeaveNowParams {
  spotId: string;
  ownerUid: string;
  /** The claim the owner was looking at. A different claim is refused. */
  claimerUid?: string | null;
  claimGenerationId?: string | null;
  nowMs?: number;
}

/**
 * The owner of a claimed scheduled Ping is leaving now. Re-reads the claim in
 * the transaction and only touches the three fields the owner may change
 * (Rules Arm 6b), so it can neither revive a released claim nor shorten the
 * hold of a driver who is already on the way.
 */
export async function ownerLeaveNow(
  db: any,
  { spotId, ownerUid, claimerUid, claimGenerationId, nowMs }: OwnerLeaveNowParams,
): Promise<OwnerLeaveNowResult> {
  const spotRef = doc(db, 'spots', spotId);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(spotRef);
    if (!snap.exists()) return 'rejected';
    const spot = snap.data() as Record<string, any>;
    const decision = decideOwnerLeaveNow(spot, ownerUid, { claimerUid, claimGenerationId });
    if (decision !== 'leave') return decision;
    tx.update(spotRef, {
      ownerLeavingNow: true,
      ownerLeavingNowAt: serverTimestamp(),
      claimAutoReleaseAt: Timestamp.fromMillis(ownerLeaveReleaseMs(spot, nowMs ?? Date.now())),
    });
    return 'left';
  });
}

/** Tells the claiming driver. The Ping is already updated, so a lost notice is reported, not thrown. */
export async function notifyOwnerLeaving(db: any, input: {
  spotId: string;
  senderId: string;
  senderName?: string | null;
  targetUserId: string;
  onLost: (error: unknown) => void;
}): Promise<void> {
  await addDoc(collection(db, 'spotNotifications'), {
    spotId: input.spotId,
    senderId: input.senderId,
    targetUserId: input.targetUserId,
    type: 'owner_leaving_now',
    message: `${input.senderName || 'The driver'} is leaving now — time to head over`,
    // The server's time: the rules refuse a stamp later than theirs, so a phone whose clock
    // runs even slightly fast would lose the notice.
    createdAt: serverTimestamp(),
  }).catch(input.onLost);
}
