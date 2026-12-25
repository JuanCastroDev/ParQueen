import { isPingVisible } from '../../utils/pingDiscovery';

/**
 * Pings the map may draw for this viewer: everything discoverable, plus the viewer's own Ping and
 * the one they claimed. The rule itself lives in utils/pingDiscovery so the map, its list, the
 * activity chip, the destination sheet and Nearby can never disagree.
 */
export function filterVisibleSpots(
    docs: Array<{ id: string; status: string; expiresAt?: { toMillis?: () => number }; finderId?: string; interestedUserId?: string | null;[key: string]: any }>,
    userId: string | undefined,
    blockedUsers: string[] | undefined,
    now: number,
): Array<Record<string, any>> {
    return docs.filter(s => isPingVisible(s, { viewerId: userId, blockedUsers }, now));
}
