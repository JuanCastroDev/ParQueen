'use strict';

// Operator-assisted erasure. Emulators only, synthetic accounts.
// The handlers are called directly, so App Check and the callable transport are not exercised here.

require('./isolatedEmulatorGuard').assertIsolatedEmulator({ services: ['firestore', 'auth', 'storage'] });

const { randomUUID } = require('node:crypto');

const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const {
  adminEraseAccount, adminSuspendUser, adminUnsuspendUser, deleteAccount,
  _suspensionConcurrencyHooks: suspensionHooks,
} = require('./index');
const { HOLD_MS, DAILY_ERASE_LIMIT, _operatorDeletionHooks: operatorHooks } = require('./accountErasureOperator');
const { deployedSource } = require('./operatorDeletionControl');
const { makeAuthenticator, makeActivationKey, trustOf, activationText } = require('./test-fixtures/syntheticOperator');
const { waitForTriggerBacklog } = require('./waitForTriggerBacklog');

const PROJECT = 'demo-parkqueen-parking-fence-iso';
if (process.env.GCLOUD_PROJECT !== PROJECT) {
  throw new Error('Refusing operator erasure tests outside the isolated project');
}
const db = getFirestore();
const auth = getAuth();

const storage = getStorage();
const defaultBucket = storage.bucket.bind(storage);
storage.bucket = (name) => defaultBucket(name ?? `${PROJECT}.appspot.com`);

const nowSeconds = () => Math.floor(Date.now() / 1000);
const uidOf = (label) => `er_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const request = (uid, data, claims = {}) => ({
  data,
  auth: { uid, token: { uid, auth_time: nowSeconds(), ...claims } },
});

let founder;
const securityKey = makeAuthenticator();
const activationKey = makeActivationKey();
// As the admin screen does: an action that needs the security key answers with a challenge, and is sent
// again with the confirmation. The rules around that are in operatorDeletionControl.integration.test.js.
async function call(data, { as = founder, claims = { role: 'admin' } } = {}) {
  const answer = await adminEraseAccount.run(request(as, data, claims));
  if (!answer?.authorization) return answer;
  return adminEraseAccount.run(request(as, { ...data, assertion: securityKey.confirm(answer.authorization) }, claims));
}

// Removed after each test: other suites on this emulator count who else is an administrator.
const admins = [];
const makeAdmin = async (uid) => {
  admins.push(uid);
  await auth.setCustomUserClaims(uid, { role: 'admin' });
};

async function createAdmin(label) {
  const uid = uidOf(label);
  await auth.createUser({ uid });
  await makeAdmin(uid);
  return uid;
}

async function createAccount(label, profile = {}) {
  const uid = uidOf(label);
  await auth.createUser({ uid });
  await db.doc(`users/${uid}`).set({ id: uid, username: uid, status: 'Active', emailVerified: false, ...profile });
  return uid;
}

// Data the erasure removes, and records it keeps without the account's identity.
async function seedData(uid) {
  await Promise.all([
    db.doc(`userLocations/${uid}`).set({ lat: 1, lng: 2 }),
    db.doc(`publicProfiles/${uid}`).set({ displayName: 'x' }),
    db.doc(`usernames/name_${uid}`).set({ uid }),
    db.doc(`parkingSessions/${uid}`).set({ active: false }),
    db.doc(`users/${uid}/private/preferences`).set({ language: 'en' }),
    db.doc(`spots/spot_${uid}`).set({ finderId: uid, status: 'completed' }),
    // As filed through submitReport. Without it screenClientReport marks the report at some later moment.
    db.doc(`reports/report_${uid}`).set({ reporterId: uid, reason: 'spam', requestHash: 'seeded' }),
    db.doc(`moderationLog/mod_${uid}`).set({ userId: uid, text: 'hello', reason: 'kept' }),
    defaultBucket(`${PROJECT}.appspot.com`).file(`avatarUploads/${uid}/a.jpg`).save('x', { resumable: false }),
  ]);
}

// Deployed triggers finish the seeded records some time later: they count the Ping on the profile and rewrite the
// public profile from it. Resolves once both are done, after which another run changes nothing.
async function settled(uid) {
  await waitForTriggerBacklog(db, { timeoutMs: 60_000 });
  await vi.waitFor(async () => {
    expect((await db.doc(`users/${uid}`).get()).get('impactStats.pingsShared')).toBe(1);
    expect((await db.doc(`publicProfiles/${uid}`).get()).get('title')).toBe('Newcomer');
  }, { timeout: 30_000, interval: 100 });
}

// What is left that concerns the account, with its id written as <uid>.
async function remaining(uid) {
  const paths = [
    `users/${uid}`, `users/${uid}/private/preferences`, `userLocations/${uid}`, `publicProfiles/${uid}`,
    `usernames/name_${uid}`, `parkingSessions/${uid}`, `spots/spot_${uid}`,
    `reports/report_${uid}`, `moderationLog/mod_${uid}`,
  ];
  const out = {};
  for (const path of paths) {
    const snap = await db.doc(path).get();
    const data = snap.exists ? snap.data() : null;
    out[path.split(uid).join('<uid>')] = data
      ? Object.fromEntries(Object.entries(data).filter(([, v]) => !(v instanceof Timestamp)))
      : null;
  }
  const [files] = await defaultBucket(`${PROJECT}.appspot.com`).getFiles({ prefix: `avatarUploads/${uid}/` });
  out.files = files.length;
  out.authUser = await auth.getUser(uid).then(() => true, () => false);
  return out;
}

const suspend = (uid, ticket = 'DEL-1') => adminSuspendUser.run(request(founder, {
  userId: uid, reason: `Deletion request ${ticket}: protective hold, not a violation`,
}, { role: 'admin' }));

const endHold = async (uid) => {
  const ref = db.doc(`accountErasureRequests/${uid}`);
  const recorded = (await ref.get()).data();
  await call({ action: 'notice', userId: uid, ticket: recorded.ticket, requestId: recorded.requestId, channel: 'support_conversation' });
  const { requestedAt, notice } = (await ref.get()).data();
  await ref.update({
    requestedAt: Timestamp.fromMillis(requestedAt.toMillis() - HOLD_MS - 1000),
    'notice.recordedAt': Timestamp.fromMillis(notice.recordedAt.toMillis() - HOLD_MS - 1000),
  });
};

async function eligible(label, profile, ticket = 'DEL-1') {
  const uid = await createAccount(label, profile);
  await suspend(uid, ticket);
  await call({ action: 'request', userId: uid, ticket, method: 'carrier_proof' });
  await endHold(uid);
  return uid;
}

// Confirms the request on record, as the founder does after checking status.
const erase = async (uid, ticket = 'DEL-1', options) => call({
  action: 'erase', userId: uid, ticket, confirm: `ERASE ${uid}`,
  requestId: (await requestDoc(uid))?.requestId ?? randomUUID(),
}, options);
const requestDoc = async (uid) => (await db.doc(`accountErasureRequests/${uid}`).get()).data();
const fenced = async (uid) => (await db.doc(`accountLifecycle/${uid}`).get()).exists;
const auditEvents = async (uid) => (await db.collection('adminAuditLog').where('targetUserId', '==', uid).get())
  .docs.map((d) => d.data()).filter((d) => d.action.startsWith('user.erase.'));

async function failing(target, method, when, run) {
  const original = target[method].bind(target);
  target[method] = (...args) => {
    if (when(...args)) throw new Error('injected failure for 5550001111 someone@example.com');
    return original(...args);
  };
  try {
    return await run();
  } finally {
    target[method] = original;
  }
}

const unsuspend = (uid) => adminUnsuspendUser.run(request(founder, { userId: uid }, { role: 'admin' }));
const userDoc = async (uid) => (await db.doc(`users/${uid}`).get()).data();
const signInDisabled = async (uid) => (await auth.getUser(uid)).disabled;

// Runs `during` once, inside the first sign-in lookup of this account. That is after a call has made its
// entry checks and before it has written anything, so another call can be placed exactly in between.
async function atSignInLookup(uid, during, run) {
  const original = auth.getUser.bind(auth);
  let ran = false;
  auth.getUser = async (id) => {
    if (id === uid && !ran) {
      ran = true;
      await during();
    }
    return original(id);
  };
  try {
    return await run();
  } finally {
    auth.getUser = original;
    expect(ran).toBe(true);
  }
}

// Accepts the erasure and stops it before the profile is removed.
const acceptAndInterrupt = (uid) => failing(db, 'recursiveDelete', (ref) => ref.path.startsWith('users/'),
  () => erase(uid).catch((err) => err));

describe('operator erasure', () => {
  beforeEach(async () => {
    founder = await createAdmin('founder');
    process.env.OPERATOR_DELETION_FOUNDER_UID = founder;
    operatorHooks.trust = trustOf(activationKey);
    process.env.OPERATOR_DELETION_ACTIVATION = activationText({ key: activationKey, founderUid: founder, authenticators: [securityKey, makeAuthenticator()] });
    await call({ action: 'recover' });
    await call({ action: 'open' });
  });
  afterEach(async () => {
    delete process.env.OPERATOR_DELETION_FOUNDER_UID;
    delete process.env.OPERATOR_DELETION_ACTIVATION;
    operatorHooks.trust = null;
    await Promise.all(admins.splice(0).map((uid) => auth.deleteUser(uid).catch(() => {})));
  });

  describe('who may call it', () => {
    it('refuses every action while no founder is configured', async () => {
      const uid = await createAccount('off');
      delete process.env.OPERATOR_DELETION_FOUNDER_UID;
      for (const data of [
        { action: 'status', userId: uid },
        { action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' },
        { action: 'erase', userId: uid, ticket: 'DEL-1', confirm: `ERASE ${uid}` },
      ]) {
        await expect(call(data)).rejects.toMatchObject({ code: 'failed-precondition' });
      }
      expect((await requestDoc(uid))).toBeUndefined();
    });

    it('refuses a signed-out caller, a non-admin, another admin and a stale founder session', async () => {
      const uid = await createAccount('who');
      const data = { action: 'status', userId: uid };
      await expect(adminEraseAccount.run({ data })).rejects.toMatchObject({ code: 'unauthenticated' });
      await expect(call(data, { as: uid, claims: {} })).rejects.toMatchObject({ code: 'permission-denied' });
      const other = await createAdmin('other');
      await expect(call(data, { as: other })).rejects.toMatchObject({ code: 'permission-denied' });
      await expect(call(data, { claims: { role: 'admin', auth_time: nowSeconds() - 700 } }))
        .rejects.toMatchObject({ code: 'failed-precondition' });
    });

    it('refuses a founder whose admin role was removed after the token was issued', async () => {
      await auth.setCustomUserClaims(founder, {});
      await expect(call({ action: 'status', userId: 'x1' })).rejects.toMatchObject({ code: 'permission-denied' });
    });
  });

  describe('what it accepts', () => {
    it('names exactly one account and takes no other input', async () => {
      const uid = await createAccount('input');
      const bad = [
        {},
        { action: 'purge', userId: uid },
        { action: 'status' },
        { action: 'status', userId: [uid] },
        { action: 'status', userId: `${uid}/private` },
        { action: 'status', userId: uid, userIds: [uid] },
        { action: 'request', userId: uid, ticket: 'call John', method: 'carrier_proof' },
        { action: 'request', userId: uid, ticket: 'DEL-1', method: 'trust_me' },
        { action: 'constructor', userId: uid },
      ];
      for (const data of bad) {
        await expect(call(data), JSON.stringify(data)).rejects.toMatchObject({ code: 'invalid-argument' });
      }
      expect((await requestDoc(uid))).toBeUndefined();
    });

    it('records a request only for a held, non-staff account that is not the caller', async () => {
      const open = await createAccount('open');
      const ask = (userId, method = 'carrier_proof', ticket = 'DEL-1') =>
        call({ action: 'request', userId, ticket, method });
      await expect(ask(open)).rejects.toMatchObject({ code: 'failed-precondition' });
      await expect(ask(founder)).rejects.toMatchObject({ code: 'failed-precondition' });
      await expect(ask('nobody_here')).rejects.toMatchObject({ code: 'not-found' });

      const staff = await createAccount('staff');
      await auth.setCustomUserClaims(staff, { role: 'moderator' });
      await expect(ask(staff)).rejects.toMatchObject({ code: 'failed-precondition' });

      await suspend(open);
      await expect(ask(open, 'account_email')).rejects.toMatchObject({ code: 'failed-precondition' });
      const first = await ask(open);
      expect(first.request).toMatchObject({ state: 'waiting', method: 'carrier_proof', ticket: 'DEL-1' });
      expect(first.request.eligibleAt - first.request.requestedAt).toBe(HOLD_MS);
      expect((await ask(open)).request.requestedAt).toBe(first.request.requestedAt);
      await expect(ask(open, 'carrier_proof', 'DEL-2')).rejects.toMatchObject({ code: 'already-exists' });
      expect(await auditEvents(open)).toHaveLength(1);
    });

    it('accepts e-mail verification only for an account with a verified address', async () => {
      const uid = await createAccount('email', { emailVerified: true });
      await suspend(uid);
      const out = await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'account_email' });
      expect(out.request.method).toBe('account_email');
    });

    it('keeps the request from client reads', async () => {
      const uid = await createAccount('rules');
      await suspend(uid);
      await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' });
      const token = await auth.createCustomToken(founder, { role: 'admin' });
      const signIn = await fetch(
        `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, returnSecureToken: true }) },
      ).then((r) => r.json());
      const res = await fetch(
        `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/accountErasureRequests/${uid}`,
        { headers: { Authorization: `Bearer ${signIn.idToken}` } },
      );
      expect(res.status).toBe(403);
    });
  });

  describe('a call that arrives after another finished', () => {
    // The window the race above hits only sometimes: the job completes between this
    // call's first read and its sign-in lookup.
    it('says it is done, not that the account is missing', async () => {
      const uid = await eligible('late');
      const job = db.doc(`accountDeletionJobs/${uid}`);
      let finishedElsewhere = false;
      const original = auth.getUser.bind(auth);
      auth.getUser = async (id) => {
        if (id === uid && !finishedElsewhere) {
          finishedElsewhere = true;
          await job.set({ state: 'completed', steps: {}, attemptNumber: 1 });
          await auth.deleteUser(uid);
        }
        return original(id);
      };
      try {
        expect((await erase(uid)).deletion.status).toBe('complete');
      } finally {
        auth.getUser = original;
      }
      expect(finishedElsewhere).toBe(true);
    });
  });

  describe('before anything is erased', () => {
    async function untouched(uid) {
      expect(await fenced(uid)).toBe(false);
      expect((await db.doc(`accountDeletionJobs/${uid}`).get()).exists).toBe(false);
      expect((await db.doc(`users/${uid}`).get()).exists).toBe(true);
    }

    it('needs the matching ticket, the typed confirmation and the full hold', async () => {
      const uid = await createAccount('early');
      await suspend(uid);
      await expect(erase(uid)).rejects.toMatchObject({ code: 'not-found' });
      await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' });
      await expect(erase(uid)).rejects.toThrow(/14-day hold/);
      await endHold(uid);
      await expect(erase(uid, 'DEL-9')).rejects.toMatchObject({ code: 'not-found' });
      for (const confirm of [undefined, 'ERASE', `erase ${uid}`, `ERASE ${founder}`]) {
        await expect(call({ action: 'erase', userId: uid, ticket: 'DEL-1', confirm }))
          .rejects.toMatchObject({ code: 'failed-precondition' });
      }
      await untouched(uid);
    });

    it('refuses once the suspension was lifted, even if the account was suspended again', async () => {
      const uid = await eligible('lifted');
      await adminUnsuspendUser.run(request(founder, { userId: uid }, { role: 'admin' }));
      await expect(erase(uid)).rejects.toThrow(/lifted or replaced/);
      await suspend(uid);
      await expect(erase(uid)).rejects.toThrow(/lifted or replaced/);
      await untouched(uid);
      expect((await requestDoc(uid)).state).toBe('waiting');
    });

    it('cancels on request, restores access, and makes a later request wait again', async () => {
      const uid = await eligible('cancel');
      const cancelled = await call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' });
      expect(cancelled).toMatchObject({ suspended: true, request: { state: 'withdrawn' } });
      await adminUnsuspendUser.run(request(founder, { userId: uid }, { role: 'admin' }));
      expect((await auth.getUser(uid)).disabled).toBe(false);
      expect(await call({ action: 'status', userId: uid })).toMatchObject({ suspended: false });
      await expect(erase(uid)).rejects.toThrow(/withdrawn/);
      await untouched(uid);

      await suspend(uid);
      await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' });
      await expect(erase(uid)).rejects.toThrow(/14-day hold/);
      // The cancelled request stays on record beside the new one.
      const events = (await auditEvents(uid)).map((entry) => entry.action).sort();
      expect(events).toEqual(['user.erase.request', 'user.erase.request', 'user.erase.withdraw']);
    });

    it('never presents a request whose suspension was lifted as waiting to be erased', async () => {
      const uid = await eligible('stale');
      const again = () => call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' });
      expect((await again()).request.holdIntact).toBe(true);
      await adminUnsuspendUser.run(request(founder, { userId: uid }, { role: 'admin' }));
      expect((await call({ action: 'status', userId: uid })).request.holdIntact).toBe(false);
      await expect(again()).rejects.toThrow(/Withdraw it/);
      await suspend(uid);
      await expect(again()).rejects.toThrow(/Withdraw it/);
      await call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' });
      expect((await again()).request).toMatchObject({ state: 'waiting', holdIntact: true });
      await untouched(uid);
    });

    // An edit by hand or a partial restore can leave a request that cannot be carried out. There is always a way on.
    it.each([
      ['does not say how ownership was verified', { method: FieldValue.delete() }],
      ['has an unreadable state', { state: 'waitin' }],
      ['says erasing although no erasure was accepted', { state: 'erasing' }],
    ])('can withdraw a request that %s, and record a new one', async (_label, damage) => {
      const uid = await eligible('damaged');
      await db.doc(`accountErasureRequests/${uid}`).update(damage);
      expect((await call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' })).request.state).toBe('withdrawn');
      expect((await auditEvents(uid)).filter((e) => e.action === 'user.erase.withdraw')).toEqual([expect.objectContaining({ method: damage.method ? null : 'carrier_proof' })]);
      expect((await call({ action: 'request', userId: uid, ticket: 'DEL-2', method: 'carrier_proof' })).request).toMatchObject({ state: 'waiting', ticket: 'DEL-2' });
      await untouched(uid);
    });

    it('cannot withdraw a request whose erasure was accepted, whatever its state was changed to', async () => {
      const uid = await eligible('accepted');
      expect((await acceptAndInterrupt(uid)).message).toMatch(/NOT complete/);
      for (const state of ['erasing', 'waiting', 'waitin']) {
        await db.doc(`accountErasureRequests/${uid}`).update({ state });
        await expect(call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' })).rejects.toThrow(/has started/);
      }
      expect((await erase(uid)).deletion.status).toBe('complete');
    });

    it('refuses a withdrawn request and a target that became staff', async () => {
      const uid = await eligible('withdrawn');
      await call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' });
      await expect(erase(uid)).rejects.toThrow(/withdrawn/);
      await untouched(uid);

      const promoted = await eligible('promoted');
      await makeAdmin(promoted);
      await expect(erase(promoted)).rejects.toThrow(/staff/);
      await untouched(promoted);
    });

    it('allows only a few erasures a day', async () => {
      for (let i = 0; i < DAILY_ERASE_LIMIT; i += 1) await erase(await eligible(`limit${i}`));
      const extra = await eligible('limit_extra');
      await expect(erase(extra)).rejects.toMatchObject({ code: 'resource-exhausted' });
      await untouched(extra);
    });
  });

  describe('restoring access and erasing exclude each other', () => {
    afterEach(() => {
      suspensionHooks.afterLockAcquired = null;
      suspensionHooks.afterAuthRpc = null;
    });

    it('an unsuspend already past its entry check restores nothing once erasure is accepted', async () => {
      const uid = await eligible('x_entry');
      await expect(atSignInLookup(uid, () => acceptAndInterrupt(uid), () => unsuspend(uid)))
        .rejects.toThrow(/being deleted/);
      expect(await fenced(uid)).toBe(true);
      expect(await signInDisabled(uid)).toBe(true);
      expect(await userDoc(uid)).toMatchObject({ status: 'Suspended', productAccessBlocked: true });
    });

    it('erasure is not accepted while an unsuspend is in progress', async () => {
      const uid = await eligible('x_lock');
      let outcome;
      suspensionHooks.afterLockAcquired = async ({ userId }) => {
        if (userId === uid) outcome = await erase(uid).then(() => 'accepted', (err) => err.message);
      };
      await unsuspend(uid);
      expect(outcome).toMatch(/suspension change is in progress/);
      expect(await fenced(uid)).toBe(false);
      expect(await signInDisabled(uid)).toBe(false);
      expect(await userDoc(uid)).toMatchObject({ status: 'Active' });
    });

    it('an unsuspend that finds a deletion underway at completion keeps the access block', async () => {
      const uid = await eligible('x_complete');
      // As the owner\u2019s own deletion would, between the sign-in change and the completion write.
      suspensionHooks.afterAuthRpc = async ({ userId }) => {
        if (userId === uid) await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete' });
      };
      await expect(unsuspend(uid)).rejects.toBeTruthy();
      expect(await userDoc(uid)).toMatchObject({ productAccessBlocked: true });
    });

    it('a retried unsuspend does not hand back sign-in once a deletion is underway', async () => {
      const uid = await eligible('x_retry');
      await failing(auth, 'updateUser', (id) => id === uid, () => expect(unsuspend(uid)).rejects.toBeTruthy());
      expect(await signInDisabled(uid)).toBe(true);
      await expect(erase(uid)).rejects.toThrow(/lifted or replaced|suspension/);
      await expect(atSignInLookup(uid, () => db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete' }),
        () => unsuspend(uid))).rejects.toBeTruthy();
      expect(await signInDisabled(uid)).toBe(true);
    });
  });

  describe('a half-finished unsuspend and a deletion', () => {
    afterEach(() => { suspensionHooks.afterAuthRpc = null; });

    it('does not re-enable sign-in while cleaning up after losing its lock', async () => {
      const uid = await eligible('x_compensate');
      suspensionHooks.afterAuthRpc = async ({ userId }) => {
        if (userId !== uid) return;
        await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete' });
        await db.doc(`users/${uid}/private/suspensionLock`).update({ ownerOperationId: 'someone-else' });
        await auth.updateUser(uid, { disabled: true });
      };
      await expect(unsuspend(uid)).rejects.toBeTruthy();
      expect(await signInDisabled(uid)).toBe(true);
    });
  });

  describe('the deletion accepted is the one that was eligible', () => {
    async function refusedAndUntouched(uid, call_, message) {
      await expect(call_).rejects.toThrow(message);
      expect(await fenced(uid)).toBe(false);
      expect((await db.doc(`accountDeletionJobs/${uid}`).get()).exists).toBe(false);
      expect(await userDoc(uid)).toBeTruthy();
    }

    it('not a request recorded after this call was checked, even under the same ticket', async () => {
      const uid = await eligible('b_replaced');
      const replace = async () => {
        await call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' });
        await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' });
      };
      await refusedAndUntouched(uid, atSignInLookup(uid, replace, () => erase(uid)), /not the request|hold/);
      expect((await requestDoc(uid)).state).toBe('waiting');
    });

    it('not one whose 14 days have not passed when it is accepted', async () => {
      const uid = await eligible('b_hold');
      const restart = () => db.doc(`accountErasureRequests/${uid}`).update({ requestedAt: Timestamp.now() });
      await refusedAndUntouched(uid, atSignInLookup(uid, restart, () => erase(uid)), /14-day hold/);
    });

    it('not one whose sign-in was re-enabled outside the admin screen', async () => {
      const uid = await eligible('b_enabled');
      await auth.updateUser(uid, { disabled: false });
      await refusedAndUntouched(uid, erase(uid), /Suspend the account/);
    });

    it('not an e-mail verified request once the address is no longer verified', async () => {
      const uid = await createAccount('b_email', { emailVerified: true });
      await suspend(uid);
      await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'account_email' });
      await endHold(uid);
      await db.doc(`users/${uid}`).update({ emailVerified: false });
      await refusedAndUntouched(uid, erase(uid), /verified e-mail/);
    });
  });

  // The alerts in docs/OPERATOR_ACCOUNT_DELETION.md filter on these fields. Google Cloud reads them from a line that is
  // one JSON object.
  it('writes one log line per call, for the alerts, without a personal detail', async () => {
    const uid = await createAccount('logged');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    let lines;
    try {
      await call({ action: 'halt' });
      await call({ action: 'status', userId: uid });
      await expect(call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' })).rejects.toThrow(/halted/);
      lines = info.mock.calls.map(([line]) => line);
    } finally {
      info.mockRestore();
    }
    const line = (action, account, outcome, reason) => ({ event: 'operator_deletion', action, account, outcome, reason, source: deployedSource() });
    expect(lines.map((text) => JSON.parse(text))).toEqual([
      line('halt', null, 'done', null),
      line('status', 'er_l***', 'done', null),
      line('request', 'er_l***', 'challenge', null),
      line('request', 'er_l***', 'refused', 'failed-precondition'),
    ]);
    expect(lines.join('')).not.toContain('\n');
  });

  it('logs what is refused before the input is read, and every challenge for the security key', async () => {
    const uid = await createAccount('probe');
    const other = await createAdmin('prober');
    const admin = { role: 'admin' };
    const old = { ...admin, auth_time: nowSeconds() - 700 };
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    let lines;
    try {
      // One after the other: the order of the lines is part of the expectation.
      for (const sent of [
        { data: { action: 'erase', userId: uid } },
        request(uid, { action: 'status', userId: uid }),
        request(other, { action: 'status', userId: uid }, admin),
        request(founder, { action: 'status', userId: uid }, old),
        request(founder, { action: uid }, admin),
        request(founder, null, admin),
      ]) await expect(adminEraseAccount.run(sent)).rejects.toBeTruthy();
      expect((await adminEraseAccount.run(request(founder, { action: 'open' }, admin))).authorization).toBeTruthy();
      lines = info.mock.calls.map(([line]) => line);
    } finally {
      info.mockRestore();
    }
    const refused = (reason) => ({ event: 'operator_deletion', action: null, account: null, outcome: 'refused', reason, source: deployedSource() });
    expect(lines.map((text) => JSON.parse(text))).toEqual([
      refused('unauthenticated'), refused('permission-denied'), refused('permission-denied'), refused('failed-precondition'),
      refused('invalid-argument'), refused('invalid-argument'),
      { event: 'operator_deletion', action: 'open', account: null, outcome: 'challenge', reason: null, source: deployedSource() },
    ]);
    // Nothing the caller sent is repeated.
    expect(lines.join('')).not.toContain(uid);
  });

  describe('confirming a request', () => {
    it('erases only the request the operator was shown', async () => {
      const uid = await eligible('c_shown');
      const shown = (await call({ action: 'status', userId: uid })).request.requestId;
      await call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' });
      const next = (await call({ action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' })).request;
      expect(next.requestId).not.toBe(shown);
      await endHold(uid);
      const confirm = { action: 'erase', userId: uid, ticket: 'DEL-1', confirm: `ERASE ${uid}` };
      await expect(call({ ...confirm, requestId: shown })).rejects.toThrow(/not the request/);
      for (const requestId of [undefined, '', 'DEL-1']) {
        await expect(call({ ...confirm, requestId })).rejects.toMatchObject({ code: 'invalid-argument' });
      }
      expect(await fenced(uid)).toBe(false);
      expect((await call({ ...confirm, requestId: next.requestId })).deletion.status).toBe('complete');
    });
  });

  describe('erasing', () => {
    it('leaves exactly what a self-service deletion leaves, and records no personal data', async () => {
      const own = await createAccount('self');
      await seedData(own);
      await deleteAccount.run(request(own, {}));

      const uid = await eligible('operator');
      await seedData(uid);
      const bystander = await createAccount('bystander');
      await seedData(bystander);
      await settled(bystander);
      const before = await remaining(bystander);

      const out = await erase(uid);
      expect(out.deletion.status).toBe('complete');
      expect(out.request.state).toBe('completed');

      const strip = (value) => JSON.parse(JSON.stringify(value).split(own).join('<uid>').split(uid).join('<uid>'));
      expect(strip(await remaining(uid))).toEqual(strip(await remaining(own)));
      expect(await remaining(bystander)).toEqual(before);

      const events = await auditEvents(uid);
      expect(events.map((e) => e.action).sort()).toEqual(['user.erase.complete', 'user.erase.request', 'user.erase.start']);
      for (const event of events) {
        expect(Object.keys(event).sort())
          .toEqual(['action', 'adminId', 'createdAt', 'method', 'targetType', 'targetUserId', 'ticket']);
      }

      // A repeat of the same call changes nothing and says it is done.
      const again = await erase(uid);
      expect(again.deletion.status).toBe('complete');
      expect(await auditEvents(uid)).toHaveLength(3);
    });

    it.each([
      ['before the profile is removed', () => [db, 'recursiveDelete', (ref) => ref.path.startsWith('users/')]],
      ['after the profile is removed', () => [db, 'collection', (name) => name === 'usernames']],
    ])('resumes after a failure %s, and never reports success in between', async (_label, fault) => {
      const uid = await eligible('resume');
      await seedData(uid);
      const failure = await failing(...fault(), () => erase(uid).then(() => null, (e) => e));
      expect(failure.message).toMatch(/NOT complete/);
      expect(failure.details.status).toBe('partial');
      expect(await auth.getUser(uid)).toBeTruthy();
      expect((await requestDoc(uid)).state).toBe('erasing');
      expect((await call({ action: 'status', userId: uid })).deletion.status).toBe('partial');
      const stored = JSON.stringify([await auditEvents(uid), await requestDoc(uid),
        (await db.doc(`accountDeletionJobs/${uid}`).get()).data()]);
      expect(stored).not.toMatch(/5550001111|someone@example\.com/);
      expect((await auditEvents(uid)).map((e) => e.action)).toContain('user.erase.partial');

      await expect(call({ action: 'withdraw', userId: uid, ticket: 'DEL-1' }))
        .rejects.toMatchObject({ code: 'failed-precondition' });
      // Sign-in is not handed back to a half-erased account.
      await expect(adminUnsuspendUser.run(request(founder, { userId: uid }, { role: 'admin' }))).rejects.toBeTruthy();
      expect((await auth.getUser(uid)).disabled).toBe(true);

      const out = await erase(uid);
      expect(out.deletion.status).toBe('complete');
      expect(out.request.state).toBe('completed');
      expect((await remaining(uid)).authUser).toBe(false);
    });

    it.each([1, 2, 3, 4])('two calls at once erase once and neither claims more than happened (%i)', async () => {
      const uid = await eligible('race');
      await seedData(uid);
      const results = await Promise.allSettled([erase(uid), erase(uid)]);
      const done = results.filter((r) => r.status === 'fulfilled');
      expect(done.length).toBeGreaterThanOrEqual(1);
      for (const result of done) expect(result.value.deletion.status).toBe('complete');
      for (const result of results.filter((r) => r.status === 'rejected')) {
        expect(['already-exists', 'aborted']).toContain(result.reason.code);
      }
      expect((await db.doc(`accountDeletionJobs/${uid}`).get()).data().attemptNumber).toBe(1);
      expect((await requestDoc(uid)).state).toBe('completed');
      expect((await auditEvents(uid)).map((e) => e.action)).not.toContain('user.erase.partial');
    });

    it('finishes a deletion its owner started and could not complete, without a new hold', async () => {
      const uid = await createAccount('owner');
      await seedData(uid);
      await failing(db, 'collection', (name) => name === 'usernames',
        () => expect(deleteAccount.run(request(uid, {}))).rejects.toMatchObject({ code: 'internal' }));

      const recorded = await call({ action: 'request', userId: uid, ticket: 'DEL-7', method: 'carrier_proof' });
      expect(recorded.request).toMatchObject({ method: 'owner_started', state: 'waiting' });
      expect((await erase(uid, 'DEL-7')).deletion.status).toBe('complete');
    });

    it('records completion when the owner deleted the account during the hold', async () => {
      const uid = await eligible('self_first');
      await deleteAccount.run(request(uid, {}));
      const out = await erase(uid);
      expect(out.request.state).toBe('completed');
      expect(out.deletion.status).toBe('complete');
    });

    it('does not report an account whose sign-in was removed by hand as erased', async () => {
      const uid = await eligible('by_hand');
      await auth.deleteUser(uid);
      await expect(erase(uid)).rejects.toThrow(/no longer exists/);
      expect((await db.doc(`users/${uid}`).get()).exists).toBe(true);
    });
  });
});
