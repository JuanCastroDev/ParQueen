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
    // The phone.
    token: null as string | null,
    issued: 0,
    alive: new Set<string>(),
    apnsRegistered: false,
    muted: false,
    subscribed: false,
    listeners: new Map<string, (event: { value?: string }) => void>(),
    onlineHandlers: [] as Array<() => void>,
    /** Holds the token or the preference write back until released. */
    holdToken: null as null | Promise<void>,
    holdWrite: null as null | Promise<void>,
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
  return { state, issue, drop, requireNetwork, remove };
});

vi.mock('../firebaseConfig', () => ({
  auth: { get currentUser() { return world.state.currentUser; } },
  db: {},
  getFCM: async () => (world.state.platform === 'web' ? {} : null),
}));
vi.mock('../i18n', () => ({ getLang: () => 'en' }));
vi.mock('firebase/auth', () => ({
  signOut: async () => { world.state.currentUser = null; },
  sendPasswordResetEmail: vi.fn(),
}));
vi.mock('firebase/functions', () => ({ getFunctions: vi.fn(), httpsCallable: vi.fn() }));
vi.mock('firebase/firestore', () => {
  const REMOVE = Symbol('deleteField');
  const unlinking = () => {
    if (!world.state.online || world.state.unlink === 'reject') return Promise.reject(new Error('unavailable'));
    return world.state.unlink === 'hang' ? new Promise<never>(() => {}) : null;
  };
  const write = (path: string, values: Record<string, unknown>) => {
    const next = { ...world.state.docs.get(path), ...values };
    for (const [key, value] of Object.entries(next)) if (value === REMOVE) delete next[key];
    world.state.docs.set(path, next);
  };
  return {
    doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
    deleteField: () => REMOVE,
    serverTimestamp: () => null,
    getDoc: async ({ path }: { path: string }) => ({ data: () => world.state.docs.get(path) }),
    setDoc: async ({ path }: { path: string }, values: Record<string, unknown>) => {
      await world.state.holdWrite;
      write(path, values);
    },
    updateDoc: ({ path }: { path: string }, values: Record<string, unknown>) =>
      unlinking() ?? Promise.resolve(write(path, values)),
    deleteDoc: ({ path }: { path: string }) =>
      unlinking() ?? Promise.resolve(void world.state.docs.delete(path)),
  };
});
vi.mock('firebase/messaging', () => ({
  onMessage: () => () => {},
  getToken: async () => {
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
    setPushMuted: async ({ muted }: { muted: boolean }) => { world.state.muted = muted; },
  }),
}));
vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    checkPermissions: async () => ({ receive: 'granted' }),
    requestPermissions: async () => ({ receive: 'granted' }),
    createChannel: async () => {},
    register: async () => {
      world.state.apnsRegistered = true;
      await world.state.holdToken;
      if (!world.state.token) {
        if (!world.state.online) return void world.state.listeners.get('registrationError')?.({});
        world.issue();
      }
      world.state.listeners.get('registration')?.({ value: world.state.token! });
    },
    // Android: asks Firebase to delete the token and reports nothing. iPhone: stops APNs delivery, keeps the token.
    unregister: async () => {
      if (world.state.platform === 'ios') world.state.apnsRegistered = false;
      else if (world.state.online) world.drop();
    },
    addListener: async (name: string, listener: (event: { value?: string }) => void) => {
      world.state.listeners.set(name, listener);
      return { remove: async () => { world.state.listeners.delete(name); } };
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
  for (const handler of world.state.onlineHandlers) handler();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(world.state, {
    online: true, unlink: 'ok', currentUser: null, token: null, issued: 0, apnsRegistered: false, muted: false,
    subscribed: false, holdToken: null, holdWrite: null, holdDelete: null, deleteFails: false,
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

    expect(reaches('driver-a')).toBe(false);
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
    void app.service.stopDevicePush();
    void app.unlink('driver-a');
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

  it.each(['holdToken', 'holdWrite'] as const)('is not undone by a registration still running (%s)', async (hold) => {
    const app = await openApp();
    let release!: () => void;
    world.state[hold] = new Promise<void>(done => { release = done; });
    if (hold === 'holdToken') world.drop();
    const refresh = app.service.refreshGranted('driver-a', true);
    await vi.advanceTimersByTimeAsync(0);

    await refuse(app);
    release();
    await refresh;
    await settle();
    expect(reaches('driver-a')).toBe(false);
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
