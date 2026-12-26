import { describe, expect, it } from 'vitest';
import { splitEventsAtDaySeparator, canStartNewRequest, conversationStatusKey, isConversationClosed } from './conversationView';

const NOW = 1_000_000;
const ended = { kind: 'ping', driverId: 'me', state: 'ended', endReason: 'driver-cancelled', members: ['a', 'me'], participants: ['a', 'me'] };
const live = { status: 'available', reportedAt: NOW - 1, expiresAt: NOW + 1 };

describe('conversation view', () => {
  it('offers one new request only to the driver, after their own cancellation or expiry, while the Ping is available now', () => {
    expect(canStartNewRequest(ended, 'me', live, NOW)).toBe(true);
    expect(canStartNewRequest({ ...ended, endReason: 'claim-expired' }, 'me', live, NOW)).toBe(true);
    for (const chat of [{ ...ended, endReason: 'parked' }, { ...ended, repeat: {} }, { ...ended, restrictedAt: 1 }, { ...ended, state: 'open' }]) {
      expect(canStartNewRequest(chat, 'me', live, NOW)).toBe(false);
    }
    expect(canStartNewRequest(ended, 'a', live, NOW)).toBe(false);
    expect(canStartNewRequest(ended, 'me', { ...live, reportedAt: NOW + 1, expiresAt: NOW + 2 }, NOW)).toBe(false);
    expect(canStartNewRequest(ended, 'me', { ...live, status: 'interested' }, NOW)).toBe(false);
  });

  it('a block stamp or a removal closes the conversation; a legacy chat is otherwise open', () => {
    expect(isConversationClosed({ participants: ['a', 'me'] })).toBe(false);
    expect(conversationStatusKey({ participants: ['a', 'me'] })).toBeNull();
    expect(isConversationClosed({ participants: ['me'], members: ['a', 'me'] })).toBe(true);
    expect(isConversationClosed({ participants: ['a', 'me'], restrictedAt: 1 })).toBe(true);
  });
});

describe('splitEventsAtDaySeparator', () => {
  const at = new Date(2026, 11, 24, 10, 40);
  const today = { id: 'a', kind: 'claimed', at: new Date(2026, 11, 24, 10, 39) };
  const yesterday = { id: 'b', kind: 'claimed', at: new Date(2026, 11, 23, 23, 0) };
  it('keeps a same-day event under the day separator and an older one above it', () => {
    expect(splitEventsAtDaySeparator([yesterday, today], at, true)).toEqual({ above: [yesterday], below: [today] });
  });
  it('leaves events in place when no separator is drawn', () => {
    expect(splitEventsAtDaySeparator([today], at, false)).toEqual({ above: [today], below: [] });
  });
});
