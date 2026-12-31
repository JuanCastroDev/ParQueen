import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ doc: null as Record<string, unknown> | null, writes: [] as Record<string, unknown>[] }));
vi.mock('../firebaseConfig', () => ({ auth: {}, db: {} }));
vi.mock('firebase/firestore', () => ({
  doc: () => ({}),
  getDoc: async () => ({ data: () => store.doc ?? undefined }),
  setDoc: async (_ref: unknown, data: Record<string, unknown>) => { store.writes.push(data); store.doc = data; },
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(),
  deleteField: vi.fn(),
  runTransaction: vi.fn(),
  serverTimestamp: () => 'now',
}));

import { pushDeviceId, registerPushDevice } from './pushDevice';

beforeEach(() => {
  store.doc = null;
  store.writes = [];
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  });
});

describe('registerPushDevice', () => {
  it('registers a new phone as not paused', async () => {
    await registerPushDevice('uid', { id: pushDeviceId(), token: 'token-1' }, 'android');
    expect(store.writes.at(-1)).toMatchObject({ token: 'token-1', paused: false, platform: 'android' });
  });

  it('keeps a pause when the phone registers again with a new token', async () => {
    store.doc = { token: 'token-1', paused: true };
    await registerPushDevice('uid', { id: pushDeviceId(), token: 'token-2' }, 'android');
    expect(store.writes.at(-1)).toMatchObject({ token: 'token-2', paused: true });
  });
});
