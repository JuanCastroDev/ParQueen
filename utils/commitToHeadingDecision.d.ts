export type CommitToHeadingDecision = 'commit' | 'already_heading' | 'rejected';

export function decideCommitToHeading(
  spot: {
    status?: string;
    interestedUserId?: string | null;
    claimState?: string | null;
  } | null | undefined,
  uid: string,
): CommitToHeadingDecision;

export function buildHeadingUpdate(
  etaMinutes: number,
  interestExpiresAt: unknown,
): {
  claimState: 'heading';
  ownerLeavingNow: null;
  ownerLeavingNowAt: null;
  etaMinutes: number;
  interestExpiresAt: unknown;
  claimReminderAt: null;
  claimReminderSentAt: null;
  claimAutoReleaseAt: null;
};

export const SCHEDULED_HOLD_GRACE_MS: number;

export function timestampMs(value: unknown): number | null;

export function headingDeadlineMs(
  spot: { expiresAt?: unknown; claimAutoReleaseAt?: unknown } | null | undefined,
  nowMs: number,
  claimMinutes: number,
): number | null;

export type OwnerLeaveNowDecision = 'leave' | 'already_heading' | 'rejected';

export function decideOwnerLeaveNow(
  spot: Record<string, any> | null | undefined,
  ownerUid: string,
  claim?: { claimerUid?: string | null; claimGenerationId?: string | null },
): OwnerLeaveNowDecision;

export function ownerLeaveReleaseMs(
  spot: { expiresAt?: unknown } | null | undefined,
  nowMs: number,
): number;
