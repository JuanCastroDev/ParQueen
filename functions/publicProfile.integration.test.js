'use strict';

// BC-01 against the Firestore and Functions emulators.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { syncPublicProfile } = require('./publicProfile');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

let sequence = 0;
const nextUid = () => `pp_${Date.now()}_${++sequence}`;
const profile = async (uid) => (await db.doc(`publicProfiles/${uid}`).get()).data();
const photo = (path) => `https://firebasestorage.googleapis.com/v0/b/b/o/${encodeURIComponent(path)}?alt=media`;

describe('public profile', () => {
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
