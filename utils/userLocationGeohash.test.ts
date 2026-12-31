import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createUserLocationGeohashPersister, storedGeohashWasCut } from './userLocationGeohash';

const authorizedInput = {
  trackingAllowed: true,
  authUid: 'new-account-uid',
  ownerUid: 'new-account-uid',
  geohash: 'dr5ru7k2qz',
};

describe('userLocations geohash persistence ownership', () => {
  it('writes the first authorized GPS geohash for a new account', async () => {
    const writes: Array<{ uid: string; geohash: string }> = [];
    const persister = createUserLocationGeohashPersister(async (uid, geohash) => {
      writes.push({ uid, geohash });
    });

    await expect(persister.persist(authorizedInput)).resolves.toBe('written');
    expect(writes).toEqual([{ uid: 'new-account-uid', geohash: 'dr5ru7k' }]);
  });

  it('serializes concurrent first updates and skips duplicate prefixes', async () => {
    let releaseWrite!: () => void;
    const pendingWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
    let writes = 0;
    const persister = createUserLocationGeohashPersister(async () => {
      writes += 1;
      await pendingWrite;
    });

    const first = persister.persist(authorizedInput);
    const duplicate = persister.persist({ ...authorizedInput, geohash: 'dr5ruzzz' });

    await expect(duplicate).resolves.toBe('skipped');
    expect(writes).toBe(1);
    releaseWrite();
    await expect(first).resolves.toBe('written');
    await expect(persister.persist({ ...authorizedInput, geohash: 'dr5ru111' })).resolves.toBe('skipped');
    expect(writes).toBe(1);
  });

  it('writes again in the same area after location was off, also when a write was still under way', async () => {
    const releases: Array<() => void> = [];
    const persister = createUserLocationGeohashPersister(() => new Promise<void>(resolve => { releases.push(resolve); }));

    const first = persister.persist(authorizedInput);
    storedGeohashWasCut();
    releases[0]();
    await expect(first).resolves.toBe('written');

    const second = persister.persist(authorizedInput);
    expect(releases).toHaveLength(2);
    releases[1]();
    await expect(second).resolves.toBe('written');
    await expect(persister.persist(authorizedInput)).resolves.toBe('skipped');

    storedGeohashWasCut();
    void persister.persist(authorizedInput);
    expect(releases).toHaveLength(3);
  });

  it('keeps a failed write retryable instead of caching an unwritten prefix', async () => {
    let attempts = 0;
    const persister = createUserLocationGeohashPersister(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('permission-denied');
    });

    await expect(persister.persist(authorizedInput)).rejects.toThrow('permission-denied');
    await expect(persister.persist(authorizedInput)).resolves.toBe('written');
    expect(attempts).toBe(2);
  });

  it.each([
    ['location permission is denied', { trackingAllowed: false }],
    ['Auth is null after deletion', { authUid: null }],
    ['the rendered user does not own the Auth session', { authUid: 'different-uid' }],
    ['the owner UID is missing', { ownerUid: null }],
  ])('skips persistence when %s', async (_label, override) => {
    let writes = 0;
    const persister = createUserLocationGeohashPersister(async () => { writes += 1; });

    await expect(persister.persist({ ...authorizedInput, ...override })).resolves.toBe('skipped');
    expect(writes).toBe(0);
  });

  it('treats a recreated account UID as a separate owner even at the same geohash', async () => {
    const writes: string[] = [];
    const persister = createUserLocationGeohashPersister(async uid => { writes.push(uid); });

    await persister.persist({ ...authorizedInput, authUid: 'old-uid', ownerUid: 'old-uid' });
    await persister.persist({ ...authorizedInput, authUid: 'new-uid', ownerUid: 'new-uid' });

    expect(writes).toEqual(['old-uid', 'new-uid']);
  });
});

it('is connected: the app cuts the stored place on every screen, and the map follows the permission', () => {
  const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  expect(read('App.tsx')).toContain('\n  useLocationOff(user?.id ?? null, locationAccess, setLocationAccess);\n');
  const view = read('views/StreetParkingView.tsx');
  expect(view).toContain('createUserLocationGeohashPersister(writeStoredGeohash)');
  expect(view).toContain('\n    allowLocationTrackingRef.current = allowLocationTracking;');
  expect(view).toContain('trackingAllowed: allowLocationTrackingRef.current && locationOffSince() === null,');
  expect(view).not.toContain("'userLocations'");
});
