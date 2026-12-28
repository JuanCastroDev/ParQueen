'use strict';

// BC-01 against the Firestore and Functions emulators.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { syncPublicProfile } = require('./publicProfile');
const { RETIRED_FIELDS, retirePrivateRootFields } = require('./privateRootFields');
const { waitForTriggerBacklog } = require('./waitForTriggerBacklog');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

let sequence = 0;
const nextUid = () => `pp_${Date.now()}_${++sequence}`;
const profile = async (uid) => (await db.doc(`publicProfiles/${uid}`).get()).data();
const photo = (path) => `https://firebasestorage.googleapis.com/v0/b/b/o/${encodeURIComponent(path)}?alt=media`;

describe('public profile', () => {
  beforeAll(() => waitForTriggerBacklog(db), 300_000);

  it('copies only name, approved photo and the title derived from Crowns', async () => {
    const uid = nextUid();
    await db.doc(`users/${uid}`).set({
      fullName: ' Ada L ', username: 'ada', phone: '+15550000000', crowns: 60, title: 'Urban Legend',
      avatarUrl: photo(`avatars/${uid}/a.jpg`),
    });
    await syncPublicProfile(db, uid);
    expect(await profile(uid)).toEqual({ displayName: 'Ada L', title: 'Street Scout', avatarUrl: photo(`avatars/${uid}/a.jpg`) });
  });

  it('drops an unapproved photo, reports without writing on a dry run, and removes a fenced profile', async () => {
    const uid = nextUid();
    await db.doc(`users/${uid}`).set({ fullName: 'B', avatarUrl: photo(`avatarUploads/${uid}/a.jpg`) });
    expect(await syncPublicProfile(db, uid, { dryRun: true })).toEqual({ outcome: expect.any(String) });
    await syncPublicProfile(db, uid);
    expect((await profile(uid)).avatarUrl).toBeNull();
    await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete' });
    await syncPublicProfile(db, uid);
    expect(await profile(uid)).toBeUndefined();
  });

  it('follows the user document through the deployed trigger', async () => {
    const uid = nextUid();
    const poll = { timeout: 30000, interval: 500 };
    await db.doc(`users/${uid}`).set({ fullName: 'First' });
    await expect.poll(async () => (await profile(uid))?.displayName, poll).toBe('First');
    await db.doc(`users/${uid}`).update({ fullName: 'Second' });
    await expect.poll(async () => (await profile(uid))?.displayName, poll).toBe('Second');
    await db.doc(`users/${uid}`).delete();
    await expect.poll(() => profile(uid), poll).toBeUndefined();
  });
});

// PQ447-03.
describe('retiring private root fields', () => {
  const data = async (path) => (await db.doc(path).get()).data();

  it('reports without writing, then moves each value once; a value already moved wins', async () => {
    const uid = nextUid();
    const seenAt = Timestamp.now();
    const root = {
      username: 'ada', crowns: 3, email: 'old@example.com', phone: '+15550000000', _placeholderPw: 'x',
      dob: '1990-01-01', gender: 'f', fcmToken: 'token', lang: 'es', notificationRadius: 900,
      blockedUsers: ['someone'], lastGeohash: 'dr5ru', lastGeohashUpdatedAt: seenAt,
      reportCount: 0, moderationStatus: 'active',
    };
    await db.doc(`users/${uid}`).set(root);
    await db.doc(`users/${uid}/private/account`).set({ email: 'new@example.com' });

    expect((await retirePrivateRootFields(db, uid)).outcome).toBe('would-migrate');
    expect(await data(`users/${uid}`)).toEqual(root);

    expect((await retirePrivateRootFields(db, uid, { apply: true })).outcome).toBe('migrated');
    expect(await data(`users/${uid}`)).toEqual({ username: 'ada', crowns: 3 });
    expect(await data(`users/${uid}/private/account`)).toEqual({ email: 'new@example.com', reportCount: 0, moderationStatus: 'active' });
    expect(await data(`users/${uid}/private/profile`)).toEqual({ dob: '1990-01-01', gender: 'f' });
    // Out-of-range radius is dropped: the owner's next preferences write must still pass the rules.
    expect(await data(`users/${uid}/private/preferences`)).toEqual({ fcmToken: 'token', lang: 'es' });
    expect(await data(`users/${uid}/private/social`)).toEqual({ blockedUsers: ['someone'] });
    expect(await data(`userLocations/${uid}`)).toEqual({ lastGeohash: 'dr5ru', lastGeohashUpdatedAt: seenAt });
    expect((await retirePrivateRootFields(db, uid, { apply: true })).outcome).toBe('clean');
    expect(RETIRED_FIELDS).toEqual(expect.arrayContaining(Object.keys(root).filter((key) => !['username', 'crowns'].includes(key))));
  });

  it('moves legacy suspension details as one set and leaves a fenced account alone', async () => {
    const uid = nextUid();
    await db.doc(`users/${uid}`).set({ status: 'Suspended', suspendedBy: 'admin', suspensionReason: 'reason' });
    await retirePrivateRootFields(db, uid, { apply: true });
    expect(await data(`users/${uid}`)).toEqual({ status: 'Suspended' });
    expect(await data(`users/${uid}/private/moderation`)).toEqual({ suspendedBy: 'admin', suspensionReason: 'reason' });

    const fenced = nextUid();
    await db.doc(`users/${fenced}`).set({ email: 'x@example.com' });
    await db.doc(`accountLifecycle/${fenced}`).set({ decision: 'delete' });
    expect((await retirePrivateRootFields(db, fenced, { apply: true })).outcome).toBe('skipped');
    expect(await data(`users/${fenced}/private/account`)).toBeUndefined();
  });
});
