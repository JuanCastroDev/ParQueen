// Read-only view of the server-owned conversation fields (functions/conversations.js).
// Legacy pair chats have none of them and are always open unless restricted.
import { timestampToMillis } from './pingLifecycle';

export interface ConversationEvent {
  id: string;
  kind: string;
  at: Date;
}

const EVENT_KEYS: Record<string, string> = {
  claimed: 'messages.event_claimed',
  reserved: 'messages.event_reserved',
  'leaving-early': 'messages.event_leaving',
  arrived: 'messages.event_arrived',
  parked: 'messages.event_parked',
  'driver-cancelled': 'messages.event_driver_cancelled',
  'sharer-cancelled': 'messages.event_sharer_cancelled',
  'claim-expired': 'messages.event_claim_expired',
  'ping-ended': 'messages.event_ping_ended',
  stopped: 'messages.event_stopped',
  taken: 'messages.event_taken',
  'new-request': 'messages.event_new_request',
};

/** Around a new day's separator: events from that same day belong under it, older ones above it. */
export function splitEventsAtDaySeparator(events: ConversationEvent[], messageAt: Date, newDay: boolean) {
  const sameDay = (event: ConversationEvent) => newDay && event.at.toDateString() === messageAt.toDateString();
  return { above: events.filter(event => !sameDay(event)), below: events.filter(sameDay) };
}

export const eventLabelKey = (kind: string) => EVENT_KEYS[kind] ?? null;

export function conversationEvents(chat: any): ConversationEvent[] {
  if (!Array.isArray(chat?.events)) return [];
  return chat.events
    .map((event: any) => ({ id: String(event.id), kind: String(event.kind), at: new Date(timestampToMillis(event.at) || 0) }))
    .filter((event: ConversationEvent) => !!EVENT_KEYS[event.kind]);
}

/** A block or a removal: nothing more can ever be sent here, and the wording never says which. */
export function isConversationClosed(chat: any): boolean {
  if (!chat) return false;
  if (chat.restrictedAt) return true;
  return Array.isArray(chat.members) && Array.isArray(chat.participants) && chat.participants.length < chat.members.length;
}

export const isConversationEnded = (chat: any): boolean => chat?.state === 'ended';

/** The line under a conversation's address, when there is something to say. */
export function conversationStatusKey(chat: any): string | null {
  if (isConversationClosed(chat)) return 'messages.status_closed';
  if (isConversationEnded(chat)) return chat.endReason === 'parked' ? 'messages.event_parked' : 'messages.status_ended';
  return null;
}

/**
 * F-01 / F-05: the driver may ask once more, only after their own cancellation or an expired claim, and only while the
 * Ping is available now. startRequest re-checks all of it on the server.
 */
export function canStartNewRequest(chat: any, userId: string | undefined, ping: any, nowMs: number): boolean {
  if (chat?.kind !== 'ping' || !userId || chat.driverId !== userId || chat.repeat || isConversationClosed(chat)) return false;
  if (!isConversationEnded(chat) || (chat.endReason !== 'driver-cancelled' && chat.endReason !== 'claim-expired')) return false;
  return !!ping && ping.status === 'available'
    && (timestampToMillis(ping.reportedAt) || Infinity) <= nowMs
    && (timestampToMillis(ping.expiresAt) || 0) > nowMs;
}
