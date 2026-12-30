import { describe, expect, it, vi } from 'vitest';
import { PUSH_RELEASE_PENDING_KEY } from './notificationOwnership';
import { createPushRelease } from './pushRelease';

function harness(invalidate: () => Promise<unknown>) {
  const local = new Map<string, string>();
  const quiet = vi.fn(async () => {});
  const restore = vi.fn(async () => {});
  const release = createPushRelease({
    quiet, restore, invalidate,
    getLocal: key => local.get(key) ?? null,
    setLocal: (key, value) => { local.set(key, value); },
  });
  return { release, quiet, restore, owed: () => local.get(PUSH_RELEASE_PENDING_KEY) === '1' };
}

describe('taking a phone off push', () => {
  it('goes quiet before release() returns, without waiting for a deletion that never answers', async () => {
    vi.useFakeTimers();
    const { release, quiet, restore, owed } = harness(() => new Promise(() => {}));

    await release.release();
    expect(quiet).toHaveBeenCalled();
    const settled = release.settle();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await settled).toBe(false);
    expect(owed()).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('deletes again when another release is asked for while the first deletion runs', async () => {
    const finish: Array<() => void> = [];
    const invalidate = vi.fn(() => new Promise<void>(done => { finish.push(done); }));
    const { release, restore, owed } = harness(invalidate);

    await release.release();
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
    await release.release(); // a registration finished late and may have made a new token
    finish[0]();
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    expect(owed()).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    finish[1]();

    expect(await release.settle()).toBe(true);
    expect(owed()).toBe(false);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('stays stopped after the token is gone, unlike a release', async () => {
    const { release, quiet, owed } = harness(async () => {});
    await release.release();
    expect([release.stopped(), await release.settle(), owed()]).toEqual([false, true, false]);

    quiet.mockClear();
    await release.stop();
    expect(quiet).toHaveBeenCalled();
    expect([release.stopped(), await release.settle(), owed()]).toEqual([true, true, false]);
  });
});
