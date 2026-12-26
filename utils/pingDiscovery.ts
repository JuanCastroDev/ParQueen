/**
 * The one rule for which Pings a driver may see, and which count as spots they could take.
 *
 * Every discovery surface (map pins, the map's activity chip and its list, the destination
 * sheet and Nearby) goes through here, so a count can never disagree with what is drawn.
 * It is presentation only: Firestore rules and the claim callables stay authoritative.
 */
import { timestampToMillis, type PingTiming } from './pingLifecycle';

export type PingRelation =
  /** Shared by the viewer. Shown on their map, never counted as a spot they could take. */
  | 'own'
  /** Claimed by the viewer. Always kept while the Ping lives, never counted. */
  | 'claimed_by_viewer'
  /** Unclaimed, current or upcoming, shared by someone else. The only state that is counted. */
  | 'discoverable'
  /** Ended, taken by another driver, in a state this client does not know, or from a blocked person. */
  | 'hidden';

export interface PingViewer {
  viewerId?: string | null;
  blockedUsers?: readonly string[] | null;
}

export function pingRelation(ping: PingTiming, { viewerId, blockedUsers }: PingViewer, nowMs: number): PingRelation {
  // A Ping without a readable end time is treated as ended: unknown must not look available.
  if (timestampToMillis(ping.expiresAt) <= nowMs) return 'hidden';
  if (ping.status !== 'available' && ping.status !== 'interested') return 'hidden';
  if (ping.finderId && blockedUsers?.includes(ping.finderId)) return 'hidden';
  if (viewerId && ping.finderId === viewerId) return 'own';
  if (ping.status === 'interested') {
    return viewerId && ping.interestedUserId === viewerId ? 'claimed_by_viewer' : 'hidden';
  }
  return 'discoverable';
}

/** May this Ping be drawn on the viewer's map at all? */
export const isPingVisible = (ping: PingTiming, viewer: PingViewer, nowMs: number): boolean =>
  pingRelation(ping, viewer, nowMs) !== 'hidden';

/** Is this Ping something the viewer could still take? Lists and counts use this. */
export const isPingDiscoverable = (ping: PingTiming, viewer: PingViewer, nowMs: number): boolean =>
  pingRelation(ping, viewer, nowMs) === 'discoverable';

export interface DiscoveryCounts { available: number; upcoming: number }

/** Splits already-discoverable Pings into "available now" and "upcoming" (not left yet). */
export function countDiscoverable(pings: readonly PingTiming[], nowMs: number): DiscoveryCounts {
  const upcoming = pings.filter((ping) => timestampToMillis(ping.reportedAt) > nowMs).length;
  return { available: pings.length - upcoming, upcoming };
}
