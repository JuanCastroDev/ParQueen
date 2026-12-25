import { useEffect, useState } from 'react';
import { collection, getDocsFromServer, limit, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { derivePingLifecycle, timestampToMillis } from '../../../utils/pingLifecycle';

/**
 * The Ping linked to the parking session, wherever the map is.
 *
 * The map feed only holds the visible region, and it drops a Ping the moment it
 * expires, so "not in the feed" says nothing about the Ping. A deleted Ping cannot
 * be read by id either (Rules have no document to authorize against). The owner's
 * newest Pings can be listed, so the answer comes from that query.
 */
export const OWN_PINGS_LIMIT = 10;

export type OwnPing = Record<string, any> & { id: string };

export type OwnPingRead =
  | { kind: 'found'; ping: OwnPing }
  /** The server answered and this Ping is not there. */
  | { kind: 'missing' }
  /** Not loaded, offline, or outside the newest Pings. Never shown as ended. */
  | { kind: 'unknown' };

interface SnapshotLike {
  docs: ReadonlyArray<{ id: string; data: () => Record<string, unknown> | undefined }>;
  metadata?: { fromCache?: boolean };
}

export function readFromOwnPings(snapshot: SnapshotLike, pingId: string): OwnPingRead {
  const match = snapshot.docs.find(entry => entry.id === pingId);
  if (match) return { kind: 'found', ping: { ...(match.data() ?? {}), id: match.id } };
  if (snapshot.metadata?.fromCache || snapshot.docs.length >= OWN_PINGS_LIMIT) return { kind: 'unknown' };
  return { kind: 'missing' };
}

const ownPingsQuery = (db: any, uid: string) => query(
  collection(db, 'spots'),
  where('finderId', '==', uid),
  orderBy('reportedAt', 'desc'),
  limit(OWN_PINGS_LIMIT),
);

/** One server read. Rejects when the server cannot be reached. */
export async function readOwnPing(db: any, uid: string, pingId: string): Promise<OwnPingRead> {
  return readFromOwnPings(await getDocsFromServer(ownPingsQuery(db, uid)), pingId);
}

/** Live view of the linked Ping. 'unknown' until the first answer for this exact Ping. */
export function useOwnPing(db: any, uid: string | null | undefined, pingId: string | null | undefined): OwnPingRead {
  const [state, setState] = useState<{ key: string; read: OwnPingRead } | null>(null);
  const key = uid && pingId ? `${uid}/${pingId}` : null;
  useEffect(() => {
    if (!db || !uid || !pingId) return;
    const current = `${uid}/${pingId}`;
    return onSnapshot(
      ownPingsQuery(db, uid),
      { includeMetadataChanges: true },
      snapshot => setState({ key: current, read: readFromOwnPings(snapshot, pingId) }),
      error => {
        console.warn('Linked Ping listener error:', error?.code ?? 'unknown');
        setState({ key: current, read: { kind: 'unknown' } });
      },
    );
  }, [db, uid, pingId]);
  return state && state.key === key ? state.read : { kind: 'unknown' };
}

export type PingSharePhase = 'scheduled' | 'live' | 'claimed' | 'ended';

/** What the driver is told about a Ping, from its authoritative timing and claim. */
export function pingSharePhase(ping: Record<string, any>, nowMs = Date.now()): PingSharePhase {
  const { state } = derivePingLifecycle(ping, nowMs);
  if (state === 'expired') return 'ended';
  if (state === 'scheduled_claimed' || state === 'live_claimed') return 'claimed';
  return state === 'scheduled_unclaimed' ? 'scheduled' : 'live';
}

export interface PingView {
  /** null: this session has no Ping. 'unknown': it has one, but its state has not loaded. */
  phase: PingSharePhase | 'unknown' | null;
  startsAt: number;
  endsAt: number | null;
  /** The claim is on a Ping that has not started sharing yet (a scheduled handoff). */
  scheduledClaim: boolean;
  driverName: string | null;
  etaMinutes: number | null;
  ownerLeavingNow: boolean;
  /** Ended because a driver marked their arrival, not because time ran out. */
  taken: boolean;
}

const NO_PING: PingView = {
  phase: null, startsAt: 0, endsAt: null, scheduledClaim: false,
  driverName: null, etaMinutes: null, ownerLeavingNow: false, taken: false,
};

export function pingView(ping: Record<string, any>, nowMs = Date.now()): PingView {
  const startsAt = timestampToMillis(ping.reportedAt);
  const phase = pingSharePhase(ping, nowMs);
  const claimed = phase === 'claimed';
  return {
    phase,
    startsAt,
    endsAt: timestampToMillis(ping.expiresAt) || null,
    scheduledClaim: claimed && startsAt > nowMs,
    driverName: claimed && typeof ping.interestedUserName === 'string' ? ping.interestedUserName.trim() || null : null,
    etaMinutes: claimed && typeof ping.etaMinutes === 'number' ? ping.etaMinutes : null,
    ownerLeavingNow: claimed && ping.ownerLeavingNow === true,
    taken: ping.status === 'occupied',
  };
}

/** A Ping's start time, when it is still ahead. Prefills an edit. */
export function scheduledDeparture(ping: { reportedAt?: unknown }, nowMs = Date.now()): { mode: 'later'; at: Date } | null {
  const startsAt = timestampToMillis(ping.reportedAt as Parameters<typeof timestampToMillis>[0]);
  return startsAt > nowMs ? { mode: 'later', at: new Date(startsAt) } : null;
}

export function linkedPingView(linkedPingId: string | null | undefined, read: OwnPingRead, nowMs = Date.now()): PingView {
  if (!linkedPingId) return NO_PING;
  if (read.kind === 'found') return pingView(read.ping, nowMs);
  return { ...NO_PING, phase: read.kind === 'missing' ? 'ended' : 'unknown' };
}

/** What saving a new time does to the Ping this session has now. */
export function changeEffectFor(view: PingView): 'keeps_until_saved' | 'cancels_claim' | 'ended' | 'none' {
  if (view.phase === null) return 'none';
  if (view.phase === 'claimed') return 'cancels_claim';
  return view.phase === 'ended' ? 'ended' : 'keeps_until_saved';
}
