import { beforeEach, describe, expect, it, vi } from 'vitest';

const firestore = vi.hoisted(() => ({
  path: '',
  next: (_: any) => {},
  error: (_: any) => {},
}));

vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, ...segments: string[]) => segments.join('/'),
  onSnapshot: (path: string, next: any, error: any) => {
    Object.assign(firestore, { path, next, error });
    return () => {};
  },
}));

import { combineHiddenUserIds, subscribeHiddenUserIds } from './hiddenUsers';
import { pingRelation } from './pingDiscovery';

const snap = (data: Record<string, unknown> | null) => ({ exists: () => data !== null, data: () => data });

describe('two-way block list', () => {
  let seen: string[][];
  beforeEach(() => {
    seen = [];
    subscribeHiddenUserIds({} as any, 'me', ids => seen.push(ids));
  });

  it('reads the owner restrictions document', () => {
    expect(firestore.path).toBe('users/me/private/restrictions');
    firestore.next(snap({ hiddenUserIds: ['a', 7, 'b'] }));
    expect(seen).toEqual([['a', 'b']]);
  });

  it('tolerates a missing document and a denied read', () => {
    firestore.next(snap(null));
    expect(() => firestore.error({ code: 'permission-denied' })).not.toThrow();
    expect(seen).toEqual([[]]);
  });

  it('hides a Ping from a driver who blocked the viewer, even one they claimed', () => {
    const blockedUsers = combineHiddenUserIds(['mine'], ['theirs', 'mine']);
    expect(blockedUsers).toEqual(['mine', 'theirs']);
    const ping = { finderId: 'theirs', expiresAt: { toMillis: () => 10 }, status: 'interested', interestedUserId: 'me' };
    expect(pingRelation(ping, { viewerId: 'me', blockedUsers }, 1)).toBe('hidden');
    expect(combineHiddenUserIds(undefined, undefined)).toEqual([]);
  });
});
