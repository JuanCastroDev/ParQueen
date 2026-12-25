import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, String(value)),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  };
});

import { clearMessageStores, isRefusal, readMessageStore, writeMessageStore } from './messageStore';

const send = (status: 'sending' | 'failed' | 'unknown') => ({ id: status, text: 'hi', status, at: 1, attempt: 1 });

describe('messageStore (Messages F-06)', () => {
  beforeEach(() => localStorage.clear());

  it('keeps each account apart, and sign-out removes every other account', () => {
    writeMessageStore('a', { drafts: { x: { text: 'mine', revision: 1 } } });
    writeMessageStore('b', { pendingBlocks: ['z'] });
    expect(readMessageStore('b').drafts).toEqual({});
    clearMessageStores('b');
    expect(readMessageStore('a').drafts).toEqual({});
    expect(readMessageStore('b').pendingBlocks).toEqual(['z']);
    clearMessageStores(null);
    expect(readMessageStore('b').pendingBlocks).toEqual([]);
  });

  it('a send still in flight when the app closed comes back unconfirmed, never as failed or sent', () => {
    writeMessageStore('a', { outbox: { chat: [send('sending'), send('failed')] } });
    expect(readMessageStore('a').outbox.chat.map(s => s.status)).toEqual(['unknown', 'failed']);
  });

  it('only answers given before any write count as refusals', () => {
    expect(isRefusal({ code: 'functions/permission-denied' })).toBe(true);
    for (const code of ['functions/internal', 'functions/unavailable', 'functions/deadline-exceeded', undefined]) {
      expect(isRefusal({ code })).toBe(false);
    }
  });
});
