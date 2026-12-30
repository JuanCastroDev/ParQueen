import type { FinderCancelOutcome } from '../finderCancelSpot';
import { PingCreateRejected } from '../pingCreateBounds';
import { cancelErrorCopyKey, cancelOutcomeCopyKey, pingWasRemoved } from './pingCancelOutcome';
import { pingSharePhase, type OwnPing, type OwnPingRead } from './linkedPing';

/**
 * Change time without losing the Ping.
 *
 * Unclaimed: the old Ping is deleted and the new one created in one commit, so a
 * failure leaves the old Ping exactly as it was (firestore.rules.ping-delete.test.ts).
 * Claimed: the client may not delete a claimed Ping, so its claim has to be cancelled
 * by the server first. That is a second step: it runs only when the driver has seen
 * and accepted the claimed warning, only for the exact claim they saw, and only after
 * everything that could refuse the new Ping (place, times, quota) was checked. It
 * cannot be made atomic from the client.
 */
export interface ReplaceLinkedPingDeps {
  /** The Ping the sheet was showing when the driver saved. null when it is gone. */
  shown: OwnPing | null;
  /** Fresh server read. */
  read: () => Promise<OwnPingRead>;
  /** Rejects with PingCreateRejected when the new Ping would be refused. */
  assertCreateAllowed: () => Promise<void>;
  cancelShown: (shown: OwnPing) => Promise<FinderCancelOutcome>;
  /** Creates the new Ping, deleting oldPingId in the same commit when given. */
  create: (oldPingId: string | null) => Promise<string>;
  /** The claimed Ping is gone for good. Called before the create is attempted. */
  onRemoved: () => void;
  now?: () => number;
}

export type ReplaceLinkedPingOutcome =
  | { kind: 'replaced'; pingId: string }
  /** A driver claimed it (or the claim changed) since the sheet was shown. Nothing changed. */
  | { kind: 'claim_changed' }
  | { kind: 'rejected'; error: PingCreateRejected }
  | { kind: 'cancel_refused'; outcome: FinderCancelOutcome }
  | { kind: 'cancel_failed'; error: unknown }
  /** Nothing was committed; the current Ping is unchanged. */
  | { kind: 'failed'; error: unknown }
  /** The connection dropped, so whether it was committed is not known. */
  | { kind: 'unconfirmed'; error: unknown }
  /** The claim was cancelled but the new Ping was not created. */
  | { kind: 'removed_not_replaced'; error: unknown };

const code = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? '');
const unconfirmed = (error: unknown) => /unavailable|deadline-exceeded|network|cancelled|unknown/.test(code(error));

const claimIdentity = (ping: OwnPing) => [
  ping.interestedUserId ?? null, ping.claimGenerationId ?? null,
].join('|');

export async function replaceLinkedPing(deps: ReplaceLinkedPingDeps): Promise<ReplaceLinkedPingOutcome> {
  const now = deps.now ?? Date.now;
  const failed = (error: unknown): ReplaceLinkedPingOutcome => {
    if (error instanceof PingCreateRejected) return { kind: 'rejected', error };
    return unconfirmed(error) ? { kind: 'unconfirmed', error } : { kind: 'failed', error };
  };

  let current: OwnPingRead;
  try {
    current = await deps.read();
  } catch (error) {
    return { kind: 'failed', error }; // nothing was sent yet
  }
  const shownClaimed = !!deps.shown && pingSharePhase(deps.shown, now()) === 'claimed';
  // Outside the owner's newest Pings: fall back to what the sheet was showing. Rules still decide.
  const ping = current.kind === 'found' ? current.ping : current.kind === 'unknown' ? deps.shown : null;
  const claimed = !!ping && pingSharePhase(ping, now()) === 'claimed';

  if (claimed) {
    if (!shownClaimed || claimIdentity(ping!) !== claimIdentity(deps.shown!)) return { kind: 'claim_changed' };
    try {
      await deps.assertCreateAllowed();
    } catch (error) {
      return error instanceof PingCreateRejected ? { kind: 'rejected', error } : { kind: 'failed', error };
    }
    let outcome: FinderCancelOutcome;
    try {
      outcome = await deps.cancelShown(deps.shown!);
    } catch (error) {
      return { kind: 'cancel_failed', error };
    }
    if (!pingWasRemoved(outcome)) {
      return outcome === 'stale' ? { kind: 'claim_changed' } : { kind: 'cancel_refused', outcome };
    }
    deps.onRemoved();
    try {
      return { kind: 'replaced', pingId: await deps.create(null) };
    } catch (error) {
      return { kind: 'removed_not_replaced', error };
    }
  }

  // An occupied Ping is a finished handoff: it is history, not something to delete.
  const oldPingId = ping && ping.status === 'available' ? ping.id : null;
  try {
    return { kind: 'replaced', pingId: await deps.create(oldPingId) };
  } catch (error) {
    if (code(error).includes('permission-denied') && oldPingId) {
      const after = await deps.read().catch(() => null);
      if (after?.kind === 'found' && pingSharePhase(after.ping, now()) === 'claimed') return { kind: 'claim_changed' };
    }
    return failed(error);
  }
}

/** The message for a change that did not save. */
export function replaceProblemCopy(
  outcome: Exclude<ReplaceLinkedPingOutcome, { kind: 'replaced' }>,
): { key: string; params?: Record<string, number> } {
  switch (outcome.kind) {
    case 'claim_changed': return { key: 'ping_flow.change_claimed_now' };
    case 'rejected':
      if (outcome.error.reason === 'rate') return { key: 'ping_errors.rate_limit', params: { min: outcome.error.minutesLeft ?? 1 } };
      if (outcome.error.reason === 'horizon') return { key: 'ping_errors.horizon' };
      return { key: outcome.error.reason === 'area' ? 'ping_errors.area' : 'ping_flow.change_failed' };
    case 'cancel_refused': return { key: cancelOutcomeCopyKey(outcome.outcome) ?? 'ping_flow.cancel_failed' };
    case 'cancel_failed': return { key: cancelErrorCopyKey(outcome.error) };
    case 'failed': return { key: 'ping_flow.change_failed' };
    case 'unconfirmed': return { key: 'ping_flow.change_unknown' };
    case 'removed_not_replaced': return { key: 'ping_flow.change_removed' };
  }
}
