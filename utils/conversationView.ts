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
  // blockedByMe is this device's own block list, ahead of the server's stamp.
  if (chat.restrictedAt || chat.blockedByMe) return true;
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

export type PingStatus = { tone: 'now' | 'up' | 'claim' | 'parked' | 'ended' | 'stale'; label: string; detail: string };

/** The parts of a spots/{id} document the status needs (messageQuickReplies.QuickReplyPing). */
type StatusPing = {
  status?: string; interestedUserId?: string | null; claimState?: string | null; reportedAt?: unknown; expiresAt?: unknown;
};

/**
 * What a conversation's spot is doing, from the conversation's own record and,
 * while it is still open, the live Ping. Nothing is guessed: no Ping, no status.
 */
export function conversationPingStatus(args: {
  chat: any;
  ping: StatusPing | null | undefined;
  userId: string;
  name: string;
  nowMs: number;
  formatTime: (ms: number) => string;
  t: (key: string, params?: Record<string, string>) => string;
}): PingStatus | null {
  const { chat, ping, userId, name, nowMs, formatTime, t } = args;
  const plain = (tone: PingStatus['tone'], key: string): PingStatus => ({ tone, label: t(key), detail: t(key) });
  if (isConversationClosed(chat)) return plain('ended', 'messages.status_closed');
  if (isConversationEnded(chat)) {
    if (chat.endReason === 'parked') return plain('parked', 'messages.event_parked');
    return { tone: 'ended', label: t('messages.status_ended'), detail: t(eventLabelKey(chat.endReason) ?? 'messages.status_ended') };
  }
  if (!ping) return null;
  if (ping.interestedUserId && ping.interestedUserId === chat?.driverId) {
    const key = ping.claimState === 'arrived_pending_outcome' ? 'messages.event_arrived'
      : chat.driverId === userId ? 'messages.status_your_claim' : 'messages.status_claimed';
    return plain('claim', key);
  }
  if (ping.status !== 'available') return null;
  if (timestampToMillis(ping.reportedAt) > nowMs) {
    const time = formatTime(timestampToMillis(ping.reportedAt));
    return {
      tone: 'up',
      label: t('messages.status_upcoming'),
      detail: chat?.sharerId === userId ? t('messages.detail_upcoming_own', { time }) : t('messages.detail_upcoming', { name, time }),
    };
  }
  return {
    tone: 'now',
    label: t('messages.status_available'),
    detail: t('messages.detail_available', { time: formatTime(timestampToMillis(ping.expiresAt)) }),
  };
}
