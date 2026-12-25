/** What the server has confirmed about an account deletion (WP-66). */
export type DeletionStatus = 'not_started' | 'partial' | 'complete';
export type DeletionOutcome = 'complete' | 'partial' | 'not_started' | 'unknown';

const isStatus = (value: unknown): value is DeletionStatus => (
  value === 'not_started' || value === 'partial' || value === 'complete'
);

const asRecord = (value: unknown): Record<string, unknown> | null => (
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
);

/** The callable finished but the server says the deletion did not. */
export class DeletionIncompleteError extends Error {
  readonly details: { status: DeletionStatus };
  constructor(status: DeletionStatus) {
    super('account_deletion_incomplete');
    this.name = 'DeletionIncompleteError';
    this.details = { status };
  }
}

/**
 * Accepts the current server's `{success}` and its already-finished answer, and the new `{status, stepsDone}`.
 * A status other than complete is thrown, so nothing signs the driver out of an account that still exists.
 */
export function assertDeletionComplete(data: unknown): void {
  const status = asRecord(data)?.status;
  if (isStatus(status) && status !== 'complete') throw new DeletionIncompleteError(status);
}

/** Status carried by an error, or null when the server did not say. */
export function deletionStatusFromError(error: unknown): DeletionStatus | null {
  const status = asRecord(asRecord(error)?.details)?.status;
  return isStatus(status) ? status : null;
}

/** Reads the owner-readable job record, in its new shape or today's (`state` and `steps`). */
export function deletionStatusFromJob(job: unknown): DeletionOutcome {
  const record = asRecord(job);
  if (!record) return 'not_started';
  if (record.status === 'complete' || record.state === 'completed') return 'complete';
  // Still working: neither finished nor failed yet.
  if (record.state === 'running') return 'unknown';
  if (isStatus(record.status)) return record.status;
  const steps = asRecord(record.steps);
  const stepsDone = Array.isArray(record.stepsDone) ? record.stepsDone.length : 0;
  const done = stepsDone > 0 || (!!steps && Object.values(steps).some(step => step === 'done'));
  return done ? 'partial' : 'not_started';
}

/** Firebase Auth answers these when the account itself is gone. */
const ACCOUNT_GONE = new Set(['auth/user-not-found', 'auth/user-token-expired', 'auth/invalid-user-token']);

export interface DeletionCheckDependencies {
  /** Asks Auth whether the signed-in account still exists. */
  reloadAccount: () => Promise<void>;
  /** The job record from the server (never the cache), or null when there is none. */
  readJob: () => Promise<unknown | null>;
}

/** Finds out where a deletion stands after an answer was lost. Anything unproven is 'unknown'. */
export async function checkDeletionOutcome(deps: DeletionCheckDependencies): Promise<DeletionOutcome> {
  try {
    await deps.reloadAccount();
  } catch (error) {
    return ACCOUNT_GONE.has(String(asRecord(error)?.code)) ? 'complete' : 'unknown';
  }
  try {
    const outcome = deletionStatusFromJob(await deps.readJob());
    // The account still answers, so a finished job means Auth removal is still settling.
    return outcome;
  } catch {
    return 'unknown';
  }
}
