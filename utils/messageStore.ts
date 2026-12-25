// What Messages keeps on this device (Messages F-06): drafts, sends that are not
// confirmed yet, blocks that are not confirmed yet, and a small copy of the inbox
// for offline viewing. One record per account, removed when that account signs
// out. Nothing in it is ever sent automatically.

const PREFIX = 'pq_messages_v1_';
const ACCOUNTS_KEY = `${PREFIX}accounts`;
export const CACHED_MESSAGES_PER_CONVERSATION = 50;

export type PendingSend = {
  /** The message's document id, so sending it again can never create a second copy. */
  id: string;
  text: string;
  status: 'sending' | 'failed' | 'unknown';
  at: number;
  /** The parking request it was written in; it is never sent into a later one. */
  attempt: number;
};

export type CachedMessage = { id: string; senderId: string; text: string; at: number };

export type MessageStore = {
  drafts: Record<string, { text: string; revision: number }>;
  outbox: Record<string, PendingSend[]>;
  pendingBlocks: string[];
  list: any[];
  savedAt: number;
  messages: Record<string, CachedMessage[]>;
  names: Record<string, string>;
};

const emptyStore = (): MessageStore => ({
  drafts: {}, outbox: {}, pendingBlocks: [], list: [], savedAt: 0, messages: {}, names: {},
});

const readJson = (key: string): any => {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
};

export function readMessageStore(userId: string | undefined): MessageStore {
  if (!userId) return emptyStore();
  const store: MessageStore = { ...emptyStore(), ...(readJson(PREFIX + userId) ?? {}) };
  // A send that was still in flight when the app closed is unconfirmed, not failed.
  for (const sends of Object.values(store.outbox)) {
    for (const send of sends) if (send.status === 'sending') send.status = 'unknown';
  }
  return store;
}

export function writeMessageStore(userId: string | undefined, patch: Partial<MessageStore>): void {
  if (!userId) return;
  try {
    const accounts: string[] = readJson(ACCOUNTS_KEY) ?? [];
    if (!accounts.includes(userId)) localStorage.setItem(ACCOUNTS_KEY, JSON.stringify([...accounts, userId]));
    localStorage.setItem(PREFIX + userId, JSON.stringify({ ...emptyStore(), ...(readJson(PREFIX + userId) ?? {}), ...patch }));
  } catch {
    // Storage full or unavailable: Messages works, only without the local copy.
  }
}

/** Sign-out and account removal: nothing of any other account stays behind. */
export function clearMessageStores(keepUserId: string | null = null): void {
  try {
    const accounts: string[] = readJson(ACCOUNTS_KEY) ?? [];
    for (const userId of accounts) if (userId !== keepUserId) localStorage.removeItem(PREFIX + userId);
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts.filter(userId => userId === keepUserId)));
  } catch {
    // Nothing to clear without storage.
  }
}

// sendMessage answers these before it writes anything.
const REFUSED = new Set([
  'functions/invalid-argument', 'functions/permission-denied', 'functions/failed-precondition',
  'functions/resource-exhausted', 'functions/not-found', 'functions/unauthenticated',
]);

/** Whether a failed callable definitely did nothing. Anything else may or may not have happened. */
export const isRefusal = (error: any): boolean => REFUSED.has(error?.code);
