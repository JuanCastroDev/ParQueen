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

  it('lets a registration begin after a release, and none after a stop', async () => {
    const { release, quiet, owed } = harness(async () => {});
    await release.release();
    expect([await release.settle(), owed(), release.begin().abandoned()]).toEqual([true, false, false]);

    quiet.mockClear();
    await release.stop();
    expect(quiet).toHaveBeenCalled();
    expect([await release.settle(), owed(), release.begin().abandoned()]).toEqual([true, false, true]);
  });

  it('releases once more when an abandoned registration ends, unless a newer one has the phone', async () => {
    const { release, quiet } = harness(async () => {});
    const first = release.begin();
    expect(await first.end()).toBe(false);
    expect(quiet).not.toHaveBeenCalled();

    await release.release();
    await release.settle();
    quiet.mockClear();
    expect(await first.end()).toBe(true);
    expect(quiet).toHaveBeenCalled();

    await release.settle();
    const newer = release.begin();
    quiet.mockClear();
    expect(await first.end()).toBe(true);
    expect(quiet).not.toHaveBeenCalled();
    expect(newer.abandoned()).toBe(false);
  });
});
