import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  claimUnverifiedSavedSpot,
  clearSavedSpot,
  discardUnverifiedSavedSpot,
  isSavedSpotExpired,
  readSavedSpot,
  toPersistedSavedSpot,
  unverifiedSavedSpotIdentity,
  updateSavedSpot,
  withLinkedPing,
  withoutLinkedPing,
  writeSavedSpot,
  type SavedSpot,
} from '../utils/savedSpot';
import { watchSavedSpotExpiry } from '../utils/savedSpotLifecycle';

/**
 * What a change did:
 * - `persisted`: stored, and the map now shows the stored value.
 * - `memory_only`: storage is unavailable for this session, so the change lives
 *   only in this app session (the pre-existing private-mode behaviour).
 * - `gone`: there is no current session for this account and session id (it
 *   ended, expired, was replaced or belongs to another account). Nothing changed
 *   and the map no longer shows that session.
 * - `rejected`: the stored session could not be written. The map shows the
 *   unchanged stored value.
 */
export type SavedSpotChange = 'persisted' | 'memory_only' | 'gone' | 'rejected';

interface SessionState {
  /** The account this state was loaded for. */
  owner: string | null;
  spot: SavedSpot | null;
  /** True when `spot` mirrors device storage; false for an in-memory-only session. */
  persisted: boolean;
  /**
   * Storage holds a spot whose owner cannot be established (saved before
   * ownership was recorded): its identity (save time and session id, never its
   * location), or null.
   */
  unverifiedId: string | null;
  /** This account already dismissed the prompt for that spot in this app session. */
  promptDismissed: boolean;
}

/**
 * Ownership prompts dismissed in this app session, one entry per account and
 * unverified spot. Module memory only, never stored: it outlives the map
 * remounting (tab changes, Sign Scanner) and the app resuming, and is empty
 * again at the next app start. Another account, or a different unverified
 * spot, is asked again.
 */
const dismissedPrompts = new Set<string>();
const promptKey = (owner: string, unverifiedId: string) => JSON.stringify([owner, unverifiedId]);

function load(owner: string | null, now: number): SessionState {
  if (!owner) return { owner, spot: null, persisted: false, unverifiedId: null, promptDismissed: false };
  const spot = readSavedSpot(now, owner);
  const unverifiedId = spot ? null : unverifiedSavedSpotIdentity(now);
  return {
    owner, spot, persisted: !!spot, unverifiedId,
    promptDismissed: unverifiedId !== null && dismissedPrompts.has(promptKey(owner, unverifiedId)),
  };
}

/** True when `next` shows something other than `s` (spot, or which unverified spot is pending). */
function differs(next: SessionState, s: SessionState): boolean {
  return !sameSpot(next.spot, s.spot) || next.unverifiedId !== s.unverifiedId;
}

function sameSpot(a: SavedSpot | null, b: SavedSpot | null): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(toPersistedSavedSpot(a)) === JSON.stringify(toPersistedSavedSpot(b));
}

/** An address that may only be shown is not in storage, so it is carried over from what the map already shows. */
function withShownAddress(stored: SavedSpot, shown: SavedSpot | null): SavedSpot {
  return stored.address || !shown?.address || shown.sessionId !== stored.sessionId
    ? stored
    : { ...stored, address: shown.address, addressSource: shown.addressSource };
}

export interface SavedSpotSession {
  /** The signed-in account's saved spot, or null. Never another account's, and null while signed out. */
  savedSpot: SavedSpot | null;
  /** A spot saved before ownership was recorded is on the device; ask the user before showing it. */
  unverifiedSpotPending: boolean;
  /** Show the ownership prompt: a spot is pending and this account has not dismissed it in this app session. */
  unverifiedPromptVisible: boolean;
  /** The latest session without waiting for a render (for async callbacks). */
  current: () => SavedSpot | null;
  /** Re-reads storage for this account (My Car button, save-path duplicate check) and returns the result. */
  restore: () => SavedSpot | null;
  /** False when the current session lives only in memory and would not survive a restart. */
  persisted: () => boolean;
  /** Starts a new session for the signed-in account. False when signed out or the spot names another account. */
  create: (spot: SavedSpot) => boolean;
  /** Session-keyed update; see `SavedSpotChange`. */
  update: (sessionId: string, update: (spot: SavedSpot) => SavedSpot) => SavedSpotChange;
  linkPing: (sessionId: string, pingId: string) => SavedSpotChange;
  unlinkPing: (sessionId: string, pingId: string) => SavedSpotChange;
  end: () => void;
  claimUnverified: () => SavedSpot | null;
  discardUnverified: () => void;
  /** Hides the prompt for this account and spot until the next app start. The spot itself is left untouched. */
  dismissUnverifiedPrompt: () => void;
}

/**
 * The map's "My Car" session. Device storage is the source of truth: every
 * change is applied to the stored session first and the map mirrors what was
 * stored. Everything is keyed to `ownerUid`; with no account, nothing is shown.
 */
export function useSavedSpotSession(
  ownerUid: string | null,
  watch: (onCheck: (now: number) => void) => () => void = watchSavedSpotExpiry,
): SavedSpotSession {
  const [snapshot, setSnapshot] = useState<SessionState>(() => load(ownerUid, Date.now()));
  const stateRef = useRef(snapshot);
  // The account of the latest render. Async callbacks compare against it, so a
  // callback that started under another account cannot act on this one.
  const ownerRef = useRef(ownerUid);
  ownerRef.current = ownerUid;

  const commit = useCallback((next: SessionState) => {
    stateRef.current = next;
    setSnapshot(next);
  }, []);

  /** The state for the current account, or null when it was loaded for another one. */
  const active = useCallback((): SessionState | null => {
    const s = stateRef.current;
    return ownerRef.current && s.owner === ownerRef.current ? s : null;
  }, []);

  // Account changes (sign-in, sign-out, switch without logout) reload from
  // storage for the new account before paint. Another account's stored spot is
  // deleted by that read; an in-memory session of the previous account is dropped.
  useLayoutEffect(() => {
    if (stateRef.current.owner !== ownerUid) commit(load(ownerUid, Date.now()));
  }, [ownerUid, commit]);

  // Start and every return to the foreground: drop an expired session and
  // reconcile with storage (another tab may have ended or replaced it).
  useLayoutEffect(() => watch(now => {
    const s = active();
    if (!s) return;
    if (s.spot && !s.persisted) {
      if (isSavedSpotExpired(s.spot, now)) commit({ ...s, spot: null });
      return;
    }
    const next = load(s.owner, now);
    if (differs(next, s)) commit(next);
  }), [watch, active, commit]);

  const current = useCallback(() => active()?.spot ?? null, [active]);

  const restore = useCallback((): SavedSpot | null => {
    const s = active();
    if (!s) return null;
    const now = Date.now();
    if (s.spot && !s.persisted) {
      if (!isSavedSpotExpired(s.spot, now)) return s.spot;
      commit({ ...s, spot: null });
      return null;
    }
    const next = load(s.owner, now);
    if (differs(next, s)) commit(next);
    return next.spot;
  }, [active, commit]);

  const create = useCallback((spot: SavedSpot): boolean => {
    const s = active();
    if (!s || spot.ownerUid !== s.owner) return false;
    const persisted = writeSavedSpot(spot);
    commit({ ...s, spot, persisted, unverifiedId: null, promptDismissed: false });
    return true;
  }, [active, commit]);

  const update = useCallback((sessionId: string, fn: (spot: SavedSpot) => SavedSpot): SavedSpotChange => {
    const s = active();
    if (!s) return 'gone';
    const inMemory = (spot: SavedSpot): SavedSpotChange => {
      commit({ ...s, spot: { ...fn(spot), ownerUid: spot.ownerUid, sessionId: spot.sessionId }, persisted: false });
      return 'memory_only';
    };
    if (s.spot && !s.persisted && s.spot.sessionId === sessionId) {
      if (isSavedSpotExpired(s.spot, Date.now())) {
        commit({ ...s, spot: null });
        return 'gone';
      }
      return inMemory(s.spot);
    }
    const result = updateSavedSpot(s.owner, sessionId, fn);
    switch (result.status) {
      case 'updated':
        commit({ ...s, spot: withShownAddress(result.spot, s.spot), persisted: true });
        return 'persisted';
      case 'write_failed':
        commit({ ...s, spot: withShownAddress(result.spot, s.spot), persisted: true });
        return 'rejected';
      case 'unavailable':
        // Storage became unreadable under a stored session: keep it in memory.
        return s.spot && s.spot.sessionId === sessionId ? inMemory(s.spot) : 'gone';
      case 'gone': {
        // Mirror storage: the session ended, expired or was replaced.
        const next = load(s.owner, Date.now());
        if (differs(next, s)) commit(next);
        return 'gone';
      }
    }
  }, [active, commit]);

  const linkPing = useCallback(
    (sessionId: string, pingId: string) => update(sessionId, spot => withLinkedPing(spot, pingId)),
    [update],
  );

  const unlinkPing = useCallback((sessionId: string, pingId: string): SavedSpotChange => {
    const result = update(sessionId, spot => withoutLinkedPing(spot, pingId));
    if (result !== 'rejected') return result;
    // The stored session still names this Ping but could not be rewritten.
    // Removing a link is always safe, so drop it from this app session (no
    // phantom "already shared"); the departure sheet re-validates any stored
    // link against Firestore after a restart.
    const s = active();
    if (!s?.spot || s.spot.sessionId !== sessionId) return 'gone';
    commit({ ...s, spot: withoutLinkedPing(s.spot, pingId), persisted: false });
    return 'memory_only';
  }, [update, active, commit]);

  const end = useCallback(() => {
    clearSavedSpot();
    const s = stateRef.current;
    commit({ ...s, spot: null, persisted: false, unverifiedId: null, promptDismissed: false });
  }, [commit]);

  const claimUnverified = useCallback((): SavedSpot | null => {
    const s = active();
    if (!s) return null;
    const now = Date.now();
    const spot = claimUnverifiedSavedSpot(s.owner, now);
    commit(spot
      ? { ...s, spot, persisted: true, unverifiedId: null, promptDismissed: false }
      : load(s.owner, now));
    return spot;
  }, [active, commit]);

  const discardUnverified = useCallback(() => {
    const s = active();
    if (!s) return;
    discardUnverifiedSavedSpot(Date.now());
    commit({ ...s, unverifiedId: null, promptDismissed: false });
  }, [active, commit]);

  const dismissUnverifiedPrompt = useCallback(() => {
    const s = active();
    if (!s?.owner || s.unverifiedId === null) return;
    dismissedPrompts.add(promptKey(s.owner, s.unverifiedId));
    commit({ ...s, promptDismissed: true });
  }, [active, commit]);

  // Fail closed in render too: before the account-change effect has reloaded,
  // a state loaded for another account is never returned.
  const visible = ownerUid && snapshot.owner === ownerUid ? snapshot : null;
  const unverifiedSpotPending = !!visible && visible.unverifiedId !== null && !visible.spot;
  const unverifiedPromptVisible = unverifiedSpotPending && !visible?.promptDismissed;
  /** False when the session lives only in memory and would not survive a restart. */
  const persisted = useCallback(() => !!active()?.persisted, [active]);

  return useMemo(() => ({
    persisted,
    savedSpot: visible?.spot ?? null,
    unverifiedSpotPending,
    unverifiedPromptVisible,
    current, restore, create, update, linkPing, unlinkPing, end, claimUnverified, discardUnverified, dismissUnverifiedPrompt,
  }), [persisted, visible?.spot, unverifiedSpotPending, unverifiedPromptVisible, current, restore, create, update, linkPing, unlinkPing, end, claimUnverified, discardUnverified, dismissUnverifiedPrompt]);
}
