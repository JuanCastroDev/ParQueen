import { describe, expect, it } from 'vitest';
import { countDiscoverable, isPingDiscoverable, isPingVisible, pingRelation } from './pingDiscovery';

const NOW = 1_000_000;
const ping = (over: Record<string, unknown> = {}) => ({ status: 'available', finderId: 'them', reportedAt: NOW - 1000, expiresAt: NOW + 60_000, ...over });
const me = { viewerId: 'me', blockedUsers: ['blocked'] };

describe('pingRelation', () => {
  it.each([
    ['open Ping from someone else', ping(), 'discoverable'],
    ['own Ping', ping({ finderId: 'me' }), 'own'],
    ['claimed by the viewer', ping({ status: 'interested', interestedUserId: 'me' }), 'claimed_by_viewer'],
    ['claimed by another driver', ping({ status: 'interested', interestedUserId: 'x' }), 'hidden'],
    ['expired', ping({ expiresAt: NOW }), 'hidden'],
    ['no readable end time', ping({ expiresAt: undefined }), 'hidden'],
    ['occupied', ping({ status: 'occupied' }), 'hidden'],
    ['unknown status', ping({ status: 'something_new' }), 'hidden'],
    ['from a blocked person', ping({ finderId: 'blocked' }), 'hidden'],
  ])('%s is %s', (_, input, expected) => {
    expect(pingRelation(input as any, me, NOW)).toBe(expected);
  });

  it('draws own and claimed Pings but only counts Pings the viewer could take', () => {
    for (const mine of [ping({ finderId: 'me' }), ping({ status: 'interested', interestedUserId: 'me' })]) {
      expect(isPingVisible(mine as any, me, NOW)).toBe(true);
      expect(isPingDiscoverable(mine as any, me, NOW)).toBe(false);
    }
  });

  it('splits available now from upcoming', () => {
    expect(countDiscoverable([ping(), ping({ reportedAt: NOW + 5000 })] as any, NOW)).toEqual({ available: 1, upcoming: 1 });
  });
});
