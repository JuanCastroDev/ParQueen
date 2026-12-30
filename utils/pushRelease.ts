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
  let stopped = false;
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

  return {
    release,
    /** Releases, and lets nothing register again until the app is started anew. */
    stop: (): Promise<void> => {
      stopped = true;
      return release();
    },
    stopped: () => stopped,
    settle,
    /** Lets a registration notice that a release was asked for while it was running. */
    mark: () => requests,
  };
}
