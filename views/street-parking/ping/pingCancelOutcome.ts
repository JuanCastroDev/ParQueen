import { finderCancelSpot, type FinderCancelOutcome } from '../finderCancelSpot';
import { readOwnPing } from './linkedPing';

/** The Ping fields a confirmation showed. finderCancelSpot refuses anything that changed since. */
export function confirmedPing(ping: Record<string, any>, uid: string): Record<string, unknown> {
  const raw = ping.rawSpot ?? {};
  const pick = (key: string) => ping[key] ?? raw[key] ?? null;
  return {
    finderId: uid,
    status: ping.status,
    interestedUserId: pick('interestedUserId'),
    claimState: pick('claimState'),
    claimGenerationId: pick('claimGenerationId'),
    claimStartedAt: pick('claimStartedAt'),
    pingMode: pick('pingMode'),
    reportedAt: pick('reportedAt'),
    expiresAt: pick('expiresAt'),
  };
}

const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? '');

/**
 * Cancels the Ping the driver confirmed. A Ping that is already gone cannot be read
 * back by id (the read is refused), so that refusal is resolved with the owner's list.
 */
export async function cancelOwnPing(input: {
  db: any; uid: string; pingId: string; confirmed: Record<string, unknown>;
}): Promise<FinderCancelOutcome> {
  try {
    return await finderCancelSpot({
      db: input.db, spotId: input.pingId, finderId: input.uid, confirmedSpot: input.confirmed,
    });
  } catch (error) {
    if (codeOf(error).includes('permission-denied')) {
      const read = await readOwnPing(input.db, input.uid, input.pingId).catch(() => null);
      if (read?.kind === 'missing') return 'already_deleted';
    }
    throw error;
  }
}

export const pingWasRemoved = (outcome: FinderCancelOutcome) => outcome === 'deleted' || outcome === 'already_deleted';

/** What to tell the driver when the Ping was not removed. null only when it is gone. */
export function cancelOutcomeCopyKey(outcome: FinderCancelOutcome): string | null {
  switch (outcome) {
    case 'deleted':
    case 'already_deleted': return null;
    case 'stale': return 'ping_flow.cancel_stale';
    case 'not_owner': return 'ping_flow.cancel_not_owner';
    case 'unproven_identity': return 'ping_flow.cancel_unproven';
    default: return 'ping_flow.cancel_failed';
  }
}

export function cancelErrorCopyKey(error: unknown): string {
  const code = codeOf(error);
  if (code.includes('app-check')) return 'ping_flow.cancel_verification';
  if (code.includes('resource-exhausted')) return 'ping_flow.cancel_busy';
  if (code.includes('not-found') || code.includes('unimplemented') || code.includes('internal')) return 'ping_flow.cancel_service';
  if (code.includes('permission-denied') || code.includes('unauthenticated')) return 'ping_flow.cancel_permission';
  if (code.includes('unavailable') || code.includes('deadline-exceeded') || code.includes('network')) return 'ping_flow.cancel_network';
  return 'ping_flow.cancel_failed';
}
