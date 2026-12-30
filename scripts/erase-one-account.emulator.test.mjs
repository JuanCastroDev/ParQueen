// The operator's erasure command as a real command line against the Auth, Firestore and Storage
// emulators, with made-up accounts only. Part of `npm run test:functions:isolated`.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(new URL('../functions/index.js', import.meta.url));
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const { parseArgs } = require('../scripts/erase-one-account.js');

const PROJECT_ID = process.env.GCLOUD_PROJECT;
const DAY = 24 * 60 * 60 * 1000;
const UID = 'eraseone-target';
const OTHER = 'eraseone-other';
const PHONE = '+15555550142';
const TICKET = 'T-0001';
const SCRIPT = fileURLToPath(new URL('./erase-one-account.js', import.meta.url));
let app;
let db;
let auth;
let bucket;
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

function cli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => resolve({ code, out }));
  });
}
const base = (reason = 'minor') => [`--uid=${UID}`, `--reason=${reason}`, `--ticket=${TICKET}`];
const erase = (reason) => cli([...base(reason), '--apply', `--confirm=ERASE ${UID}`]);

async function remove(query) {
  await Promise.all((await query.get()).docs.map((doc) => db.recursiveDelete(doc.ref)));
}

async function seed({ suspendedDaysAgo = 20 } = {}) {
  await Promise.all([UID, OTHER].map((uid) => auth.deleteUser(uid).catch(() => {})));
  await Promise.all([
    ...[UID, OTHER].flatMap((uid) => ['users', 'accountLifecycle', 'accountDeletionJobs', 'userLocations', 'publicProfiles']
      .map((name) => db.recursiveDelete(db.doc(`${name}/${uid}`)))),
    remove(db.collection('reports').where('reportedUserId', '==', UID)),
    remove(db.collection('rateLimits').where('uid', '==', UID)),
    remove(db.collection('adminAuditLog').where('targetUserId', '==', UID)),
    remove(db.collection('chats').where('participants', 'array-contains', UID)),
  ]);
  const suspendedAt = suspendedDaysAgo === null ? null : Timestamp.fromMillis(Date.now() - suspendedDaysAgo * DAY);
  await auth.createUser({ uid: UID, phoneNumber: PHONE, disabled: suspendedAt !== null });
  await auth.createUser({ uid: OTHER });
  await Promise.all([
    db.doc(`users/${UID}`).set({
      username: 'made_up_driver', ...(suspendedAt ? { status: 'Suspended', productAccessBlocked: true } : { status: 'Active' }),
    }),
    db.doc(`users/${OTHER}`).set({ username: 'someone_else', status: 'Active' }),
    db.doc(`userLocations/${UID}`).set({ geohash: 'dr5r' }),
    db.doc(`userLocations/${OTHER}`).set({ geohash: 'dr5r' }),
    db.doc(`chats/eraseone-chat`).set({ participants: [UID, OTHER] }),
    db.doc(`reports/eraseone-report`).set({ reporterId: OTHER, reportedUserId: UID, status: 'reviewed', reason: 'Spam' }),
    bucket.file(`avatars/${UID}/photo.jpg`).save('not a real photo'),
    ...(suspendedAt ? [db.doc(`users/${UID}/private/moderation`).set({ status: 'Suspended', suspendedAt })] : []),
  ]);
}

const exists = async (path) => (await db.doc(path).get()).exists;
async function expectUntouched() {
  expect(await exists(`users/${UID}`)).toBe(true);
  expect(await exists(`accountLifecycle/${UID}`)).toBe(false);
  expect((await db.collection('adminAuditLog').where('targetUserId', '==', UID).get()).size).toBe(0);
  expect((await auth.getUser(UID)).phoneNumber).toBe(PHONE);
}

beforeAll(() => {
  for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
    expect(process.env[name], 'run under firebase emulators:exec').toMatch(/^(127\.0\.0\.1|localhost):\d+$/);
  }
  expect(PROJECT_ID).toMatch(/^demo-/);
  app = initializeApp({ projectId: PROJECT_ID }, 'erase-one-test');
  db = getFirestore(app);
  auth = getAuth(app);
  bucket = getStorage(app).bucket(`${PROJECT_ID}.appspot.com`);
});
afterAll(async () => { await deleteApp(app); });

describe('what the command accepts', () => {
  it('needs one account, a known reason, a ticket, and the typed confirmation before it erases', () => {
    expect(parseArgs(base())).toMatchObject({ uid: UID, reason: 'minor', ticket: TICKET, apply: false });
    for (const bad of [
      [], ['--uid=a,b', '--reason=minor', `--ticket=${TICKET}`], [`--uid=${UID}`, `--ticket=${TICKET}`],
      [`--uid=${UID}`, '--reason=constructor', `--ticket=${TICKET}`], [`--uid=${UID}`, '--reason=minor', '--ticket=Ann Lee'],
      [...base(), '--uid=another'], [...base(), '--force'], [...base(), '--hold=0'],
      [...base(), '--apply'], [...base(), '--apply', `--confirm=ERASE ${OTHER}`],
    ]) expect(() => parseArgs(bad), bad.join(' ')).toThrow();
  });

  it('never works on the real project while an emulator is configured', async () => {
    const run = await cli(base(), { GCLOUD_PROJECT: 'parkqueen-46475363-ccf36' });
    expect(run).toMatchObject({ code: 1 });
    expect(run.out).toContain('An emulator is configured');
  });
});

describe('when it refuses', () => {
  it.each([
    ['is not suspended', { suspendedDaysAgo: null }, 'minor', 'not suspended'],
    ['was suspended a day ago (under 18)', { suspendedDaysAgo: 1 }, 'minor', '3-day wait'],
    ['was suspended 10 days ago (number gone)', { suspendedDaysAgo: 10 }, 'owner', '14-day wait'],
  ])('leaves an account alone that %s', async (_, options, reason, message) => {
    await seed(options);
    const run = await erase(reason);
    expect(run.code).toBe(1);
    expect(run.out).toContain(message);
    await expectUntouched();
  });

  it.each([
    ['legal hold', { legalHold: true }], ['still open', { status: 'pending' }],
  ])('leaves an account alone while a report is on %s', async (message, change) => {
    await seed();
    await db.doc('reports/eraseone-report').update(change);
    const run = await erase();
    expect(run.code).toBe(1);
    expect(run.out).toContain(message);
    await expectUntouched();
  });

  it('leaves a staff account and an unknown account alone', async () => {
    await seed();
    await auth.setCustomUserClaims(UID, { role: 'moderator' });
    expect((await erase()).out).toContain('staff account');
    await expectUntouched();
    expect(await cli(['--uid=nobody-here', '--reason=owner', `--ticket=${TICKET}`])).toMatchObject({ code: 1 });
  });
});

describe('when it runs', () => {
  beforeEach(() => seed());

  it('changes nothing without --apply, and shows no phone number', async () => {
    const run = await cli(base('owner'));
    expect(run.code).toBe(0);
    expect(run.out).toContain('READY. Nothing was changed.');
    expect(run.out).toContain('Number ends in: 42');
    expect(run.out).not.toContain(PHONE.slice(2, -2));
    await expectUntouched();
  });

  it('erases that account, keeps the report about it, touches nobody else, and can be repeated', async () => {
    const run = await erase();
    expect(run.out).toContain('ERASURE COMPLETE.');
    expect(run.code).toBe(0);
    for (const path of [`users/${UID}`, `users/${UID}/private/moderation`, `userLocations/${UID}`, 'chats/eraseone-chat']) {
      expect(await exists(path), path).toBe(false);
    }
    await expect(auth.getUser(UID)).rejects.toMatchObject({ code: 'auth/user-not-found' });
    expect((await bucket.file(`avatars/${UID}/photo.jpg`).exists())[0]).toBe(false);
    expect((await db.doc(`accountDeletionJobs/${UID}`).get()).data().state).toBe('completed');

    expect((await db.doc('reports/eraseone-report').get()).data().reportedUserId).toBe(UID);
    expect((await db.doc(`users/${OTHER}`).get()).data().username).toBe('someone_else');
    expect(await exists(`userLocations/${OTHER}`)).toBe(true);
    expect((await auth.getUser(OTHER)).uid).toBe(OTHER);
    const log = await db.collection('adminAuditLog').where('targetUserId', '==', UID).get();
    expect(log.docs.map((doc) => doc.data().action).sort()).toEqual(['user.erase.local.complete', 'user.erase.local.start']);

    const again = await erase();
    expect(again).toMatchObject({ code: 0 });
    expect(again.out).toContain('ALREADY COMPLETE');
  });

  it('finishes a deletion that was accepted earlier and stopped halfway', async () => {
    await db.recursiveDelete(db.doc(`users/${UID}`));
    await Promise.all([
      db.doc(`accountLifecycle/${UID}`).set({ decision: 'delete', fenceGeneration: 1, fencedAt: Timestamp.now(), source: 'deleteAccount' }),
      db.doc(`accountDeletionJobs/${UID}`).set({
        state: 'failed', attemptNumber: 1, steps: { userDoc: 'done' }, stepsDone: ['userDoc'], startedAt: Timestamp.now(),
      }),
    ]);
    const run = await erase('owner');
    expect(run.out).toContain('started, not finished');
    expect(run.out).toContain('ERASURE COMPLETE.');
    await expect(auth.getUser(UID)).rejects.toMatchObject({ code: 'auth/user-not-found' });
  });

  it('says so when it could not finish, and leaves the sign-in account for the next run', async () => {
    // Another call holds the lock that serializes deletions.
    await db.doc('adminRoleLock/singleton').set({ ownerOperationId: 'someone', leaseExpiresAt: Timestamp.fromMillis(Date.now() + DAY) });
    const run = await erase();
    await db.doc('adminRoleLock/singleton').delete();
    expect(run.code).toBe(1);
    expect(run.out).toContain('NOT COMPLETE. Run the same command again.');
    expect(run.out).not.toContain('ERASURE COMPLETE');
    expect((await auth.getUser(UID)).disabled).toBe(true);
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
  });
});
