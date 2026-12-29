'use strict';

// Operator-assisted erasure: activation, control record, security-key confirmation, notices and proof of
// who started a deletion. Emulators only, synthetic accounts and keys. The request rules themselves are in
// accountErasureOperator.integration.test.js.

require('./isolatedEmulatorGuard').assertIsolatedEmulator({ services: ['firestore', 'auth', 'storage'] });

const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');
const { adminEraseAccount, adminSuspendUser, deleteAccount } = require('./index');
const { HOLD_MS, _operatorDeletionHooks: hooks } = require('./accountErasureOperator');
const { CHALLENGE_MS, WINDOW_MS, consumeAssertion, deployedSource, verifyActivation } = require('./operatorDeletionControl');
const { makeAuthenticator, makeActivationKey, trustOf, activationText } = require('./test-fixtures/syntheticOperator');

const PROJECT = 'demo-parkqueen-parking-fence-iso';
if (process.env.GCLOUD_PROJECT !== PROJECT) throw new Error('Refusing operator erasure tests outside the isolated project');
const db = getFirestore(); const auth = getAuth(); const storage = getStorage();
const bucketOf = storage.bucket.bind(storage);
storage.bucket = (name) => bucketOf(name ?? `${PROJECT}.appspot.com`);

const primary = makeAuthenticator('Primary'); const backup = makeAuthenticator('Backup'); const stranger = makeAuthenticator('Stranger');
const activationKey = makeActivationKey();
const nowSeconds = () => Math.floor(Date.now() / 1000);
const uidOf = (label) => `oc_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
const request = (uid, data, claims = {}) => ({ data, auth: { uid, token: { uid, auth_time: nowSeconds(), ...claims } } });
const controlDoc = db.doc('serverControls/operatorDeletion'); const challengeOf = (options) => db.doc(`operatorDeletionChallenges/${options.challenge}`);

let founder; let admins = [];
const raw = (data) => adminEraseAccount.run(request(founder, data, { role: 'admin' }));
const ask = async (data) => (await raw(data)).authorization;
const send = (data, options, { by = primary, ...how } = {}) => raw({ ...data, assertion: by.confirm(options, how) });
const call = async (data, how) => { const answer = await raw(data); return answer.authorization ? send(data, answer.authorization, how) : answer; };
const message = (p) => p.then(() => 'accepted', (e) => e.message);
const activate = (change, o = {}) => { process.env.OPERATOR_DELETION_ACTIVATION = activationText({ key: activationKey, founderUid: founder, authenticators: [primary, backup], change, ...o }); };

async function account(label, profile = {}, user = {}) {
  const uid = uidOf(label);
  await auth.createUser({ uid, ...user });
  await db.doc(`users/${uid}`).set({ id: uid, username: `name_${label}`, status: 'Active', emailVerified: false, ...profile });
  await db.doc(`userLocations/${uid}`).set({ lat: 1, lng: 2 });
  return uid;
}
const suspend = (uid) => adminSuspendUser.run(request(founder, { userId: uid, reason: 'Deletion request DEL-1: protective hold' }, { role: 'admin' }));
const requestRef = (uid) => db.doc(`accountErasureRequests/${uid}`);
const record = async (uid, method = 'carrier_proof') => (await call({ action: 'request', userId: uid, ticket: 'DEL-1', method })).request;
const notice = async (uid, extra = { action: 'notice', channel: 'support_conversation' }) => call({ userId: uid, ticket: 'DEL-1', requestId: (await requestRef(uid).get()).data().requestId, ...extra });
const age = async (uid, { hold = HOLD_MS + 1000, told = HOLD_MS + 1000 } = {}) => {
  const { requestedAt, notice: n } = (await requestRef(uid).get()).data();
  await requestRef(uid).update({ requestedAt: Timestamp.fromMillis(requestedAt.toMillis() - hold), ...(n && { 'notice.recordedAt': Timestamp.fromMillis(n.recordedAt.toMillis() - told) }) });
};
async function eligible(label, profile, user) { const uid = await account(label, profile, user); await suspend(uid); await record(uid); await notice(uid); await age(uid); return uid; }
const eraseInput = async (uid) => ({ action: 'erase', userId: uid, ticket: 'DEL-1', requestId: (await requestRef(uid).get()).data().requestId, confirm: `ERASE ${uid}` });
const erase = async (uid, how) => call(await eraseInput(uid), how);
const untouched = async (uid) => {
  expect((await db.doc(`accountLifecycle/${uid}`).get()).exists).toBe(false);
  expect((await db.doc(`accountDeletionJobs/${uid}`).get()).exists).toBe(false);
  expect((await db.doc(`userLocations/${uid}`).get()).exists).toBe(true);
};
const controlEvents = async () => (await db.collection('adminAuditLog').where('adminId', '==', founder).get()).docs.map((d) => d.data()).filter((d) => d.action.startsWith('operatorDeletion.'));

// Stops a deletion after its first steps, as a fault would.
async function interrupted(run) {
  const original = db.collection.bind(db);
  db.collection = (name) => { if (name === 'usernames') throw new Error('injected'); return original(name); };
  try { await run().then(() => { throw new Error('was not interrupted'); }, () => {}); } finally { db.collection = original; }
}

describe('operator erasure control', () => {
  beforeEach(async () => {
    founder = uidOf('founder'); admins = [founder];
    await auth.createUser({ uid: founder }); await auth.setCustomUserClaims(founder, { role: 'admin' });
    process.env.OPERATOR_DELETION_FOUNDER_UID = founder; hooks.trust = trustOf(activationKey);
    activate(); await call({ action: 'recover' }); await call({ action: 'open' });
  });
  afterEach(async () => {
    delete process.env.OPERATOR_DELETION_FOUNDER_UID; delete process.env.OPERATOR_DELETION_ACTIVATION; hooks.trust = null;
    await Promise.all([controlDoc.delete(), ...admins.map((uid) => auth.deleteUser(uid).catch(() => {}))]);
  });

  describe('a security key confirms each action (IR-B1)', () => {
    it('does nothing for the phone session alone', async () => {
      const uid = await eligible('sms');
      const answer = await raw(await eraseInput(uid));
      expect(Object.keys(answer)).toEqual(['authorization']);
      expect(answer.authorization).toMatchObject({ rpId: 'localhost', userVerification: 'required', allowCredentials: [{ id: primary.id }, { id: backup.id }] });
      await untouched(uid);
      const other = await account('sms2'); await suspend(other);
      await raw({ action: 'request', userId: other, ticket: 'DEL-1', method: 'carrier_proof' });
      expect((await requestRef(other).get()).exists).toBe(false);
      await raw({ action: 'open' }); expect((await controlEvents()).filter((e) => e.action === 'operatorDeletion.open')).toHaveLength(1);
    });
    it('refuses another key, site, person check, synced key, and a signature that is not the key’s', async () => {
      const uid = await eligible('bad'); const input = await eraseInput(uid);
      const attempts = [{ by: stranger }, { by: stranger, as: primary.id }, { origin: 'https://parqueen.example' }, { rpId: 'parqueen.example' }, { userVerified: false }, { synced: true }];
      for (const how of attempts) expect(await message(ask(input).then((o) => send(input, how.rpId ? { ...o, rpId: how.rpId } : o, (({ rpId: _r, ...rest }) => rest)(how))))).toMatch(/not accepted/);
      const options = await ask(input); const forged = primary.confirm(options); forged.response.signature = forged.response.signature.slice(0, -6) + 'AAAAAA';
      expect(await message(raw({ ...input, assertion: forged }))).toMatch(/not accepted/);
      for (const junk of [null, {}, 'yes', { id: primary.id }, { id: 'constructor' }]) { await ask(input); expect(await message(raw({ ...input, assertion: junk }))).toMatch(/not accepted/); }
      await untouched(uid);
      expect((await erase(uid, { by: backup })).deletion.status).toBe('complete');
    });
    it('uses a confirmation once, for that exact action, for five minutes', async () => {
      const uid = await eligible('once'); const other = await eligible('once2'); const input = await eraseInput(uid);
      const o1 = await ask(input); expect(await message(send(await eraseInput(other), o1))).toMatch(/not accepted/); await untouched(other);
      expect(await message(send(input, o1))).toMatch(/not accepted/); // spent by the attempt above
      // Its life is part of what is signed: an edited record no longer matches.
      const o2 = await ask(input); await challengeOf(o2).update({ expiresAt: Date.now() + 86400000 }); expect(await message(send(input, o2))).toMatch(/not accepted/);
      const late = await ask(input); const { nonce: _n, ...rest } = (await challengeOf(late).get()).data(); expect(rest.expiresAt - Date.now()).toBeLessThanOrEqual(CHALLENGE_MS);
      const active = verifyActivation({ text: process.env.OPERATOR_DELETION_ACTIVATION, trust: hooks.trust, now: Date.now(), project: PROJECT, founderUid: founder, sourceSha256: deployedSource() });
      const expired = await consumeAssertion(db, { uid: founder, input, assertion: primary.confirm(late), active, now: rest.expiresAt }).catch((e) => e); expect(expired.reason).toBe('challenge-expired');
      const kept = process.env.OPERATOR_DELETION_ACTIVATION;
      const o3 = await ask(input); activate((p) => { p.activationId = 'another-activation'; }); expect(await message(send(input, o3))).toMatch(/not accepted/); process.env.OPERATOR_DELETION_ACTIVATION = kept;
      await untouched(uid);
      const good = await ask(input); const results = await Promise.allSettled([send(input, good), send(input, good)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const o of [o1, o2, late, o3, good]) expect((await challengeOf(o).get()).exists).toBe(false);
    });
    it('records which key confirmed what, and nothing personal', async () => {
      const uid = await eligible('audit', { username: 'private-name' }, { phoneNumber: '+12125550147' }); await erase(uid, { by: backup });
      const events = await controlEvents(); const confirmed = events.filter((e) => e.action === 'operatorDeletion.confirmed' && e.targetUserId === uid);
      expect(confirmed.map((e) => e.purpose).sort()).toEqual(['erase', 'notice', 'request']);
      expect(confirmed.find((e) => e.purpose === 'erase')).toMatchObject({ credentialId: backup.id, label: 'Backup', challenge: expect.any(String), inputSha256: expect.any(String), activationSha256: expect.any(String) });
      expect(JSON.stringify(events)).not.toMatch(/private-name|5550147/);
    });
  });

  describe('activation is bound to the reviewed deployment (IR-B2)', () => {
    it('prepares and erases nothing without a valid activation, and still lets the founder stop', async () => {
      const uid = await eligible('inactive'); const input = await eraseInput(uid);
      const invalid = { missing: () => { delete process.env.OPERATOR_DELETION_ACTIVATION; }, source: () => activate((p) => { p.sourceSha256 = 'a'.repeat(64); }), expired: () => activate((p) => { p.issuedAt = new Date(Date.now() - 2000).toISOString(); p.expiresAt = new Date(Date.now() - 1000).toISOString(); }),
        founder: () => activate((p) => { p.founderUid = 'someone'; }), key: () => activate(() => {}, { key: makeActivationKey() }), revoked: () => { hooks.trust = trustOf({ ...activationKey, status: 'revoked' }); activate(); }, shipped: () => { hooks.trust = null; activate(); } };
      for (const [name, make] of Object.entries(invalid)) {
        hooks.trust = trustOf(activationKey); make();
        for (const data of [input, { action: 'open' }, { action: 'recover' }, { action: 'request', userId: uid, ticket: 'DEL-1', method: 'carrier_proof' }]) expect(await message(raw(data)), name).toMatch(/not activated/);
        expect(await raw({ action: 'status', userId: uid }), name).toMatchObject({ active: false, control: { state: 'closed' }, request: { state: 'waiting' } });
      }
      await untouched(uid);
      expect((await raw({ action: 'halt' })).control.state).toBe('halted');
      expect((await raw({ action: 'withdraw', userId: uid, ticket: 'DEL-1' })).request.state).toBe('withdrawn');
    });
    it('refuses a request from before a restore, however old it looks', async () => {
      const uid = await eligible('epoch'); activate((p) => { p.dataEpoch = 2; });
      await call({ action: 'open' }); expect(await message(erase(uid))).toMatch(/predates a restore/); await untouched(uid);
      await raw({ action: 'withdraw', userId: uid, ticket: 'DEL-1' }); await record(uid); expect(await message(erase(uid))).toMatch(/14-day hold/);
    });
    it('uses a longer hold from the approved procedure for new requests', async () => {
      activate((p) => { p.procedure.holdDays = 21; }); await call({ action: 'open' });
      const uid = await account('longer'); await suspend(uid); const r = await record(uid);
      expect(r.eligibleAt - r.requestedAt).toBe(21 * 86400000); await notice(uid); await age(uid); expect(await message(erase(uid))).toMatch(/21-day hold/);
    });
  });

  describe('the control record (IR-B4)', () => {
    it('erases only while open; closing needs no key and opening does', async () => {
      const uid = await eligible('window');
      expect((await raw({ action: 'close' })).control.state).toBe('closed'); expect(await message(erase(uid))).toMatch(/window is closed/);
      expect((await raw({ action: 'control' })).control).toEqual({ state: 'closed', until: null });
      const { control } = await call({ action: 'open' }); expect(control.state).toBe('open'); expect(control.until - Date.now()).toBeLessThanOrEqual(WINDOW_MS);
      const { changedAt } = (await controlDoc.get()).data();
      await controlDoc.update({ changedAt: Timestamp.fromMillis(changedAt.toMillis() - WINDOW_MS), expiresAt: Timestamp.fromMillis(changedAt.toMillis()) });
      expect(await message(erase(uid))).toMatch(/window is closed/); await untouched(uid);
    });
    it('fails closed when the record is missing, edited, restored or unreadable, until a confirmed recovery', async () => {
      const uid = await eligible('unverifiable'); const open = (await controlDoc.get()).data();
      const ago = (ms) => Timestamp.fromMillis(Date.now() - ms);
      for (const [name, change, text] of [['deleted', () => controlDoc.delete(), /missing or unreadable/], ['edited', () => controlDoc.set({ enabled: true }), /missing or unreadable/], ['longer', () => controlDoc.update({ expiresAt: Timestamp.fromMillis(Date.now() + 86400000) }), /missing or unreadable/],
        ['restored', () => controlDoc.set({ ...open, changedAt: ago(3 * 3600000), expiresAt: ago(2 * 3600000) }), /window is closed/], ['other activation', () => controlDoc.set({ ...open, activationSha256: 'b'.repeat(64) }), /window is closed/]]) {
        await change(); expect(await message(erase(uid)), name).toMatch(text);
        if (/missing/.test(text.source)) { expect(await message(call({ action: 'open' })), name).toMatch(/missing or unreadable/); await raw({ action: 'close' }); expect(await message(call({ action: 'open' })), name).toMatch(/missing or unreadable/); }
        await controlDoc.set(open);
      }
      const read = controlDoc.constructor.prototype.get; controlDoc.constructor.prototype.get = function get(...a) { if (this.path === controlDoc.path) throw new Error('unavailable'); return read.apply(this, a); };
      try { expect(await message(erase(uid))).toMatch(/could not be read/); } finally { controlDoc.constructor.prototype.get = read; }
      await untouched(uid);
      await controlDoc.delete(); expect((await call({ action: 'recover' })).control.state).toBe('closed'); await call({ action: 'open' }); expect((await erase(uid)).deletion.status).toBe('complete');
    });
    it('halts at once without a key, by the button or by hand; only a confirmed recovery lifts it, to closed', async () => {
      const uid = await eligible('halt'); const fresh = await account('halt2'); await suspend(fresh);
      for (const halt of [() => raw({ action: 'halt' }), () => controlDoc.set({ halt: true })]) {
        await halt();
        expect(await message(erase(uid))).toMatch(/halted/); expect(await message(record(fresh))).toMatch(/halted/); expect(await message(call({ action: 'open' }))).toMatch(/halted/);
        expect((await raw({ action: 'close' })).control.state).toBe('halted');
        expect((await call({ action: 'recover' })).control.state).toBe('closed'); expect(await message(erase(uid))).toMatch(/window is closed/); await call({ action: 'open' });
      }
      await untouched(uid);
      expect((await controlEvents()).filter((e) => e.action === 'operatorDeletion.halt')).toEqual([expect.objectContaining({ from: 'open', to: 'halted' })]);
    });
    it('a halt during an erasure stops the next step; recovery resumes it without a new hold', async () => {
      const uid = await eligible('midway'); const original = db.recursiveDelete.bind(db); let halted = false;
      db.recursiveDelete = async (ref, ...rest) => { const out = await original(ref, ...rest); if (ref.path === `users/${uid}`) { halted = true; await raw({ action: 'halt' }); } return out; };
      try { expect(await message(erase(uid))).toMatch(/NOT complete/); } finally { db.recursiveDelete = original; }
      expect(halted).toBe(true);
      expect((await db.doc(`accountDeletionJobs/${uid}`).get()).data()).toMatchObject({ state: 'failed', steps: { userDoc: 'done', usernames: 'error' } });
      expect((await auth.getUser(uid)).disabled).toBe(true);
      expect(await message(erase(uid))).toMatch(/halted/); await call({ action: 'recover' }); expect(await message(erase(uid))).toMatch(/window is closed/);
      await call({ action: 'open' }); expect((await erase(uid)).deletion.status).toBe('complete');
    });
    it('a halt just before the sign-in is removed keeps it', async () => {
      const uid = await eligible('lastmoment'); const original = storage.bucket; const revoke = auth.revokeRefreshTokens.bind(auth); let calls = 0; auth.revokeRefreshTokens = async (id) => { calls += 1; return revoke(id); };
      const ref = db.doc(`accountDeletionJobs/${uid}`); const seen = ref.onSnapshot(() => {}); seen();
      const update = ref.constructor.prototype.update; ref.constructor.prototype.update = async function update_(data, ...rest) { const out = await update.call(this, data, ...rest); if (this.path === ref.path && data['steps.storagePublished'] === 'done') await controlDoc.set({ halt: true }); return out; };
      try { expect(await message(erase(uid))).toMatch(/NOT complete/); } finally { ref.constructor.prototype.update = update; auth.revokeRefreshTokens = revoke; storage.bucket = original; }
      expect(calls).toBe(0); expect((await auth.getUser(uid)).uid).toBe(uid); expect((await ref.get()).data().state).toBe('failed');
    });
    it('a halt between the check and the acceptance is seen by the acceptance', async () => {
      const uid = await eligible('raced'); const original = auth.getUser.bind(auth); let done = false;
      auth.getUser = async (id) => { if (id === uid && !done) { done = true; await raw({ action: 'halt' }); } return original(id); };
      try { expect(await message(erase(uid))).toMatch(/halted/); } finally { auth.getUser = original; }
      expect(done).toBe(true); await untouched(uid);
    });
    it('never affects self-service deletion', async () => {
      await controlDoc.set({ halt: true }); delete process.env.OPERATOR_DELETION_ACTIVATION;
      const uid = await account('self'); expect((await deleteAccount.run(request(uid, {}))).success).toBe(true); expect((await db.doc(`userLocations/${uid}`).get()).exists).toBe(false);
      delete process.env.OPERATOR_DELETION_FOUNDER_UID; expect(await message(raw({ action: 'control' }))).toMatch(/not enabled/);
    });
    it('keeps the control records from client reads and writes', async () => {
      const token = await auth.createCustomToken(founder, { role: 'admin' });
      const signIn = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, returnSecureToken: true }) }).then((r) => r.json());
      for (const name of ['serverControls/operatorDeletion', 'operatorDeletionChallenges/x']) for (const method of ['GET', 'PATCH', 'DELETE']) {
        const res = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/${name}`, { method, headers: { Authorization: `Bearer ${signIn.idToken}`, 'Content-Type': 'application/json' }, ...(method === 'PATCH' && { body: '{"fields":{"state":{"stringValue":"open"}}}' }) });
        expect(res.status, `${method} ${name}`).toBe(403);
      }
    });
  });

  describe('the account holder is told first (IR-B3)', () => {
    it('refuses to erase without a recorded notice or exception, and until its period has passed', async () => {
      const uid = await account('notice'); await suspend(uid); await record(uid); await age(uid);
      expect(await message(erase(uid))).toMatch(/Tell the account holder/); await notice(uid); expect(await message(erase(uid))).toMatch(/notice period ends/);
      await age(uid, { hold: 0, told: 6 * 86400000 }); expect(await message(erase(uid))).toMatch(/notice period ends/);
      await notice(uid); await age(uid, { hold: 0, told: 6 * 86400000 }); expect(await message(erase(uid))).toMatch(/notice period ends/); // recorded again: starts again
      await untouched(uid); await age(uid, { hold: 0, told: 86400000 }); expect((await erase(uid)).deletion.status).toBe('complete');
    });
    it('takes only approved channels and exceptions that fit the account, and asks for no new contact data', async () => {
      const uid = await account('channel'); await suspend(uid); await record(uid); const note = (extra) => message(notice(uid, extra));
      expect(await note({ action: 'notice', channel: 'account_email' })).toMatch(/no verified e-mail/); expect(await note({ action: 'notice', channel: 'account_phone' })).toMatch(/no phone number/);
      expect(await note({ action: 'notice', channel: 'letter' })).toMatch(/Unknown/); expect(await note({ action: 'notice_exception', exception: 'busy' })).toMatch(/Unknown/); expect(await note({ action: 'notice_exception', exception: 'contact_unsafe' })).toMatch(/does not allow/);
      expect(await note({ action: 'notice', channel: 'support_conversation', address: 'x' })).toMatch(/Unexpected/);
      expect(await note({ action: 'notice_exception', exception: 'no_contact_route' })).toBe('accepted');
      expect((await requestRef(uid).get()).data().notice).toMatchObject({ kind: 'exception', code: 'no_contact_route', recordedBy: founder }); expect((await controlEvents()).map((e) => e.action)).toContain('operatorDeletion.notice_exception');
      activate((p) => { p.procedure.exceptions = []; }); await call({ action: 'open' }); await age(uid); expect(await message(erase(uid))).toMatch(/Tell the account holder/);
      const mail = await account('channel_mail', { emailVerified: true }); await suspend(mail); await record(mail); activate(); expect(await message(notice(mail, { action: 'notice_exception', exception: 'no_contact_route' }))).toMatch(/verified e-mail address. Use it/);
      expect((await notice(mail, { action: 'notice', channel: 'account_email' })).request.notice).toMatchObject({ kind: 'sent', code: 'account_email' });
    });
    it('shows what to compare with the request, and stores none of it', async () => {
      const uid = await account('shown', { username: 'harbor' }, { phoneNumber: '+12125550188' }); await suspend(uid); await record(uid);
      expect((await raw({ action: 'status', userId: uid })).identity).toEqual({ username: 'harbor', phoneEnds: '88', created: new Date().toISOString().slice(0, 7) });
      expect(JSON.stringify((await requestRef(uid).get()).data())).not.toMatch(/harbor|88"/);
    });
  });

  describe('who started a deletion (IR-B5)', () => {
    it('finishes an owner’s own interrupted deletion without a hold, on their recorded authorization', async () => {
      const uid = await account('own'); await interrupted(() => deleteAccount.run(request(uid, {})));
      expect((await db.doc(`accountLifecycle/${uid}`).get()).data()).toMatchObject({ ownerAuthorization: { uid, authTime: expect.any(Number) } });
      expect((await record(uid)).method).toBe('owner_started'); expect((await erase(uid)).deletion.status).toBe('complete');
      expect((await db.doc(`accountLifecycle/${uid}`).get()).data()).toHaveProperty('ownerAuthorization');
    });
    it('does not take a fence, an edited or another account’s authorization for the owner’s', async () => {
      const job = { state: 'failed', startedAt: Timestamp.now(), steps: {}, attemptNumber: 1 }; const good = { uid: '', authTime: nowSeconds(), acceptedAt: Timestamp.fromMillis(Date.now() + 1000) };
      for (const [name, fence, withJob] of [['bare', {}, true], ['other', { ownerAuthorization: { ...good, uid: 'someone' } }, true], ['stale', { ownerAuthorization: { ...good, authTime: nowSeconds() - 7200 } }, true], ['nojob', { ownerAuthorization: good }, false], ['operator', { operatorAuthorization: { requestId: 'x', acceptedAt: Timestamp.now() } }, true]]) {
        const uid = await account(`fence_${name}`); if (fence.ownerAuthorization?.uid === '') fence.ownerAuthorization.uid = uid;
        await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete', fenceGeneration: 1, fencedAt: Timestamp.now(), source: 'deleteAccount', ...fence }); if (withJob) await db.doc(`accountDeletionJobs/${uid}`).set(job);
        expect((await record(uid)).method, name).toBe('carrier_proof'); expect(await message(erase(uid)), name).toMatch(/14-day hold/); await age(uid); expect(await message(erase(uid)), name).toMatch(/Tell the account holder/);
        expect((await db.doc(`userLocations/${uid}`).get()).exists, name).toBe(true);
        await notice(uid); await age(uid, { hold: 0 }); expect((await erase(uid)).deletion.status, name).toBe('complete');
        expect((await db.doc(`accountLifecycle/${uid}`).get()).data().operatorAuthorization.requestId, name).toBe((await requestRef(uid).get()).data().requestId);
      }
    });
    it('does not let an owner_started record stand in for the evidence', async () => {
      const uid = await account('claimed'); await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete' }); await record(uid);
      await requestRef(uid).update({ method: 'owner_started' }); await age(uid); expect(await message(erase(uid))).toMatch(/No deletion is in progress/); expect((await db.doc(`userLocations/${uid}`).get()).exists).toBe(true);
    });
    it('an operator’s interrupted erasure is never recorded as the owner’s, and resumes only for its own request', async () => {
      const uid = await eligible('operator'); await interrupted(() => erase(uid)); const fence = (await db.doc(`accountLifecycle/${uid}`).get()).data();
      expect(fence).not.toHaveProperty('ownerAuthorization'); expect(fence.operatorAuthorization.requestId).toBe((await requestRef(uid).get()).data().requestId);
      await requestRef(uid).update({ requestId: '00000000-0000-4000-8000-000000000000', requestedAt: Timestamp.now() }); expect(await message(erase(uid))).toMatch(/14-day hold/);
      await requestRef(uid).update({ requestId: fence.operatorAuthorization.requestId }); expect((await erase(uid)).deletion.status).toBe('complete');
    });
    it('an owner who finishes a deletion begun before this evidence existed adds it then', async () => {
      const uid = await account('legacy'); await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete', fenceGeneration: 1, source: 'deleteAccount' });
      await db.doc(`accountDeletionJobs/${uid}`).set({ state: 'failed', startedAt: Timestamp.now(), steps: {}, attemptNumber: 1 });
      await interrupted(() => deleteAccount.run(request(uid, {}))); expect((await record(uid)).method).toBe('owner_started'); expect((await deleteAccount.run(request(uid, {}))).success).toBe(true);
    });
  });
});
