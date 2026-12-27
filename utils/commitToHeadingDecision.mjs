// ES module: the only implementation. Browser/Vite and vitest import this file
// (extensionless imports resolve to .mjs). Node require() callers use the thin
// commitToHeadingDecision.cjs wrapper. Types: commitToHeadingDecision.d.ts.

/**
 * Shared decision for committed → heading.
 * The client transaction and the scheduler-race tests both use this so a
 * released Ping cannot be turned back into a heading claim.
 *
 * @returns {'commit' | 'already_heading' | 'rejected'}
 */
export function decideCommitToHeading(spot, uid) {
  if (!spot || typeof uid !== 'string' || uid.length === 0) return 'rejected';
  const isThisClaimer = spot.status === 'interested' && spot.interestedUserId === uid;
  if (!isThisClaimer) return 'rejected';
  if (spot.claimState === 'heading') return 'already_heading';
  if (spot.claimState === 'committed') return 'commit';
  return 'rejected';
}

/**
 * Fields Arm 2b already allows the claimer to change. Does not touch
 * status, interestedUserId, claimStartedAt, or the active-claim lock.
 * interestExpiresAt is a Firestore Timestamp built by the caller.
 */
export function buildHeadingUpdate(etaMinutes, interestExpiresAt) {
  return {
    claimState: 'heading',
    ownerLeavingNow: null,
    ownerLeavingNowAt: null,
    etaMinutes,
    interestExpiresAt,
    claimReminderAt: null,
    claimReminderSentAt: null,
    claimAutoReleaseAt: null,
  };
}

/** How long a scheduled hold lasts after the owner leaves (or says they are leaving now). */
export const SCHEDULED_HOLD_GRACE_MS = 10 * 60_000;

/** Millis of a Firestore Timestamp, a number, or null when there is none. */
export function timestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = value?.toMillis?.();
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
}

/**
 * P1: heading early never shortens the promised hold. The new deadline is the
 * later of the drive window and the scheduled auto-release, and is never past
 * the Ping's own expiry. Null when the Ping has already expired.
 */
export function headingDeadlineMs(spot, nowMs, claimMinutes) {
  const expiresAtMs = timestampMs(spot?.expiresAt);
  if (expiresAtMs !== null && expiresAtMs <= nowMs) return null;
  const windowEnd = nowMs + claimMinutes * 60_000;
  const promised = timestampMs(spot?.claimAutoReleaseAt);
  const deadline = promised === null ? windowEnd : Math.max(windowEnd, promised);
  return expiresAtMs === null ? deadline : Math.min(deadline, expiresAtMs);
}

/**
 * Shared decision for the owner's "Leave now" on a claimed scheduled Ping.
 * 'leave' writes the new hold; 'already_heading' keeps the driver's current
 * deadline untouched; 'rejected' means the claim ended or changed hands.
 *
 * @returns {'leave' | 'already_heading' | 'rejected'}
 */
export function decideOwnerLeaveNow(spot, ownerUid, claim = {}) {
  if (!spot || typeof ownerUid !== 'string' || ownerUid.length === 0) return 'rejected';
  if (spot.finderId !== ownerUid || spot.status !== 'interested' || !spot.interestedUserId) return 'rejected';
  if (claim.claimerUid && spot.interestedUserId !== claim.claimerUid) return 'rejected';
  if (claim.claimGenerationId && spot.claimGenerationId !== claim.claimGenerationId) return 'rejected';
  if (spot.claimState === 'heading') return 'already_heading';
  return spot.claimState === 'committed' ? 'leave' : 'rejected';
}

/** New auto-release after "Leave now": ten minutes from the tap, never past the Ping's expiry. */
export function ownerLeaveReleaseMs(spot, nowMs) {
  const release = nowMs + SCHEDULED_HOLD_GRACE_MS;
  const expiresAtMs = timestampMs(spot?.expiresAt);
  return expiresAtMs === null ? release : Math.min(release, expiresAtMs);
}
