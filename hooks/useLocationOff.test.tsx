import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real decision memory, hook, transaction body and writer. Replaced: the phone's answer, the signed-in account
// and Firestore, whose transactions run again when the record changed under them, as the real ones do.
type Stamp = { toMillis: () => number };
type Place = { lastGeohash?: unknown; lastGeohashUpdatedAt?: Stamp };
const h = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const visible = new Set<() => void>();
  (globalThis as any).document = {
    visibilityState: 'visible',
    addEventListener: (_: string, l: () => void) => visible.add(l),
    removeEventListener: (_: string, l: () => void) => visible.delete(l),
  };
  return {
    store, visible,
    auth: { currentUser: null as null | { uid: string } },
    check: vi.fn(),
    path: { value: 'native' as 'native' | 'browser' },
    places: new Map<string, Place>(),
    /** Runs after a transaction read the record and before it commits. */
    beforeCommit: null as null | (() => void),
    beforeRead: null as null | (() => Promise<void>),
    /** Server time minus phone time. */
    serverAhead: 0,
    reads: { count: 0 },
    setDoc: vi.fn(),
  };
});
const serverNow = (): Stamp => { const at = Date.now() + h.serverAhead; return { toMillis: () => at }; };
const place = (uid: string, code: unknown, at: number): void => { h.places.set(uid, { lastGeohash: code, lastGeohashUpdatedAt: { toMillis: () => at } }); };

vi.mock('../firebaseConfig', () => ({ auth: h.auth, db: {} }));
vi.mock('../utils/geolocation', () => ({ checkLocationPermission: h.check }));
vi.mock('../utils/geolocationPlatform', () => ({ resolveGeolocationPath: () => h.path.value }));
vi.mock('../utils/savedSpotLifecycle', () => ({ addNativeResumeListener: () => () => {} }));
vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, _name: string, uid: string) => uid,
  serverTimestamp: () => 'server-time',
  setDoc: h.setDoc,
  runTransaction: async (_db: unknown, body: (tx: any) => Promise<unknown>) => {
    for (;;) {
      await h.beforeRead?.();
      h.reads.count += 1;
      let seen: Place | undefined; let uid = ''; let write: Place | null = null;
      const result = await body({
        get: async (ref: string) => { uid = ref; seen = h.places.get(ref); return { data: () => seen }; },
        set: (_ref: string, data: Place) => { write = data; },
      });
      const hook = h.beforeCommit; h.beforeCommit = null; hook?.();
      if (h.places.get(uid) !== seen) continue;
      if (write) h.places.set(uid, { ...(write as Place), lastGeohashUpdatedAt: serverNow() });
      return result;
    }
  },
}));

import { locationOffSince, persistAccessChoice, readPersistedAccess, type LocationAccess } from '../utils/locationAccess';
import { writeStoredGeohash } from '../utils/storedGeohash';
import { createUserLocationGeohashPersister } from '../utils/userLocationGeohash';
import { useLocationOff } from './useLocationOff';

const OFF = { status: 'denied', locationServicesEnabled: true };
const ON = { status: 'granted', locationServicesEnabled: true };
const PROMPT = { status: 'prompt', locationServicesEnabled: true };
const NO_ANSWER = { status: 'unavailable', locationServicesEnabled: null };
const PHONE_WIDE_OFF = { status: 'unavailable', locationServicesEnabled: false };

const HOUR = 3_600_000;
let run = 0;
let A: string; let B: string;
let access: LocationAccess;
let renderer: TestRenderer.ReactTestRenderer | null = null;

function App({ uid, access: current }: { uid: string | null; access: LocationAccess }) {
  useLocationOff(uid, current, next => { access = next; });
  return null; // no map anywhere
}
const signIn = (uid: string | null) => { h.auth.currentUser = uid ? { uid } : null; };
/** Starts the app, or renders it again after something changed. */
const show = async (uid: string | null) => {
  access = readPersistedAccess();
  await act(async () => {
    if (renderer) renderer.update(<App uid={uid} access={access} />);
    else renderer = TestRenderer.create(<App uid={uid} access={access} />);
  });
};
const close = async () => { await act(async () => { renderer?.unmount(); }); renderer = null; };
const comeBack = async () => { await act(async () => { for (const l of [...h.visible]) l(); }); };
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const code = (uid: string) => h.places.get(uid)?.lastGeohash;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 30, 12) + (run += 1) * 24 * HOUR);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.store.clear(); h.places.clear();
  h.beforeCommit = null; h.beforeRead = null; h.serverAhead = 0; h.reads.count = 0; h.path.value = 'native';
  h.check.mockReset().mockResolvedValue(ON);
  h.setDoc.mockReset().mockImplementation(async (uid: string, data: Place) => {
    h.places.set(uid, { ...data, lastGeohashUpdatedAt: serverNow() });
  });
  A = `a-${run}`; B = `b-${run}`;
  signIn(A);
  place(A, 'dr5ru7k', Date.now() - HOUR);
  place(B, 'dr5regw', Date.now() - HOUR);
});
afterEach(async () => { await close(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('a confirmed decision', () => {
  it('cuts the stored code at the start, with no map, when the phone says location was turned off', async () => {
    persistAccessChoice('granted');
    h.check.mockResolvedValue(OFF);
    await show(A);
    expect(code(A)).toBe('d');
    expect(code(B)).toBe('dr5regw');
    expect(access).toBe('denied'); // the rest of the app learns it too
    expect(readPersistedAccess()).toBe('denied');
  });

  it('cuts it when the person comes back from the settings, without a new start', async () => {
    persistAccessChoice('granted');
    await show(A);
    expect(code(A)).toBe('dr5ru7k');
    h.check.mockResolvedValue(OFF);
    await comeBack();
    expect(code(A)).toBe('d');
    expect(access).toBe('denied');
  });

  it.each(['declined', 'denied'] as const)('cuts it when the person chose %s in the app', async (choice) => {
    h.check.mockResolvedValue(PROMPT);
    await show(A);
    expect(code(A)).toBe('dr5ru7k');
    persistAccessChoice(choice);
    await show(A);
    expect(code(A)).toBe('d');
  });

  it('counts a permission that Android took back, which it reports as not asked yet', async () => {
    persistAccessChoice('granted');
    h.check.mockResolvedValue(PROMPT);
    await show(A);
    expect(code(A)).toBe('d');
    expect(access).toBe('unknown');
  });

  it('counts location switched off for the whole phone, and leaves the permission of the app alone', async () => {
    persistAccessChoice('granted');
    h.check.mockResolvedValue(PHONE_WIDE_OFF);
    await show(A);
    expect(code(A)).toBe('d');
    expect(readPersistedAccess()).toBe('granted');
    h.check.mockResolvedValue(ON);
    await comeBack();
    expect(locationOffSince()).toBeNull();
  });

  it('is done once: nothing is read again until the next decision', async () => {
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    await show(A);
    await comeBack();
    await comeBack();
    expect(h.reads.count).toBe(1);
  });
});

describe('no clear answer', () => {
  it.each([
    ['not decided yet', PROMPT, 'native'], ['unavailable', NO_ANSWER, 'native'], ['a browser that asks each time', PROMPT, 'browser'],
  ] as const)('leaves everything as it is: %s', async (_name, answer, path) => {
    h.path.value = path;
    if (path === 'browser' || answer === NO_ANSWER) persistAccessChoice('granted');
    h.check.mockResolvedValue(answer);
    await show(A);
    await comeBack();
    expect(code(A)).toBe('dr5ru7k');
    expect(locationOffSince()).toBeNull();
    expect(h.reads.count).toBe(0);
  });

  it('leaves everything as it is when the check fails', async () => {
    persistAccessChoice('granted');
    h.check.mockRejectedValue(new Error('plugin'));
    await show(A);
    expect(code(A)).toBe('dr5ru7k');
    expect(readPersistedAccess()).toBe('granted');
  });
});

describe('a newer location stays', () => {
  it('keeps an area another phone stored after the decision', async () => {
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    later(HOUR);
    place(A, 'dr5x111', Date.now() - 1000);
    await show(A);
    expect(code(A)).toBe('dr5x111');
  });

  it('keeps it also after logging out and in again, which is no new decision', async () => {
    const { clearDeviceState } = await import('../utils/deviceStatePolicy');
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    later(HOUR);
    place(A, 'dr5x111', Date.now() - 1000);
    (localStorage as any).clear = () => h.store.clear();
    clearDeviceState('logout');
    expect(readPersistedAccess()).toBe('unknown');
    later(HOUR);
    await show(A);
    expect(code(A)).toBe('dr5x111');
  });

  it('keeps an area that arrives while the transaction runs', async () => {
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    later(HOUR);
    h.beforeCommit = () => { place(A, 'dr5x111', Date.now()); };
    await show(A);
    expect(code(A)).toBe('dr5x111');
  });

  it('is not misled by a phone clock that is slow', async () => {
    h.serverAhead = 10 * 60_000;
    place(A, 'dr5ru7k', Date.now() + h.serverAhead - 1000); // stored a second ago
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    await show(A);
    expect(code(A)).toBe('d');
  });
});

describe('things that change in the middle', () => {
  it('writes nothing for an account that was signed out while the record was read', async () => {
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    let go!: () => void;
    h.beforeRead = () => new Promise<void>(resolve => { go = resolve; });
    await show(A);
    signIn(B);
    h.beforeRead = null;
    await act(async () => { go(); });
    expect(code(A)).toBe('dr5ru7k');
    // The account that is signed in now has location off on this phone too.
    await show(B);
    expect(code(B)).toBe('d');
    // And the first one gets its turn when it is back.
    signIn(A);
    await show(A);
    expect(code(A)).toBe('d');
  });

  it('writes nothing when location was turned on while the record was read', async () => {
    persistAccessChoice('denied');
    h.check.mockResolvedValue(OFF);
    h.beforeRead = async () => { h.beforeRead = null; persistAccessChoice('granted'); };
    await show(A);
    expect(code(A)).toBe('dr5ru7k');
  });

  it('ignores an answer of the phone that is older than the choice of the person', async () => {
    let answer!: (snap: unknown) => void;
    h.check.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    await show(A);
    persistAccessChoice('granted');
    await act(async () => { answer(OFF); });
    expect(readPersistedAccess()).toBe('granted');
    expect(locationOffSince()).toBeNull();
    expect(code(A)).toBe('dr5ru7k');
  });

  it('lets only the latest of two checks decide', async () => {
    persistAccessChoice('granted');
    const answers: Array<(snap: unknown) => void> = [];
    h.check.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    await show(A);
    await comeBack();
    await act(async () => { answers[1](ON); });
    await act(async () => { answers[0](OFF); });
    expect(readPersistedAccess()).toBe('granted');
    expect(code(A)).toBe('dr5ru7k');
  });

  it('cuts an area of this phone that lands after the decision', async () => {
    persistAccessChoice('granted');
    await show(A);
    let land!: () => void;
    h.setDoc.mockImplementationOnce((uid: string, data: Place) => new Promise<void>(resolve => {
      land = () => { h.places.set(uid, { ...data, lastGeohashUpdatedAt: serverNow() }); resolve(); };
    }));
    const writing = writeStoredGeohash(A, 'dr5zzzz');
    h.check.mockResolvedValue(OFF);
    await comeBack();
    expect(code(A)).toBe('d');
    later(60_000);
    await act(async () => { land(); await writing; });
    expect(code(A)).toBe('d');
  });
});

it('tries again after a failure, at the next return and at the next start', async () => {
  persistAccessChoice('denied');
  h.check.mockResolvedValue(OFF);
  const offline = async () => { throw Object.assign(new Error('offline'), { code: 'unavailable' }); };
  h.beforeRead = offline;
  await show(A);
  await comeBack();
  expect(code(A)).toBe('dr5ru7k');
  await close();
  later(HOUR);
  h.beforeRead = null;
  await show(A);
  expect(code(A)).toBe('d');
});

it('lets the map store the same area again once location is back on', async () => {
  persistAccessChoice('granted');
  await show(A);
  const persister = createUserLocationGeohashPersister(writeStoredGeohash);
  const fix = { trackingAllowed: true, authUid: A, ownerUid: A, geohash: 'dr5ru7k2qz' };
  await expect(persister.persist(fix)).resolves.toBe('written');
  await expect(persister.persist(fix)).resolves.toBe('skipped');
  h.check.mockResolvedValue(OFF);
  await comeBack();
  expect(code(A)).toBe('d');
  persistAccessChoice('granted');
  await expect(persister.persist(fix)).resolves.toBe('written');
  expect(code(A)).toBe('dr5ru7k');
});

it('does nothing while nobody is signed in', async () => {
  persistAccessChoice('denied');
  signIn(null);
  await show(null);
  expect(h.check).not.toHaveBeenCalled();
  expect(h.reads.count).toBe(0);
});
