// A signed-out phone must not keep receiving the previous account's alerts. The real log out, registration services,
// lifecycle, native bridge and server targeting run here; the phone, the push service and Firestore are fakes.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { pushTargets } = createRequire(import.meta.url)('../functions/pushTargets.js');

type Platform = 'android' | 'ios' | 'web';

const world = vi.hoisted(() => {
  const state = {
    platform: 'android' as string,
    /** The phone can reach the network. */
    online: true,
    /** How the server-side unlink ends while this is set. */
    unlink: 'ok' as 'ok' | 'reject' | 'hang',
    docs: new Map<string, Record<string, unknown>>(),
    local: new Map<string, string>(),
    currentUser: null as { uid: string } | null,
    holdSignOut: null as null | Promise<void>,
    // The phone.
    token: null as string | null,
    issued: 0,
    alive: new Set<string>(),
    apnsRegistered: false,
    muted: false,
    subscribed: false,
    listeners: new Map<string, Set<(event: { value?: string }) => void>>(),
    onlineHandlers: [] as Array<() => void>,
    /** Each holds one step of a registration back until released. */
    holdListener: null as null | Promise<void>,
    holdRegister: null as null | Promise<void>,
    holdApple: null as null | Promise<void>,
    holdToken: null as null | Promise<void>,
    holdWrite: null as null | Promise<void>,
    holdDeviceRead: null as null | Promise<void>,
    holdDeviceWrite: null as null | Promise<void>,
    registerFails: false,
    /** Every time something turned pushes on while a token still had to be deleted. Must stay empty. */
    slips: [] as string[],
    /** Every write to a list, when it is made. */
    writes: [] as string[],
    /** Reads of a list that belongs to someone who is not signed in. */
    strayReads: 0,
    writeFails: false,
    deviceWriteFails: false,
    /** The account is suspended: the rules let it read and write neither list, only delete its own entry. */
    blocked: false,
    /** Token deletion answers late, or not at all while this is true. */
    holdDelete: null as null | Promise<void>,
    deleteFails: false,
  };
  const issue = () => { state.token = `token-${++state.issued}`; state.alive.add(state.token); };
  const drop = () => { if (state.token) state.alive.delete(state.token); state.token = null; };
  const requireNetwork = () => { if (!state.online) throw new Error('SERVICE_NOT_AVAILABLE'); };
  const remove = async () => {
    await state.holdDelete;
    requireNetwork();
    if (state.deleteFails) throw new Error('INTERNAL_SERVER_ERROR');
    drop();
  };
  const turnsOn = (what: string) => { if (state.local.get('parqueen_push_release_pending_v1') === '1') state.slips.push(what); };
  const tell = (name: string, event: { value?: string }) => { for (const listener of [...state.listeners.get(name) ?? []]) listener(event); };
  return { state, issue, drop, requireNetwork, remove, tell, turnsOn };
});

vi.mock('../firebaseConfig', () => ({
  auth: { get currentUser() { return world.state.currentUser; } },
  db: {},
  getFCM: async () => (world.state.platform === 'web' ? {} : null),
}));
vi.mock('../i18n', () => ({ getLang: () => 'en' }));
vi.mock('firebase/auth', () => ({
  signOut: async () => { await world.state.holdSignOut; world.state.currentUser = null; },
  sendPasswordResetEmail: vi.fn(),
}));
vi.mock('firebase/functions', () => ({ getFunctions: vi.fn(), httpsCallable: vi.fn() }));
vi.mock('firebase/firestore', () => {
  const REMOVE = Symbol('deleteField');
  const unlinking = () => {
    if (!world.state.online || world.state.unlink === 'reject') return Promise.reject(new Error('unavailable'));
    return world.state.unlink === 'hang' ? new Promise<never>(() => {}) : null;
  };
  const denied = () => Object.assign(new Error('permission-denied'), { code: 'permission-denied' });
  // The server decides when a request arrives, by who is signed in then.
  const authorize = (path: string) => { if (world.state.blocked || path.split('/')[1] !== world.state.currentUser?.uid) throw denied(); };
  const write = (path: string, values: Record<string, unknown>) => {
    const next = { ...world.state.docs.get(path), ...values };
    for (const [key, value] of Object.entries(next)) if (value === REMOVE) delete next[key];
    world.state.docs.set(path, next);
  };
  type Ref = { path: string };
  return {
    doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
    deleteField: () => REMOVE,
    serverTimestamp: () => null,
    getDoc: async ({ path }: Ref) => {
      const found = world.state.docs.get(path);
      await world.state.holdDeviceRead;
      return { data: () => found };
    },
    setDoc: async ({ path }: Ref, values: Record<string, unknown>) => {
      const device = path.includes('/devices/');
      world.state.writes.push(path);
      await (device ? world.state.holdDeviceWrite : world.state.holdWrite);
      // The SDK keeps a write made with no network, and sends it when the network returns.
      if (!world.state.online) await new Promise<void>(done => { world.state.onlineHandlers.push(done); });
      if (device ? world.state.deviceWriteFails : world.state.writeFails) throw new Error('unavailable');
      authorize(path);
      if (device) world.state.docs.delete(path);
      write(path, values);
    },
    updateDoc: ({ path }: Ref, values: Record<string, unknown>) =>
      unlinking() ?? Promise.resolve(write(path, values)),
    deleteDoc: ({ path }: Ref) =>
      unlinking() ?? Promise.resolve(void world.state.docs.delete(path)),
    // Reads and commits on the server only, and starts over when something it read has changed.
    runTransaction: async (_db: unknown, body: (tx: unknown) => Promise<void>) => {
      for (;;) {
        await unlinking();
        const read = new Map<string, unknown>();
        const changes: Array<() => void> = [];
        await body({
          get: async ({ path }: Ref) => {
            if (path.split('/')[1] !== world.state.currentUser?.uid) world.state.strayReads++;
            authorize(path);
            read.set(path, world.state.docs.get(path));
            return { data: () => read.get(path) };
          },
          update: ({ path }: Ref, values: Record<string, unknown>) => { changes.push(() => write(path, values)); },
          delete: ({ path }: Ref) => { changes.push(() => world.state.docs.delete(path)); },
        });
        await Promise.resolve();
        if ([...read].some(([path, data]) => world.state.docs.get(path) !== data)) continue;
        for (const change of changes) change();
        return;
      }
    },
  };
});
vi.mock('firebase/messaging', () => ({
  onMessage: () => () => {},
  getToken: async () => {
    world.turnsOn('subscribe');
    await world.state.holdToken;
    // A new subscription gets a new token, as the Firebase web SDK does.
    if (!world.state.token || !world.state.subscribed) {
      world.requireNetwork();
      world.drop();
      world.issue();
      world.state.subscribed = true;
    }
    return world.state.token;
  },
  // The web SDK asks the server first and only then drops the subscription.
  deleteToken: async () => {
    await world.remove();
    world.state.subscribed = false;
    return true;
  },
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => world.state.platform,
    isNativePlatform: () => world.state.platform !== 'web',
  },
  registerPlugin: () => ({
    resetPushToken: () => world.remove(),
    setPushMuted: async ({ muted }: { muted: boolean }) => {
      if (!muted) world.turnsOn('unmute');
      world.state.muted = muted;
    },
  }),
}));
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    checkPermissions: async () => ({ receive: 'granted' }),
    requestPermissions: async () => ({ receive: 'granted' }),
    createChannel: async () => {},
    register: async () => {
      world.turnsOn('register');
      const answer = async () => {
        world.state.apnsRegistered = true;
        if (world.state.registerFails) return world.tell('registrationError', {});
        await world.state.holdToken;
        if (!world.state.token) {
          if (!world.state.online) return world.tell('registrationError', {});
          world.issue();
        }
        world.tell('registration', { value: world.state.token! });
      };
      // The plugin answers before Apple does.
      if (world.state.holdApple) return void world.state.holdApple.then(answer);
      await world.state.holdRegister;
      await answer();
    },
    // Android: asks Firebase to delete the token and reports nothing. iPhone: stops APNs delivery, keeps the token.
    unregister: async () => {
      if (world.state.platform === 'ios') world.state.apnsRegistered = false;
      else if (world.state.online) world.drop();
    },
    addListener: async (name: string, listener: (event: { value?: string }) => void) => {
      await world.state.holdListener;
      const bucket = world.state.listeners.get(name) ?? new Set();
      world.state.listeners.set(name, bucket.add(listener));
      return { remove: async () => { bucket.delete(listener); } };
    },
  },
}));

/** Whether a push the server sends to this account now would be shown on the phone. */
function reaches(uid: string): boolean {
  const { docs } = world.state;
  const prefix = `users/${uid}/devices/`;
  const devices = [...docs].filter(([path]) => path.startsWith(prefix))
    .map(([path, data]) => ({ id: path.slice(prefix.length), data }));
  return pushTargets(docs.get(`users/${uid}/private/preferences`), devices).some(({ token }: { token: string }) => {
    if (!world.state.alive.has(token)) return false;
    if (world.state.platform === 'ios') return world.state.apnsRegistered;
    if (world.state.platform === 'web') return world.state.subscribed && token === world.state.token;
    return !world.state.muted;
  });
}

async function startApp() {
  vi.resetModules();
  const { logoutUser, unlinkFcmTokenBeforeDeletion } = await import('../database');
  const { notificationRegistration } = await import('./notificationRegistration');
  const { createNotificationLifecycle } = await import('./notificationLifecycle');
  const lifecycle = createNotificationLifecycle(notificationRegistration, { onState: vi.fn(), onPayload: vi.fn() });
  return { logoutUser, unlink: unlinkFcmTokenBeforeDeletion, service: notificationRegistration, lifecycle };
}

const signIn = async (app: Awaited<ReturnType<typeof startApp>>, uid: string, alerts: boolean | null) => {
  world.state.currentUser = { uid };
  await app.lifecycle.setUser({ uid, productPreferenceEnabled: alerts });
};

/** Holds one step of a registration back. The result lets it go on. */
type Step = 'holdListener' | 'holdRegister' | 'holdApple' | 'holdToken' | 'holdWrite' | 'holdDeviceRead' | 'holdDeviceWrite' | 'holdDelete' | 'holdSignOut';
function hold(step: Step) {
  let letGo!: () => void;
  world.state[step] = new Promise<void>(done => { letGo = done; });
  return () => { world.state[step] = null; letGo(); };
}

/** Starts a registration that stops at one step; one started later passes it. The result lets the first go on to its end. */
async function park(app: Awaited<ReturnType<typeof startApp>>, step: Step, how: 'refreshGranted' | 'enable' = 'refreshGranted') {
  const letGo = hold(step);
  const run = how === 'enable' ? app.service.enable('driver-a') : app.service.refreshGranted('driver-a', true);
  await vi.advanceTimersByTimeAsync(0);
  world.state[step] = null;
  return async () => { letGo(); await run; await vi.advanceTimersByTimeAsync(0); };
}

/** What the server keeps about this account's phones. */
function records(uid: string) {
  const prefix = `users/${uid}/devices/`;
  return {
    devices: Object.fromEntries([...world.state.docs].filter(([path]) => path.startsWith(prefix))
      .map(([path, data]) => [path.slice(prefix.length), data.token])),
    single: world.state.docs.get(`users/${uid}/private/preferences`)?.fcmToken,
  };
}
const NOTHING = { devices: {}, single: undefined };
const owed = () => world.state.local.get('parqueen_push_release_pending_v1') === '1';

/** Lets background token work and every timeout finish. */
const settle = () => vi.advanceTimersByTimeAsync(60_000);

async function logOut(app: Awaited<ReturnType<typeof startApp>>) {
  const done = app.logoutUser();
  await vi.advanceTimersByTimeAsync(15_000); // Log out has to finish within this, online or not.
  await done;
  await app.lifecycle.setUser(null);
}

async function networkReturns() {
  world.state.online = true;
  for (const handler of [...world.state.onlineHandlers]) handler();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(world.state, {
    online: true, unlink: 'ok', currentUser: null, holdSignOut: null, token: null, issued: 0, apnsRegistered: false, muted: false,
    subscribed: false, holdListener: null, holdRegister: null, holdApple: null, holdToken: null, holdWrite: null, holdDeviceRead: null,
    holdDeviceWrite: null, holdDelete: null, deleteFails: false, registerFails: false, writeFails: false,
    deviceWriteFails: false, blocked: false, slips: [], writes: [], strayReads: 0,
  });
  world.state.docs.clear();
  world.state.local.clear();
  world.state.alive.clear();
  world.state.listeners.clear();
  world.state.onlineHandlers.length = 0;
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => world.state.local.get(key) ?? null,
    setItem: (key: string, value: string) => void world.state.local.set(key, String(value)),
    removeItem: (key: string) => void world.state.local.delete(key),
    clear: () => world.state.local.clear(),
    key: (index: number) => [...world.state.local.keys()][index] ?? null,
    get length() { return world.state.local.size; },
  });
  vi.stubGlobal('window', {
    Notification: {}, PushManager: {}, matchMedia: () => ({ matches: false }),
    addEventListener: (name: string, handler: () => void) => {
      if (name === 'online') world.state.onlineHandlers.push(handler);
    },
  });
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: async () => 'granted' });
  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0', platform: 'Win32', maxTouchPoints: 0,
    serviceWorker: {
      getRegistrations: async () => [{
        pushManager: {
          getSubscription: async () => (world.state.subscribed
            ? { unsubscribe: async () => { world.state.subscribed = false; return true; } }
            : null),
        },
      }],
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(world.state.slips).toEqual([]);
});

describe.each<Platform>(['android', 'ios', 'web'])('%s: signed out after the server could not be unlinked', (platform) => {
  beforeEach(() => { world.state.platform = platform; });

  async function firstDriver() {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    expect(reaches('driver-a')).toBe(true);
    return app;
  }

  it.each(['reject', 'hang'] as const)('stops alerts when the unlink ends in %s', async (unlink) => {
    const app = await firstDriver();
    world.state.unlink = unlink;

    await logOut(app);
    await settle();

    expect(reaches('driver-a')).toBe(false);
  });

  it('stops alerts after a log out with no network, and deletes the token when it returns', async () => {
    const app = await firstDriver();
    const oldToken = world.state.token!;
    world.state.online = false;

    await logOut(app);
    expect(reaches('driver-a')).toBe(false); // already, with no network at all

    await networkReturns();
    expect(reaches('driver-a')).toBe(false);
    if (platform !== 'web') expect(world.state.alive.has(oldToken)).toBe(false);
  });

  it('stays quiet when the app is restarted and the next driver has alerts off', async () => {
    const app = await firstDriver();
    world.state.online = false;
    await logOut(app);

    world.state.online = true;
    const restarted = await startApp();
    await restarted.lifecycle.setUser(null);
    await signIn(restarted, 'driver-b', false);
    await settle();

    expect(reaches('driver-a')).toBe(false);
    expect(reaches('driver-b')).toBe(false);
  });

  it.each([['driver-b'], ['driver-a']])('delivers again once %s turns alerts on', async (uid) => {
    const app = await firstDriver();
    world.state.online = false;
    await logOut(app);
    await networkReturns();

    await signIn(app, uid, true);
    await settle();

    expect(reaches(uid)).toBe(true);
    if (uid !== 'driver-a') expect(reaches('driver-a')).toBe(false);
  });

  it.each(['holdToken', 'holdWrite'] as const)('is not undone by a registration still running (%s)', async (hold) => {
    const app = await firstDriver();
    let release!: () => void;
    world.state[hold] = new Promise<void>(done => { release = done; });
    if (hold === 'holdToken') { world.drop(); world.state.subscribed = false; }
    const refresh = app.service.refreshGranted('driver-a', true); // an app resume, say
    await vi.advanceTimersByTimeAsync(0);

    await logOut(app);
    release();
    await refresh;
    await settle();

    expect([reaches('driver-a'), world.state.subscribed]).toEqual([false, false]);
  });
});

describe.each<Platform>(['android', 'ios', 'web'])('%s: a session that ends without Log out', (platform) => {
  beforeEach(() => { world.state.platform = platform; });

  async function firstDriver() {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    expect(reaches('driver-a')).toBe(true);
    return app;
  }

  // What App does once Firebase reports that no one is signed in.
  async function sessionEnds(app: Awaited<ReturnType<typeof startApp>>) {
    world.state.currentUser = null;
    await app.service.releaseSignedOut();
    await app.lifecycle.setUser(null);
  }

  it('stops alerts when the session is revoked while the app is open', async () => {
    const app = await firstDriver();
    await sessionEnds(app);
    await settle();
    expect(reaches('driver-a')).toBe(false);
  });

  it('stops alerts at the next start when the session ended while the app was closed', async () => {
    await firstDriver();
    const restarted = await startApp();
    await sessionEnds(restarted);
    await settle();
    expect(reaches('driver-a')).toBe(false);
  });

  it('goes quiet with no network, and the next driver gets their own alerts after it returns', async () => {
    const app = await firstDriver();
    world.state.online = false;
    await sessionEnds(app);
    expect(reaches('driver-a')).toBe(false);

    await networkReturns();
    await signIn(app, 'driver-b', true);
    await settle();
    expect(reaches('driver-b')).toBe(true);
    expect(reaches('driver-a')).toBe(false);
  });

  it('does nothing on a phone where no one registered', async () => {
    const app = await startApp();
    await sessionEnds(app);
    await settle();
    expect(world.state.issued).toBe(0);
    expect(world.state.muted).toBe(false);
  });

  it('stays silent while the deletion has not answered, and a late answer does not undo the next driver', async () => {
    const app = await firstDriver();
    let answer!: () => void;
    world.state.holdDelete = new Promise<void>(done => { answer = done; });
    await logOut(app);
    await settle(); // past the deletion timeout
    expect(reaches('driver-a')).toBe(false);

    world.state.holdDelete = null;
    answer();
    await settle();
    await signIn(app, 'driver-b', true);
    await settle();
    expect(reaches('driver-b')).toBe(true);
    expect(reaches('driver-a')).toBe(false);
  });
});

// One install has one token: whoever registered last owns it.
describe.each([
  ['android', ['holdListener', 'holdRegister', 'holdToken', 'holdWrite', 'holdDeviceRead', 'holdDeviceWrite']],
  ['ios', ['holdListener', 'holdRegister', 'holdToken', 'holdWrite', 'holdDeviceRead', 'holdDeviceWrite']],
  ['web', ['holdToken', 'holdWrite', 'holdDeviceRead', 'holdDeviceWrite']],
] as Array<[Platform, Step[]]>)('%s: a registration that ends after the account changed', (platform, steps) => {
  beforeEach(() => { world.state.platform = platform; });

  it.each(steps.flatMap(step => [[step, 'driver-b'], [step, 'driver-a']] as Array<[Step, string]>))('leaves the newer one alone (%s, then %s)', async (step, next) => {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    const goOn = await park(app, step);
    await logOut(app);
    await signIn(app, next, true);
    await settle();
    const token = world.state.token!;
    expect(reaches(next)).toBe(true);

    await goOn();
    await settle();
    expect([reaches(next), world.state.token, owed()]).toEqual([true, token, false]);
    expect(Object.values(records(next).devices)).toEqual([token]);
    if (next !== 'driver-a') expect([reaches('driver-a'), records('driver-a')]).toEqual([false, NOTHING]);
    expect(world.state.strayReads).toBe(0);
  });

  it('leaves the newer entry of the same phone alone when the session had ended without Log out', async () => {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    const goOn = await park(app, 'holdWrite');
    world.state.currentUser = null;
    await app.service.releaseSignedOut();
    await app.lifecycle.setUser(null);
    await settle();
    await signIn(app, 'driver-a', true);
    await settle();
    await goOn();
    await settle();
    expect(reaches('driver-a')).toBe(true);
    expect(Object.values(records('driver-a').devices)).toEqual([world.state.token]);
  });

  it('does not cancel the next driver\'s registration, asked for while the older token was still being deleted', async () => {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    world.state.unlink = 'reject'; // so the old owner stays on record
    const answer = hold('holdDelete');
    await logOut(app);
    world.state.unlink = 'ok';
    void signIn(app, 'driver-b', null); // the choice about alerts has not been read yet
    await vi.advanceTimersByTimeAsync(0);
    void signIn(app, 'driver-b', true);
    await vi.advanceTimersByTimeAsync(0);
    answer();
    await settle();
    expect([reaches('driver-b'), reaches('driver-a'), owed()]).toEqual([true, false, false]);
  });

  it('does not write the entry again while the log out is under way', async () => {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    const goOn = await park(app, 'holdDeviceRead');
    const signOut = hold('holdSignOut');
    const done = app.logoutUser();
    await vi.advanceTimersByTimeAsync(0);
    await goOn();
    signOut();
    await done;
    await settle();
    expect([reaches('driver-a'), records('driver-a')]).toEqual([false, NOTHING]);
  });
});

// The first registration after an update from a version that kept no record of the owner.
describe.each<Platform>(['android', 'ios', 'web'])('%s: a first registration that was still deleting the older token', (platform) => {
  it('does not bring alerts back after a log out with no network', async () => {
    world.state.platform = platform;
    world.issue();
    world.state.apnsRegistered = true;
    world.state.subscribed = true;
    world.state.docs.set('users/driver-a/private/preferences', { fcmToken: world.state.token });
    const app = await startApp();
    world.state.currentUser = { uid: 'driver-a' };
    expect(reaches('driver-a')).toBe(true);
    // Capacitor's own unregister() deletes the token on Android, when it can.
    world.state.online = false;
    const goOn = await park(app, 'holdDelete');
    await logOut(app);
    expect(reaches('driver-a')).toBe(false);
    world.state.registerFails = true;
    await goOn();
    await settle();
    expect([reaches('driver-a'), owed()]).toEqual([false, platform !== 'web']); // a browser needs no network for it
  });
});

// A browser drops its own subscription with no server call, so only a phone can be left holding the token.
describe.each<Platform>(['android', 'ios'])('%s: the token cannot be deleted', (platform) => {
  beforeEach(() => { world.state.platform = platform; });

  it('keeps the old account silent, gives the next one nothing on its token, and recovers', async () => {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    const oldToken = world.state.token!;
    world.state.deleteFails = true;

    await logOut(app);
    await settle();
    await signIn(app, 'driver-b', true);
    await settle();
    expect(reaches('driver-a')).toBe(false);
    expect(reaches('driver-b')).toBe(false);

    world.state.deleteFails = false;
    await app.lifecycle.setUser({ uid: 'driver-b', productPreferenceEnabled: true }); // next start or resume
    await settle();
    expect(world.state.alive.has(oldToken)).toBe(false);
    expect(reaches('driver-b')).toBe(true);
    expect(reaches('driver-a')).toBe(false);
  });
});

// The driver stays signed in here, with alerts on: only the answer of Apple's age check has changed.
describe('iPhone: refused by the age check', () => {
  beforeEach(() => { world.state.platform = 'ios'; });

  async function openApp() {
    const app = await startApp();
    await signIn(app, 'driver-a', true);
    await settle();
    expect(reaches('driver-a')).toBe(true);
    return app;
  }

  // What App does once the answer is "under 18".
  async function refuse(app: Awaited<ReturnType<typeof startApp>>) {
    void app.lifecycle.setUser(null);
    void app.service.stopDevicePush('driver-a');
    await vi.advanceTimersByTimeAsync(0);
  }
  const devices = () => [...world.state.docs.keys()].filter(path => path.startsWith('users/driver-a/devices/'));

  it('stops alerts at once, takes only this phone off the list, and tells the server nothing else', async () => {
    const app = await openApp();
    const token = world.state.token!;
    world.state.docs.set('users/driver-a/devices/other-phone', { token: 'other', paused: false });

    await refuse(app);
    expect(reaches('driver-a')).toBe(false);
    await settle();

    expect([reaches('driver-a'), world.state.alive.has(token), devices()]).toEqual([false, false, ['users/driver-a/devices/other-phone']]);
    expect(world.state.docs.get('users/driver-a/private/preferences')).toEqual({});
    expect(world.state.currentUser).toEqual({ uid: 'driver-a' }); // still signed in, to delete the account
    expect(world.state.apnsRegistered).toBe(true); // and the code for the deletion can reach this phone
  });

  it('is quiet with no network at all, and deletes the token when it returns', async () => {
    const app = await openApp();
    const token = world.state.token!;
    world.state.online = false;

    await refuse(app);
    expect(reaches('driver-a')).toBe(false);
    await networkReturns();
    expect([reaches('driver-a'), world.state.alive.has(token)]).toEqual([false, false]);
  });

  /** Another phone of the same person, on the list. */
  const withOtherPhone = () => { world.state.docs.set('users/driver-a/devices/other-phone', { token: 'other', paused: false }); };
  const ONLY_OTHER = { devices: { 'other-phone': 'other' }, single: undefined };
  const gone = (token: string) => ({ reaches: reaches('driver-a'), alive: world.state.alive.has(token), owed: owed(), apple: world.state.apnsRegistered });
  // Apple's registration is back in the end: the code for deleting the account needs it.
  const DONE = { reaches: false, alive: false, owed: false, apple: true };

  describe('464-01: what a late registration writes', () => {
    it.each([
      ['holdToken', 'refreshGranted'], ['holdWrite', 'refreshGranted'], ['holdDeviceRead', 'refreshGranted'], ['holdDeviceWrite', 'refreshGranted'],
      ['holdWrite', 'enable'],
    ] as const)('does not stay on the server (%s, %s)', async (step, how) => {
      const app = await openApp();
      const token = world.state.token!;
      withOtherPhone();
      const goOn = await park(app, step, how);

      await refuse(app);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(records('driver-a')).toEqual(ONLY_OTHER);
      world.state.writes.length = 0;
      await goOn();
      await settle();
      expect(gone(token)).toEqual(DONE);
      expect(records('driver-a')).toEqual(ONLY_OTHER);
      expect(world.state.writes).toEqual([]);
    });

    it.each(['holdWrite', 'holdDeviceWrite'] as const)('is removed on the next try when the first one fails (%s)', async (step) => {
      const app = await openApp();
      const token = world.state.token!;
      const goOn = await park(app, step);
      await refuse(app);
      await settle();
      world.state.unlink = 'reject';
      await goOn();
      await settle();
      expect(records('driver-a')).not.toEqual(NOTHING);

      world.state.unlink = 'ok';
      await app.service.finishRelease(); // back in the app
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });

    it.each([
      ['holdWrite', 'holdDeviceRead', false], ['holdWrite', 'holdDeviceRead', true],
      ['holdDeviceWrite', 'holdWrite', false], ['holdDeviceWrite', 'holdWrite', true],
      ['holdListener', 'holdToken', false], ['holdListener', 'holdToken', true],
    ] as const)('does not stay when two registrations were running (%s, %s, second ends first: %s)', async (one, two, swapped) => {
      const app = await openApp();
      const token = world.state.token!;
      const ends = [await park(app, one), await park(app, two, 'enable')];
      await refuse(app);
      await vi.advanceTimersByTimeAsync(5_000);
      for (const goOn of swapped ? ends.reverse() : ends) await goOn();
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });

    it('is taken off when the network returns, if the refusal came with none', async () => {
      const app = await openApp();
      const token = world.state.token!;
      const goOn = await park(app, 'holdWrite');
      world.state.online = false;
      await refuse(app);
      void goOn(); // the write is made now, and waits for the network
      await settle();
      expect([reaches('driver-a'), owed()]).toEqual([false, true]);

      await networkReturns();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });
  });

  describe('464-02: a registration with Apple that starts late', () => {
    const OWED = { reaches: false, alive: true, owed: true, apple: false };

    it.each([
      ['holdListener', 'reports an error', 5_000], ['holdListener', 'reports an error', 30_000],
      ['holdListener', 'gets the token', 5_000], ['holdListener', 'gets the token', 30_000],
      ['holdRegister', 'reports an error', 5_000], ['holdRegister', 'reports an error', 30_000],
      ['holdRegister', 'gets the token', 5_000], ['holdRegister', 'gets the token', 30_000],
      ['holdApple', 'reports an error', 5_000], ['holdApple', 'gets the token', 5_000],
    ] as const)('does not bring alerts back while the token still has to be deleted (%s, %s, after %s ms)', async (step, ending, wait) => {
      const app = await openApp();
      const token = world.state.token!;
      const goOn = await park(app, step);
      world.state.online = false;
      await refuse(app);
      await vi.advanceTimersByTimeAsync(wait); // the registration itself gives up after 20 seconds
      expect(gone(token)).toEqual(OWED);

      world.state.registerFails = ending === 'reports an error';
      await goOn();
      expect(gone(token)).toEqual(OWED);
      await settle();
      expect(gone(token)).toEqual(OWED);

      world.state.registerFails = false;
      await networkReturns();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });

    it('does not register, and leaves no listener, once it was given up', async () => {
      const app = await openApp();
      const goOn = await park(app, 'holdListener');
      await vi.advanceTimersByTimeAsync(30_000);
      world.state.apnsRegistered = false;
      await goOn();
      await settle();
      expect(world.state.apnsRegistered).toBe(false);
      expect([...world.state.listeners.entries()].filter(([name, all]) => name.startsWith('registration') && all.size)).toEqual([]);
    });

    it('stays quiet when the write is refused while the token still has to be deleted', async () => {
      const app = await openApp();
      const token = world.state.token!;
      const goOn = await park(app, 'holdWrite');
      Object.assign(world.state, { deleteFails: true, unlink: 'reject', writeFails: true });
      await refuse(app);
      await goOn();
      await settle();
      expect(gone(token)).toEqual(OWED);

      Object.assign(world.state, { deleteFails: false, unlink: 'ok', writeFails: false });
      await app.service.finishRelease();
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });

    it('is quiet again after a restart with no network, although the iPhone registers with Apple at every start', async () => {
      const app = await openApp();
      const token = world.state.token!;
      world.state.online = false;
      await refuse(app);
      await settle();

      const restarted = await startApp();
      world.state.apnsRegistered = true; // AppDelegate, before this code runs
      void restarted.lifecycle.setUser(null); // the age check is running
      await vi.advanceTimersByTimeAsync(0);
      expect(gone(token)).toEqual(OWED);
      await refuse(restarted);
      await networkReturns();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });
  });

  describe('the older single token', () => {
    const preferences = 'users/driver-a/private/preferences';

    it('stays when it is another phone\'s, which may have no entry of its own', async () => {
      const app = await openApp();
      const token = world.state.token!;
      world.state.docs.set(preferences, { fcmToken: 'older-app', notificationRadius: 1 });
      await refuse(app);
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, { devices: {}, single: 'older-app' }]);
      expect(pushTargets(world.state.docs.get(preferences), []).map((target: { token: string }) => target.token)).toEqual(['older-app']);
    });

    it('goes when it is this phone\'s, also if the entry of this phone was never written', async () => {
      world.state.deviceWriteFails = true;
      const app = await openApp();
      expect(records('driver-a')).toEqual({ devices: {}, single: world.state.token });
      const token = world.state.token!;
      await refuse(app);
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });

    it('goes too on a phone that cannot make an id for an entry, and such a phone still gets alerts', async () => {
      vi.stubGlobal('crypto', {});
      const app = await openApp();
      expect(records('driver-a')).toEqual({ devices: {}, single: world.state.token });
      const token = world.state.token!;
      await refuse(app);
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, NOTHING]);
    });

    it('is left behind, dead, when nothing shows any more whose it was', async () => {
      world.state.deviceWriteFails = true;
      await openApp();
      const token = world.state.token!;
      const restarted = await startApp();
      await refuse(restarted);
      await settle();
      expect([gone(token), records('driver-a')]).toEqual([DONE, { devices: {}, single: token }]);
    });
  });

  it('takes a suspended account\'s entry off, though the rules let it change nothing else', async () => {
    const app = await openApp();
    const token = world.state.token!;
    world.state.blocked = true;
    await refuse(app);
    await settle();
    expect(gone(token)).toEqual(DONE);
    expect(records('driver-a').devices).toEqual({});
  });

  it('is not undone by a registration that was waiting for an earlier token to be deleted', async () => {
    const app = await openApp();
    let release!: () => void;
    world.state.holdDelete = new Promise<void>(done => { release = done; });
    void app.service.releaseDevicePush();
    const refresh = app.service.refreshGranted('driver-a', true);
    await vi.advanceTimersByTimeAsync(0);

    await refuse(app);
    release();
    await refresh;
    await settle();
    expect([reaches('driver-a'), devices()]).toEqual([false, []]);
  });

  it.each(['enable', 'refreshGranted'] as const)('lets nothing register afterwards, such as %s that was asked for before', async (start) => {
    const app = await openApp();
    await refuse(app);
    await settle();

    const state = await (start === 'enable' ? app.service.enable('driver-a') : app.service.refreshGranted('driver-a', true));
    await settle();
    expect([state.registration, reaches('driver-a'), devices()]).toEqual(['not_registered', false, []]);
  });

  it('comes back by itself at the next start once Apple answers "18 or older"', async () => {
    const app = await openApp();
    await refuse(app);
    await settle();

    const restarted = await startApp();
    await signIn(restarted, 'driver-a', true);
    await settle();
    expect(reaches('driver-a')).toBe(true);
  });
});

it('a stopped browser registers nothing either', async () => {
  world.state.platform = 'web';
  const app = await startApp();
  await signIn(app, 'driver-a', true);
  await app.service.stopDevicePush();
  await settle();
  expect((await app.service.refreshGranted('driver-a', true)).registration).toBe('not_registered');
  expect(reaches('driver-a')).toBe(false);
});

it('a browser asks for no new subscription after a log out, when a first registration was still deleting the older one', async () => {
  world.state.platform = 'web';
  const app = await startApp();
  world.state.currentUser = { uid: 'driver-a' };
  const goOn = await park(app, 'holdDelete');
  await logOut(app);
  await goOn();
  await settle();
  expect([world.state.issued, world.state.subscribed]).toEqual([0, false]);
});

describe('native halves the fakes stand in for', () => {
  // The delivery effect of the disabled receiver was checked on an Android emulator; this keeps the names in step.
  it('Android deletes the token and mutes the receiver that shows pushes', () => {
    const java = readFileSync('android/app/src/main/java/app/parqueen/DeviceSettingsPlugin.java', 'utf8');
    expect(java).toContain('public void resetPushToken(PluginCall call)');
    expect(java).toContain('public void setPushMuted(PluginCall call)');
    expect(java).toContain('com.google.firebase.iid.FirebaseInstanceIdReceiver');
    expect(java).toContain('setNotificationDelegationEnabled(!muted)');
  });
});
