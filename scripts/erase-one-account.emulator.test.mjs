// The operator's erasure command as a real command line against the Auth, Firestore and Storage
// emulators, with made-up accounts only. Part of `npm run test:functions:isolated`.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(new URL('../functions/index.js', import.meta.url));
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const { parseArgs, operations } = require('../scripts/erase-one-account.js');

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

function cli(args, env = {}, onOutput = null) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } });
    let out = '';
    const add = (chunk) => { out += chunk; onOutput?.(out); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('close', (code) => resolve({ code, out }));
  });
}
const base = (reason = 'minor', ticket = TICKET) => [`--uid=${UID}`, `--reason=${reason}`, `--ticket=${ticket}`];
const erase = (reason, env) => cli([...base(reason), '--apply', `--confirm=ERASE ${UID}`], env);
const record = (reason, ticket) => cli([...base(reason, ticket), '--record', '--notice=sent']);

async function remove(query) {
  await Promise.all((await query.get()).docs.map((doc) => db.recursiveDelete(doc.ref)));
}

const daysAgo = (days) => Timestamp.fromMillis(Date.now() - days * DAY);
const suspension = (days) => ({ status: 'Suspended', suspendedAt: daysAgo(days) });
const paths = {
  user: `users/${UID}`,
  moderation: `users/${UID}/private/moderation`,
  fence: `accountLifecycle/${UID}`,
  job: `accountDeletionJobs/${UID}`,
  request: `accountErasureRequests/${UID}`,
};
const read = async (path) => (await db.doc(path).get()).data();

/** A suspended account and, unless requestDaysAgo is null, the request recorded that long ago. */
async function seed({ suspendedDaysAgo = 20, requestDaysAgo = 15, reason = 'minor', request = {} } = {}) {
  await Promise.all([UID, OTHER].map((uid) => auth.deleteUser(uid).catch(() => {})));
  await Promise.all([
    ...[UID, OTHER].flatMap((uid) => ['users', 'accountLifecycle', 'accountDeletionJobs', 'accountErasureRequests', 'userLocations', 'publicProfiles']
      .map((name) => db.recursiveDelete(db.doc(`${name}/${uid}`)))),
    remove(db.collection('reports').where('reportedUserId', '==', UID)),
    remove(db.collection('reportEvidence').where('reporterId', '==', UID)),
    remove(db.collection('rateLimits').where('uid', '==', UID)),
    remove(db.collection('adminAuditLog').where('targetUserId', '==', UID)),
    remove(db.collection('chats').where('participants', 'array-contains', UID)),
    db.doc('adminRoleLock/singleton').delete(),
  ]);
  const held = suspendedDaysAgo === null ? null : suspension(suspendedDaysAgo);
  await auth.createUser({ uid: UID, phoneNumber: PHONE, disabled: held !== null });
  await auth.createUser({ uid: OTHER });
  await Promise.all([
    db.doc(paths.user).set({
      username: 'made_up_driver', ...(held ? { status: 'Suspended', productAccessBlocked: true } : { status: 'Active' }),
    }),
    db.doc(`users/${OTHER}`).set({ username: 'someone_else', status: 'Active' }),
    db.doc(`userLocations/${UID}`).set({ geohash: 'dr5r' }),
    db.doc(`userLocations/${OTHER}`).set({ geohash: 'dr5r' }),
    db.doc(`chats/eraseone-chat`).set({ participants: [UID, OTHER] }),
    db.doc(`reports/eraseone-report`).set({ reporterId: OTHER, reportedUserId: UID, status: 'reviewed', reason: 'Spam' }),
    bucket.file(`avatars/${UID}/photo.jpg`).save('not a real photo'),
    ...(held ? [db.doc(paths.moderation).set(held)] : []),
    ...(held && requestDaysAgo !== null ? [db.doc(paths.request).set({
      requestId: 'request-1',
      ticket: TICKET,
      reason,
      notice: 'sent',
      state: 'waiting',
      requestedAt: daysAgo(requestDaysAgo),
      requestedBy: 'local-operator',
      holdSuspendedAt: held.suspendedAt,
      ...request,
    })] : []),
  ]);
}

/** A deletion that was accepted earlier and stopped. */
const accepted = (job) => Promise.all([
  db.doc(paths.fence).set({ decision: 'delete', fenceGeneration: 1, fencedAt: Timestamp.now(), source: 'deleteAccount' }),
  db.doc(paths.job).set({ attemptNumber: 1, startedAt: Timestamp.now(), ...job }),
]);

const exists = async (path) => (await db.doc(path).get()).exists;
const records = async () => (await db.collection('adminAuditLog').where('targetUserId', '==', UID).get()).docs.map((doc) => doc.data());
const events = async () => (await records()).map((entry) => entry.action.replace('user.erase.local.', '')).sort();
async function expectUntouched(expectedEvents = []) {
  expect(await exists(paths.user)).toBe(true);
  expect(await exists(paths.fence)).toBe(false);
  expect(await exists(paths.job)).toBe(false);
  expect(await events()).toEqual(expectedEvents);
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
    expect(parseArgs(base())).toMatchObject({ uid: UID, reason: 'minor', ticket: TICKET, action: 'report' });
    expect(parseArgs([...base(), '--record', '--notice=no-contact'])).toMatchObject({ action: 'record', notice: 'no-contact' });
    for (const bad of [
      [], ['--uid=a,b', '--reason=minor', `--ticket=${TICKET}`], [`--uid=${UID}`, `--ticket=${TICKET}`],
      [`--uid=${UID}`, '--reason=constructor', `--ticket=${TICKET}`], [`--uid=${UID}`, '--reason=minor', '--ticket=Ann Lee'],
      [...base(), '--uid=another'], [...base(), '--force'], [...base(), '--hold=0'],
      [...base(), '--apply'], [...base(), '--apply', `--confirm=ERASE ${OTHER}`],
      [...base(), '--record'], [...base(), '--record', '--notice=yes'], [...base(), '--notice=sent'],
      [...base(), '--record', '--notice=sent', '--withdraw'], [...base(), '--record', '--notice=sent', '--apply', `--confirm=ERASE ${UID}`],
    ]) expect(() => parseArgs(bad), bad.join(' ')).toThrow();
  });

  it('never works on the real project while an emulator is configured', async () => {
    const run = await cli(base(), { GCLOUD_PROJECT: 'parkqueen-46475363-ccf36' });
    expect(run).toMatchObject({ code: 1 });
    expect(run.out).toContain('An emulator is configured');
  });
});

// Whether only the last mark is missing is judged by the last step before the sign-in account goes.
it('knows the last step of the erasure', () => {
  const steps = [...readFileSync(new URL('../functions/index.js', import.meta.url), 'utf8').matchAll(/await step\('(\w+)'/g)];
  expect(steps.at(-1)[1]).toBe('storagePublished');
});

describe('the recorded request', () => {
  it('starts the wait when it is recorded, not when the account was suspended', async () => {
    await seed({ requestDaysAgo: null });
    const from = Date.now();
    const run = await record('owner');
    expect(run).toMatchObject({ code: 0 });
    expect(run.out).toContain('REQUEST RECORDED.');
    const stored = await read(paths.request);
    expect(stored).toMatchObject({ ticket: TICKET, reason: 'owner', notice: 'sent', state: 'waiting' });
    expect(stored.requestedAt.toMillis()).toBeGreaterThan(from - 5000);
    expect(stored.holdSuspendedAt).toEqual((await read(paths.moderation)).suspendedAt);
    await expectUntouched(['request']);

    const early = await erase('owner');
    expect(early.code).toBe(1);
    expect(early.out).toContain('14-day wait');
    await expectUntouched(['refused', 'request']);
  });

  it('is not restarted by the same request, nor replaced by another one', async () => {
    await seed({ requestDaysAgo: 10, reason: 'owner' });
    const before = await read(paths.request);
    expect((await record('owner')).out).toContain('ALREADY RECORDED.');
    const other = await record('owner', 'T-0002');
    expect(other.code).toBe(1);
    expect(other.out).toContain('Another request');
    expect(await read(paths.request)).toEqual(before);
    await expectUntouched();
  });

  it('cannot be used after it was withdrawn; a new one waits again', async () => {
    await seed();
    expect((await cli([...base(), '--withdraw'])).out).toContain('REQUEST WITHDRAWN.');
    const run = await erase();
    expect(run.code).toBe(1);
    expect(run.out).toContain('No request');
    expect((await record()).code).toBe(0);
    expect((await erase()).out).toContain('3-day wait');
    await expectUntouched(['refused', 'refused', 'request', 'withdraw']);
  });

  it('ends with the suspension it was recorded under', async () => {
    await seed();
    await db.doc(paths.moderation).set(suspension(1));
    const run = await erase();
    expect(run.code).toBe(1);
    expect(run.out).toContain('suspension was lifted or replaced');
    await expectUntouched(['refused']);
    expect((await record()).code).toBe(0);
    expect((await read(paths.request)).requestId).not.toBe('request-1');
  });

  it.each([
    ['is not suspended', () => seed({ suspendedDaysAgo: null }), 'not suspended'],
    ['is staff', async () => { await seed({ requestDaysAgo: null }); await auth.setCustomUserClaims(UID, { role: 'staff' }); }, 'staff account'],
    ['is already being deleted', async () => { await seed({ requestDaysAgo: null }); await accepted({ state: 'failed' }); }, 'has already started'],
  ])('is not recorded for an account that %s', async (_, prepare, message) => {
    await prepare();
    const run = await record();
    expect(run.code).toBe(1);
    expect(run.out).toContain(message);
    expect(await exists(paths.request)).toBe(false);
    expect(await events()).toEqual([]);
    // A refusal leaves nothing locked: the account can be changed at once.
    const from = Date.now();
    await db.doc(paths.user).set({ status: 'Active' });
    expect(Date.now() - from).toBeLessThan(10_000);
  });
});

describe('when it refuses', () => {
  it.each([
    ['is not suspended', { suspendedDaysAgo: null }, 'minor', 'not suspended'],
    ['was suspended 20 days ago, with a request of today', { requestDaysAgo: 0 }, 'minor', '3-day wait'],
    ['has a request of 10 days ago (number gone)', { requestDaysAgo: 10, reason: 'owner' }, 'owner', '14-day wait'],
    ['has no recorded request', { requestDaysAgo: null }, 'minor', 'No request'],
    ['has a request under another ticket', { request: { ticket: 'T-0002' } }, 'minor', 'No request'],
    ['has a request for another reason', { reason: 'owner' }, 'minor', 'No request'],
  ])('leaves an account alone that %s', async (_, options, reason, message) => {
    await seed(options);
    const run = await erase(reason);
    expect(run.code).toBe(1);
    expect(run.out).toContain(message);
    await expectUntouched(['refused']);
    const [entry] = await records();
    expect(entry.refusals.join()).toMatch(/^[a-z_,]+$/);
    expect(Object.keys(entry).sort()).toEqual(
      ['action', 'adminId', 'attemptId', 'createdAt', 'reason', 'refusals', 'requestId', 'targetType', 'targetUserId', 'ticket']);
  });

  it('does not believe the clock of this computer', async () => {
    await seed({ requestDaysAgo: 0 });
    const ahead = encodeURIComponent(`const Real = Date; globalThis.Date = class extends Real {
      constructor(...args) { if (args.length) super(...args); else super(Real.now() + ${30 * DAY}); }
      static now() { return Real.now() + ${30 * DAY}; }
    };`);
    const run = await erase('minor', { NODE_OPTIONS: `--import=data:text/javascript,${ahead}` });
    expect(run.code).toBe(1);
    expect(run.out).toContain('3-day wait');
    await expectUntouched(['refused']);
  });

  it.each([
    ['legal hold', { legalHold: true }], ['still open', { status: 'pending' }],
  ])('leaves an account alone while a report is on %s', async (message, change) => {
    await seed();
    await db.doc('reports/eraseone-report').update(change);
    const run = await erase();
    expect(run.code).toBe(1);
    expect(run.out).toContain(message);
    await expectUntouched(['refused']);
  });

  it('leaves a staff account and an unknown account alone', async () => {
    await seed();
    await auth.setCustomUserClaims(UID, { role: 'moderator' });
    expect((await erase()).out).toContain('staff account');
    await expectUntouched(['refused']);
    expect(await cli(['--uid=nobody-here', '--reason=owner', `--ticket=${TICKET}`])).toMatchObject({ code: 1 });
  });

  // The first look finds nothing against it. The command then waits for the role lock, which this test
  // holds until the change is made.
  it.each([
    ['a report about it is filed', () => db.doc('reports/eraseone-new').set({ reporterId: OTHER, reportedUserId: UID, status: 'pending' }), 'still open'],
    ['a report by it is put on hold', () => db.doc('reports/eraseone-own').set({ reporterId: UID, reportedUserId: OTHER, status: 'reviewed', legalHold: true }), 'legal hold'],
    ['it is unsuspended', () => Promise.all([
      db.doc(paths.user).update({ status: 'Active', productAccessBlocked: false }),
      db.doc(paths.moderation).set({ status: 'Active' }),
      auth.updateUser(UID, { disabled: false }),
    ]), 'not suspended'],
    ['an unsuspend has begun', () => db.doc(`users/${UID}/private/authIntent`).set({ desiredDisabled: false }), 'not suspended'],
    ['a suspension change is running', () => db.doc(`users/${UID}/private/suspensionLock`).set({ leaseExpiresAt: Timestamp.fromMillis(Date.now() + DAY) }), 'suspension change is running'],
    ['it is suspended anew', () => db.doc(paths.moderation).set(suspension(0)), 'lifted or replaced'],
    ['it becomes staff', () => auth.setCustomUserClaims(UID, { role: 'admin' }), 'staff account'],
    ['the request is withdrawn', () => db.doc(paths.request).update({ state: 'withdrawn' }), 'No request'],
  ])('decides again at acceptance: refused when %s after the first look', async (_, change, message) => {
    await seed();
    await db.doc('adminRoleLock/singleton').set({ ownerOperationId: 'test', leaseExpiresAt: Timestamp.fromMillis(Date.now() + DAY) });
    let changed = null;
    const run = await cli([...base(), '--apply', `--confirm=ERASE ${UID}`], {}, (out) => {
      if (!changed && out.includes('Deletion:')) {
        changed = Promise.resolve(change()).then(() => db.doc('adminRoleLock/singleton').delete());
      }
    });
    await changed;
    await db.doc('reports/eraseone-own').delete();
    expect(run.out).toContain(message);
    expect(run.code).toBe(1);
    await expectUntouched(['refused']);
    expect(await exists('adminRoleLock/singleton')).toBe(false);
  });
});

describe('when it runs', () => {
  beforeEach(() => seed());

  it('changes nothing without --apply, and shows no phone number', async () => {
    const run = await cli(base());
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
    for (const path of [paths.user, paths.moderation, `userLocations/${UID}`, 'chats/eraseone-chat', 'adminRoleLock/singleton']) {
      expect(await exists(path), path).toBe(false);
    }
    await expect(auth.getUser(UID)).rejects.toMatchObject({ code: 'auth/user-not-found' });
    expect((await bucket.file(`avatars/${UID}/photo.jpg`).exists())[0]).toBe(false);
    expect((await read(paths.job)).state).toBe('completed');
    expect(await read(paths.fence)).toMatchObject({ decision: 'delete', fenceGeneration: 1, source: 'deleteAccount' });
    expect((await read(paths.request)).state).toBe('completed');

    expect((await read('reports/eraseone-report')).reportedUserId).toBe(UID);
    expect((await read(`users/${OTHER}`)).username).toBe('someone_else');
    expect(await exists(`userLocations/${OTHER}`)).toBe(true);
    expect((await auth.getUser(OTHER)).uid).toBe(OTHER);
    const log = await records();
    expect(await events()).toEqual(['complete', 'start']);
    expect(new Set(log.map((entry) => entry.attemptId)).size).toBe(1);
    for (const entry of log) {
      expect(entry).toMatchObject({ ticket: TICKET, reason: 'minor', requestId: 'request-1', adminId: 'local-operator' });
      expect(Object.keys(entry).sort()).toEqual(
        ['action', 'adminId', 'attemptId', 'createdAt', 'reason', 'requestId', 'targetType', 'targetUserId', 'ticket']);
    }

    const again = await erase();
    expect(again).toMatchObject({ code: 0 });
    expect(again.out).toContain('ALREADY COMPLETE');
    expect(await events()).toEqual(['complete', 'start']);
  });

  it('finishes a deletion that its owner started, without a request or a wait', async () => {
    await seed({ suspendedDaysAgo: null });
    await db.recursiveDelete(db.doc(paths.user));
    await accepted({ state: 'failed', steps: { userDoc: 'done' }, stepsDone: ['userDoc'] });
    const run = await erase('owner');
    expect(run.out).toContain('started, not finished');
    expect(run.out).toContain('ERASURE COMPLETE.');
    await expect(auth.getUser(UID)).rejects.toMatchObject({ code: 'auth/user-not-found' });
    expect(await events()).toEqual(['complete', 'start']);
    expect(await exists(paths.request)).toBe(false);
  });

  it('changes nothing while another role change or deletion holds the lock', async () => {
    await db.doc('adminRoleLock/singleton').set({ ownerOperationId: 'someone', leaseExpiresAt: Timestamp.fromMillis(Date.now() + DAY) });
    const run = await erase();
    expect((await read('adminRoleLock/singleton')).ownerOperationId).toBe('someone');
    await db.doc('adminRoleLock/singleton').delete();
    expect(run.code).toBe(1);
    expect(run.out).toContain('NOTHING WAS CHANGED.');
    await expectUntouched(['failed']);
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
    expect(await events()).toEqual(['complete', 'failed', 'start']);
  });

  // Between accepting the deletion and carrying it out the lock is free for a moment. Run in this process,
  // so that the role is given at exactly that point.
  it.each(['staff', 'admin'])('deletes nothing when the account is made %s after the deletion was accepted', async (role) => {
    const { deleteAccount } = require('./index.js');
    const { suspensionChangeState } = require('./suspensionAccess.js');
    const { FieldValue } = require('firebase-admin/firestore');
    const here = getAuth();
    let moment = {};
    const act = operations({
      db: getFirestore(), auth: here, suspensionChangeState, Timestamp, FieldValue,
      deleteAccount: { run: async (request) => {
        moment = { fenced: await exists(paths.fence), locked: await exists('adminRoleLock/singleton') };
        await auth.setCustomUserClaims(UID, { role });
        return deleteAccount.run(request);
      } },
    }, parseArgs([...base(), '--apply', `--confirm=ERASE ${UID}`]));
    await expect(act.report().then(act.erase)).rejects.toThrow('NOT COMPLETE. It became a staff account. Remove the role first.\nReason: staff');

    expect(moment).toEqual({ fenced: true, locked: false });
    expect(Object.hasOwn(here, 'getUser')).toBe(false);
    for (const path of [paths.user, paths.moderation, `userLocations/${UID}`, 'chats/eraseone-chat']) expect(await exists(path), path).toBe(true);
    expect((await bucket.file(`avatars/${UID}/photo.jpg`).exists())[0]).toBe(true);
    expect((await auth.getUser(UID)).phoneNumber).toBe(PHONE);
    expect(await exists('adminRoleLock/singleton')).toBe(false);
    expect((await records()).find((entry) => entry.action.endsWith('.failed'))).toMatchObject({ errorCode: 'staff', step: null });

    // It stays so until the role is gone. Then the same command finishes.
    expect((await erase()).out).toContain('staff account');
    expect(await exists(paths.user)).toBe(true);
    await auth.setCustomUserClaims(UID, null);
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
    expect(await exists(paths.user)).toBe(false);
    expect(await events()).toEqual(['complete', 'failed', 'refused', 'start', 'start']);
  });

  it('keeps one record for every failed attempt, without any text from the account', async () => {
    // Evidence in a shape the erasure cannot read: its step "reports" fails each time.
    await db.doc('reportEvidence/eraseone-evidence').set({ reporterId: UID, messages: 5 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const run = await erase();
      expect(run.code).toBe(1);
      expect(run.out).toContain('NOT COMPLETE. Run the same command again.');
      expect(run.out).not.toContain('ERASURE COMPLETE');
    }
    expect((await auth.getUser(UID)).disabled).toBe(true);
    const failed = (await records()).filter((entry) => entry.action.endsWith('.failed'));
    expect(await events()).toEqual(['failed', 'failed', 'start', 'start']);
    expect(new Set(failed.map((entry) => entry.attemptId)).size).toBe(2);
    for (const entry of failed) {
      expect(entry).toMatchObject({ errorCode: 'internal', step: 'reports' });
      expect(Object.keys(entry).sort()).toEqual(
        ['action', 'adminId', 'attemptId', 'createdAt', 'errorCode', 'reason', 'requestId', 'step', 'targetType', 'targetUserId', 'ticket']);
    }
    await db.doc('reportEvidence/eraseone-evidence').delete();
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
    expect(await events()).toEqual(['complete', 'failed', 'failed', 'start', 'start', 'start']);
  });

  it('closes an attempt that was cut off, and goes on', async () => {
    await accepted({ state: 'failed', steps: {} });
    await db.doc('adminAuditLog/eraseone-cut-off').set({
      action: 'user.erase.local.start', targetType: 'user', targetUserId: UID, adminId: 'local-operator',
      reason: 'minor', ticket: TICKET, requestId: 'request-1', attemptId: 'cut-off', createdAt: daysAgo(1),
    });
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
    expect(await events()).toEqual(['complete', 'interrupted', 'start', 'start']);
    expect((await records()).filter((entry) => entry.attemptId === 'cut-off').map((entry) => entry.action).sort())
      .toEqual(['user.erase.local.interrupted', 'user.erase.local.start']);
  });

  it('adds the record of completion that a cut-off attempt never wrote', async () => {
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
    const complete = await db.collection('adminAuditLog').where('action', '==', 'user.erase.local.complete').where('targetUserId', '==', UID).get();
    await complete.docs[0].ref.delete();
    await db.doc(paths.request).update({ state: 'erasing' });

    expect((await cli(base())).out).toContain('ALREADY COMPLETE');
    expect(await events()).toEqual(['start']);
    expect((await erase()).out).toContain('ALREADY COMPLETE');
    expect(await events()).toEqual(['complete', 'start']);
    expect((await read(paths.request)).state).toBe('completed');
  });

  it('waits while a deletion of the account is running', async () => {
    await accepted({ state: 'running', leaseAt: Timestamp.now(), steps: {} });
    const run = await erase();
    expect(run.code).toBe(1);
    expect(run.out).toContain('is running');
    expect((await read(paths.job)).state).toBe('running');
    expect(await events()).toEqual(['refused']);
  });

  it('marks a deletion complete when only that mark was missing', async () => {
    await accepted({ state: 'running', leaseAt: daysAgo(1), steps: { userDoc: 'done', storagePublished: 'done' }, stepsDone: ['storagePublished', 'userDoc'] });
    await db.recursiveDelete(db.doc(paths.user));
    await auth.deleteUser(UID);
    expect((await erase()).out).toContain('ERASURE COMPLETE.');
    expect(await read(paths.job)).toMatchObject({ state: 'completed', status: 'complete', steps: { authUser: 'done' } });
    expect(await events()).toEqual(['complete', 'start']);
  });

  it('does not call it complete when the sign-in is gone but data is left', async () => {
    await accepted({ state: 'failed', steps: { userLocations: 'done' } });
    await auth.deleteUser(UID);
    const run = await erase();
    expect(run.code).toBe(1);
    expect(run.out).toContain('sign-in account is gone');
    expect((await read(paths.job)).state).toBe('failed');
    expect(await exists(paths.user)).toBe(true);
    expect(await events()).toEqual(['refused']);
  });
});
