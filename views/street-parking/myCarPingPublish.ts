import type { SavedSpotChange } from '../../hooks/useSavedSpotSession';

export interface MyCarPingPublishDeps {
  sessionId: string;
  /** The deterministic id `mycar_<uid>_<sessionId>` (`myCarPingId`). */
  pingId: string;
  /** Gate 2: whether the Ping already exists. A rejection is treated as unknown. */
  pingExists: () => Promise<boolean>;
  linkPing: (sessionId: string, pingId: string) => SavedSpotChange;
  unlinkPing: (sessionId: string, pingId: string) => SavedSpotChange;
  /** Synchronous mirror used by the marker filter while the create is in flight. */
  setPendingLink: (pingId: string | null) => void;
  getPendingLink: () => string | null;
  create: () => Promise<void>;
}

export type MyCarPingPublishOutcome =
  /** The Ping already existed (an earlier attempt landed); nothing new was created. */
  | { kind: 'already_shared' }
  | { kind: 'shared' }
  /** The session ended, expired or changed account before the create; nothing was published. */
  | { kind: 'session_ended' }
  /** The link could not be stored, so nothing was published. */
  | { kind: 'not_saved' }
  /** The create failed; only this attempt's link was removed. */
  | { kind: 'failed'; error: unknown };

const linked = (change: SavedSpotChange) => change === 'persisted' || change === 'memory_only';

/**
 * Publishes the My Car Ping after Gate 1 (an existing link) and the rate limit
 * have passed. The Ping id is deterministic, so a retry finds an earlier Ping
 * (Gate 2) instead of creating a second one. The link is recorded on the stored
 * session before the create, and nothing is published for a session that ended
 * or changed account while this was in flight.
 */
export async function publishMyCarPing(deps: MyCarPingPublishDeps): Promise<MyCarPingPublishOutcome> {
  const { sessionId, pingId } = deps;

  let exists = false;
  try { exists = await deps.pingExists(); } catch { /* unknown: the deterministic id still prevents a duplicate */ }

  if (exists) {
    const change = deps.linkPing(sessionId, pingId);
    if (change === 'gone') return { kind: 'session_ended' };
    if (linked(change)) deps.setPendingLink(pingId);
    return { kind: 'already_shared' };
  }

  const change = deps.linkPing(sessionId, pingId);
  if (change === 'gone') return { kind: 'session_ended' };
  if (!linked(change)) return { kind: 'not_saved' };
  // Set synchronously before the create: the Firestore listener can fire as the
  // commit lands, before React re-renders with the new link.
  deps.setPendingLink(pingId);

  try {
    await deps.create();
    return { kind: 'shared' };
  } catch (error) {
    // Revert only this attempt's link. Newer session fields are kept, and an
    // ended or replaced session is not touched.
    if (deps.getPendingLink() === pingId) deps.setPendingLink(null);
    deps.unlinkPing(sessionId, pingId);
    return { kind: 'failed', error };
  }
}
