import { PUSH_RELEASE_PENDING_KEY } from './notificationOwnership';

/** A token deletion with no network may never answer. It counts as failed and is tried again later. */
const DELETE_TIMEOUT_MS = 10_000;

export interface PushReleaseDependencies {
  /** Stops this phone showing pushes. Local: must work with no network. */
  quiet: () => Promise<unknown>;
  /** Makes the token unusable. Rejects when it could not. */
  invalidate: () => Promise<unknown>;
  /** Undoes quiet() once the token is gone, or before registering again. */
  restore: () => Promise<unknown>;
  getLocal: (key: string) => string | null;
  setLocal: (key: string, value: string) => void;
}

/** This phone on the account's lists (utils/pushDevice). */
export interface PushListDependencies {
  /** The older single token, which delivers by itself. */
  writePreferences: (uid: string, values: { fcmToken: string; notificationsEnabled?: true }) => Promise<void>;
  /** This phone's own entry. */
  device?: {
    id: () => string;
    register: (uid: string, saved: SavedPushDevice, abandoned: () => boolean) => Promise<void>;
    /** Takes off what one registration saved, or without `saved` whatever is there of this phone. */
    forget: (uid: string, saved?: SavedPushDevice) => Promise<void>;
  };
}

export interface SavedPushDevice {
  id: string;
  token: string;
}

const inTime = (work: Promise<unknown>): Promise<boolean> => new Promise(done => {
  const timer = setTimeout(() => done(false), DELETE_TIMEOUT_MS);
  work.then(() => true, () => false).then(result => { clearTimeout(timer); done(result); });
});

/**
 * Taking this phone off push when nobody should receive on it. The server's device list cannot be relied on: it
 * is out of reach offline. So the phone goes quiet first, and the debt stays on record until the token is deleted.
 */
export function createPushRelease(deps: PushReleaseDependencies) {
  let requests = 0;
  /** `requests` when the latest registration began. Still equal: the phone is that registration's. */
  let newest = -1;
  let stopped = false;
  let lastSaved: (() => Promise<unknown>) | null = null;
  /** What still has to come off the server. Kept in memory: a phone refused at the next start asks for it again. */
  const removals = new Set<() => Promise<unknown>>();
  let running: Promise<unknown> = Promise.resolve();
  const owed = () => deps.getLocal(PUSH_RELEASE_PENDING_KEY) === '1';
  const quietly = () => deps.quiet().catch(() => undefined);

  /** Deletes the token if that is still owed. Resolves true once nothing is owed. */
  const settle = (): Promise<boolean> => {
    const attempt = running.then(async () => {
      if (!owed()) return true;
      const began = requests;
      await quietly();
      if (!await inTime(Promise.resolve().then(deps.invalidate))) return false;
      // Asked again meanwhile: a newer token may exist, so the attempt queued behind this one deletes again.
      if (requests !== began) return false;
      deps.setLocal(PUSH_RELEASE_PENDING_KEY, '');
      await deps.restore().catch(() => undefined);
      return true;
    }).catch(() => false);
    running = attempt;
    return attempt;
  };

  /** Returns once the phone is quiet. The deletion carries on, so log out never waits for the network. */
  const release = async (): Promise<void> => {
    requests++;
    deps.setLocal(PUSH_RELEASE_PENDING_KEY, '1');
    await quietly();
    void settle();
  };

  /** Tries everything that is still on the server, and whatever fails again at the next call. */
  const remove = (job?: () => Promise<unknown>) => {
    if (job) removals.add(job);
    for (const next of removals) {
      void inTime(Promise.resolve().then(next)).then(done => { if (done) removals.delete(next); });
    }
  };

  /**
   * A registration begins here, once settle() has answered. A release from then on abandons it: it may change nothing
   * more on the phone, and what it was still writing is taken back once it has arrived. On a stopped phone it is
   * abandoned from the start.
   */
  const begin = () => {
    const asked = stopped ? -1 : (newest = requests);
    const abandoned = () => requests !== asked;
    /** Goes right before each change, with no wait in between. */
    const check = () => { if (abandoned()) throw new Error('push registration abandoned'); };
    const save = async (write: () => Promise<unknown>, takeBack: () => Promise<unknown>) => {
      check();
      lastSaved = takeBack;
      try { await write(); } finally { if (abandoned()) remove(takeBack); }
    };
    return {
      abandoned,
      check,
      /** Puts this phone on the account's lists. */
      list: async (lists: PushListDependencies, uid: string, token: string, enablePreference: boolean) => {
        const { device } = lists;
        const saved = { id: '', token };
        try { saved.id = device?.id() ?? ''; } catch { /* no entry of its own, then: the single token delivers */ }
        const takeBack = async () => device?.forget(uid, saved);
        await save(() => lists.writePreferences(uid, {
          fcmToken: token,
          ...(enablePreference ? { notificationsEnabled: true as const } : {}),
        }), takeBack);
        // The token saved above still delivers if this fails, so nobody waits for it.
        if (saved.id) void save(async () => device?.register(uid, saved, abandoned), takeBack).catch(() => undefined);
      },
      /**
       * Whichever way the registration ended. An abandoned one may have turned the phone on after the release, so it
       * is released again, unless a newer registration has it by now. True when it was abandoned.
       */
      end: async (): Promise<boolean> => {
        if (!abandoned()) return false;
        if (newest !== requests) await release();
        return true;
      },
    };
  };

  return {
    release,
    /**
     * Releases, and lets nothing register again until the app is started anew. `forget` takes the phone off the
     * account's lists.
     */
    stop: (forget?: () => Promise<unknown>): Promise<void> => {
      stopped = true;
      const quiet = release();
      if (lastSaved) removals.add(lastSaved);
      remove(forget);
      return quiet;
    },
    settle,
    /** Tries again whatever is still owed. */
    finish: async (): Promise<void> => {
      remove();
      await settle();
    },
    begin,
  };
}

export type PushRegistrationRun = ReturnType<ReturnType<typeof createPushRelease>['begin']>;
