'use strict';

// Operator-assisted erasure, for a verified deletion request from someone who cannot sign in.
//
// This module only decides WHETHER one named account may be erased. The erasure itself is the
// self-service one (index.js eraseAccount): same steps, same order, same job record.
//
// Off unless OPERATOR_DELETION_FOUNDER_UID names the founder's account. Recording, notifying, opening,
// recovering and erasing also need a signed activation for this exact source, the control record, and a
// security-key confirmation of that one action (operatorDeletionControl.js). Checking status, withdrawing,
// closing and halting never do, and the last three take an older sign-in too: stopping must always be possible.

const { randomUUID } = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { suspensionChangeState } = require('./suspensionAccess');
const control = require('./operatorDeletionControl');

const HOLD_DAYS = control.MIN_HOLD_DAYS;
const HOLD_MS = HOLD_DAYS * 24 * 60 * 60 * 1000;
const RECENT_SIGN_IN_SECONDS = 600;
const DAILY_ERASE_LIMIT = 5;
const METHODS = ['account_email', 'carrier_proof'];
const ACCOUNT_ID = /^[A-Za-z0-9_:-]{1,128}$/;
// An opaque reference into the operator's private tickets. No spaces, so no names or sentences.
const TICKET = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
const REQUEST_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INPUTS = {
  status: ['userId'],
  request: ['userId', 'ticket', 'method'],
  notice: ['userId', 'ticket', 'requestId', 'channel'],
  notice_exception: ['userId', 'ticket', 'requestId', 'exception'],
  withdraw: ['userId', 'ticket'],
  erase: ['userId', 'ticket', 'requestId', 'confirm'],
  // The control record. No account.
  control: [],
  open: [],
  close: [],
  halt: [],
  recover: [],
};
// Confirmed on a security key, each time.
const CONFIRMED = ['request', 'notice', 'notice_exception', 'erase', 'open', 'recover'];
// These can only prevent an erasure, so the age of the sign-in does not matter.
const STOPPING = ['withdraw', 'close', 'halt'];

// In-process test hook, like suspensionAccess hooks: the enrolled activation keys.
const hooks = { trust: null };

const refuse = (code, message) => new HttpsError(code, message);

async function requireFounder(request, requireCurrentAdmin) {
  await requireCurrentAdmin(request);
  const founder = (process.env.OPERATOR_DELETION_FOUNDER_UID || '').trim();
  if (!founder) throw refuse('failed-precondition', 'Operator deletion is not enabled.');
  if (request.auth.uid !== founder) throw refuse('permission-denied', 'Founder only.');
  if (STOPPING.includes(request.data?.action)) return;
  const authTime = request.auth.token.auth_time;
  if (!authTime || (Date.now() / 1000) - authTime > RECENT_SIGN_IN_SECONDS) {
    throw refuse('failed-precondition', 'Recent sign-in required. Sign out, sign in again, then retry.');
  }
}

// One account, named exactly. Anything that could name more than one is refused.
function parseInput(data) {
  const input = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  const { action } = input;
  if (typeof action !== 'string' || !Object.hasOwn(INPUTS, action)) {
    throw refuse('invalid-argument', 'Unknown action.');
  }
  const allowed = ['action', ...INPUTS[action], ...(CONFIRMED.includes(action) ? ['assertion'] : [])];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw refuse('invalid-argument', 'Unexpected input.');
  }
  if (INPUTS[action].includes('userId') && (typeof input.userId !== 'string' || !ACCOUNT_ID.test(input.userId))) {
    throw refuse('invalid-argument', 'Exactly one account ID is required.');
  }
  if (INPUTS[action].includes('ticket') && (typeof input.ticket !== 'string' || !TICKET.test(input.ticket))) {
    throw refuse('invalid-argument', 'Ticket must be 3 to 40 letters, digits or hyphens.');
  }
  if (action === 'request' && !METHODS.includes(input.method)) {
    throw refuse('invalid-argument', 'Verification method must be account_email or carrier_proof.');
  }
  if (action === 'erase' && input.confirm !== `ERASE ${input.userId}`) {
    throw refuse('failed-precondition', 'Type ERASE followed by the account ID to confirm.');
  }
  if (action === 'notice' && !control.NOTICE_CHANNELS.includes(input.channel)) {
    throw refuse('invalid-argument', 'Unknown notice channel.');
  }
  if (action === 'notice_exception' && !control.NOTICE_EXCEPTIONS.includes(input.exception)) {
    throw refuse('invalid-argument', 'Unknown notice exception.');
  }
  if (INPUTS[action].includes('requestId') && (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId))) {
    throw refuse('invalid-argument', 'Check status first, then confirm the request shown.');
  }
  return input;
}

function refuseStaff(userRecord) {
  if (userRecord && userRecord.customClaims && userRecord.customClaims.role) {
    throw refuse('failed-precondition', 'A staff account cannot be erased here. Remove the role first.');
  }
}

// null for anything that is not a time. Do not calculate with it: null plus 14 days is a hold that ended in 1970.
const millis = (value) => (value && typeof value.toMillis === 'function' ? value.toMillis() : null);
const daysAfter = (value, days) => (millis(value) === null ? null : millis(value) + days * control.DAY_MS);

// Refuses until `days` after a recorded time. A time that cannot be read has not passed.
function requirePassed(value, days, waiting) {
  const until = daysAfter(value, days);
  if (until === null) throw refuse('failed-precondition', 'A time in this request cannot be read, so it cannot be used. Withdraw it, then record a new one.');
  if (!(Date.now() >= until)) throw refuse('failed-precondition', `${waiting} ${new Date(until).toISOString()}.`);
}

// The founder confirms one recorded request. A later one, even under the same ticket, is another request.
function requireConfirmedRequest(data, requestId) {
  if (data.requestId !== requestId) {
    throw refuse('failed-precondition', 'This is not the request you confirmed. Check status and confirm again.');
  }
  if (data.state === 'withdrawn') throw refuse('failed-precondition', 'This request was withdrawn.');
}

// Before anything has been erased: the request is waiting and its hold has been served.
function requireHoldServed(data, { resumable = false } = {}) {
  if (data.method === 'owner_started') throw refuse('failed-precondition', 'No deletion is in progress.');
  if (data.state !== 'waiting' && !(resumable && data.state === 'erasing')) throw refuse('failed-precondition', 'This request can no longer be used. Check status.');
  requirePassed(data.requestedAt, holdDays(data), `The ${holdDays(data)}-day hold ends`);
}

// The hold recorded with the request, never less than the minimum.
const holdDays = (data) => Math.max(HOLD_DAYS, Number.isSafeInteger(data.holdDays) ? data.holdDays : 0);

// The account holder was told, or the approved exception was recorded, long enough ago. The time is
// when it was recorded here; nobody can enter an earlier one.
function requireNotice(data, procedure) {
  const { notice } = data;
  const allowed = notice && (notice.kind === 'sent' ? procedure.channels : notice.kind === 'exception' ? procedure.exceptions : null);
  if (!allowed || !allowed.includes(notice.code)) {
    throw refuse('failed-precondition', 'Tell the account holder and record the notice first, or record an approved exception.');
  }
  requirePassed(notice.recordedAt, procedure.noticeDays, 'The notice period ends');
}

// A request recorded before the data was restored from a backup, or under another epoch, is not usable:
// a withdrawal made since that backup would be missing.
function requireSameEpoch(data, active) {
  if (data.dataEpoch !== active.activation.dataEpoch) {
    throw refuse('failed-precondition', 'This request predates a restore or a new activation epoch. Withdraw it, then record a new one.');
  }
}

// Proof that the owner started this deletion: written with the deletion job, by the owner's own call,
// after a sign-in no older than the self-service limit. A fence without it proves nothing about who
// started it.
function ownerAuthorized(uid, fence, job) {
  const by = fence && fence.decision === 'delete' ? fence.ownerAuthorization : null;
  const accepted = by && millis(by.acceptedAt);
  const started = job && millis(job.startedAt);
  if (!by || by.uid !== uid || !Number.isFinite(by.authTime) || !accepted || !started || started > accepted) return false;
  const age = accepted / 1000 - by.authTime;
  // The self-service call checks 600 s at entry and may run for up to 60 s more.
  return age >= -60 && age <= RECENT_SIGN_IN_SECONDS + 60;
}
const operatorStarted = (fence, requestId) => fence?.decision === 'delete' && fence.operatorAuthorization?.requestId === requestId;

function refs(db, uid) {
  return {
    request: db.doc(`accountErasureRequests/${uid}`),
    user: db.doc(`users/${uid}`),
    moderation: db.doc(`users/${uid}/private/moderation`),
    job: db.doc(`accountDeletionJobs/${uid}`),
    fence: db.doc(`accountLifecycle/${uid}`),
  };
}

// One id per event of one request (its ticket and the time it was recorded), so a retried call
// records an event once and a later request never overwrites a cancelled one.
function audit(db, writer, request, event, uid, { ticket, method, requestedAt }) {
  writer.set(db.doc(`adminAuditLog/erasure_${uid}_${ticket}_${millis(requestedAt)}_${event}`), {
    action: `user.erase.${event}`,
    targetType: 'user',
    targetUserId: uid,
    adminId: request.auth.uid,
    ticket,
    method: method ?? null, // a damaged request must still be withdrawable, and undefined cannot be written
    createdAt: Timestamp.now(),
  });
}

// The suspension that was in place when the request was recorded, still in place.
function holdIn(userSnap, moderationSnap) {
  const user = userSnap.exists ? userSnap.data() : null;
  const moderation = moderationSnap.exists ? moderationSnap.data() : null;
  if (!user || user.status !== 'Suspended' || user.productAccessBlocked !== true) return null;
  if (!moderation || moderation.status !== 'Suspended') return null;
  return millis(moderation.suspendedAt);
}

// "No suspension" and "no recorded suspension" are not the same suspension.
const sameSuspension = (data, userSnap, moderationSnap) => {
  const held = holdIn(userSnap, moderationSnap);
  return held !== null && held === millis(data.holdSuspendedAt);
};
// A waiting request can only be carried out while the suspension it was recorded under is in place.
// An account whose deletion had already begun is blocked by its fence instead (`fenced`).
const holdStillApplies = (data, userSnap, moderationSnap) =>
  data.method === 'owner_started' || data.fenced === true || sameSuspension(data, userSnap, moderationSnap);

function publicRequest(data) {
  if (!data) return null;
  return {
    state: data.state,
    requestId: data.requestId,
    ticket: data.ticket,
    method: data.method,
    requestedAt: millis(data.requestedAt),
    eligibleAt: daysAfter(data.requestedAt, data.method === 'owner_started' ? 0 : holdDays(data)),
    notice: data.notice ? { kind: data.notice.kind, code: data.notice.code, recordedAt: millis(data.notice.recordedAt) } : null,
  };
}

// What the operator compares with the request before confirming. Shown, never stored or logged.
async function identityOf(uid, userSnap) {
  const account = await getAuth().getUser(uid).catch(() => null);
  const digits = (account?.phoneNumber || '').replace(/\D/g, '');
  const created = Date.parse(account?.metadata?.creationTime || '');
  return {
    username: (userSnap.exists && typeof userSnap.data().username === 'string' && userSnap.data().username) || null,
    phoneEnds: digits.length >= 6 ? digits.slice(-2) : null,
    created: Number.isFinite(created) ? new Date(created).toISOString().slice(0, 7) : null,
  };
}

// Independent of the database: what was asked, and that it was done, refused, or answered with a challenge for the
// security key. A call refused before its input was read has the action null, which has an alert of its own.
// `source` is what an activation has to name: compare it with the commit's before signing one.
const sourceForLog = () => { try { return control.deployedSource(); } catch { return 'unreadable'; } };
const logOutcome = (action, uid, outcome, reason) => console.info(JSON.stringify({
  event: 'operator_deletion', action, account: uid ? `${uid.slice(0, 4)}***` : null, outcome, reason: reason || null, source: sourceForLog() }));

// Never throws: whatever is wrong with the activation, halting, closing and withdrawing go on.
function currentActivation() {
  try {
    return control.verifyActivation({
      text: process.env.OPERATOR_DELETION_ACTIVATION,
      trust: hooks.trust || require('./operatorDeletionTrust.json'),
      now: Date.now(),
      project: process.env.GCLOUD_PROJECT,
      founderUid: (process.env.OPERATOR_DELETION_FOUNDER_UID || '').trim(),
      sourceSha256: control.deployedSource(),
    });
  } catch { return { ok: false, reason: 'activation-unreadable' }; }
}

// Everything besides one account's own request events: confirmations, notices, control changes.
function auditControl(db, writer, request, event, detail) {
  writer.set(db.doc(`adminAuditLog/operator_deletion_${randomUUID()}`), {
    action: `operatorDeletion.${event}`, targetType: 'operatorDeletion', adminId: request.auth.uid, createdAt: Timestamp.now(), ...detail });
}

function createOperatorErasure({ requireCurrentAdmin, eraseAccount, deletionProgress, checkRateLimit }) {
  // ── Control record ──
  async function controlStatus(db) {
    const verdict = currentActivation();
    const current = control.readControl(await control.controlRef(db).get(), verdict.ok ? verdict : null, Date.now());
    return { control: { state: current.state, until: current.until || null }, active: verdict.ok };
  }
  async function changeControl(db, request, action, active) {
    await db.runTransaction(async (tx) => {
      const now = Date.now(); const ref = control.controlRef(db);
      const current = control.readControl(await tx.get(ref), active, now);
      if (action === 'open') control.requireControl(current, 'not-halted');
      // Closing never lifts a halt or repairs a record: only a confirmed recovery does.
      if (action === 'close' && !['open', 'closed'].includes(current.state)) return;
      const state = { open: 'open', close: 'closed', halt: 'halted', recover: 'closed' }[action];
      tx.set(ref, control.controlRecord(state, { by: request.auth.uid, active, now }));
      auditControl(db, tx, request, action, { from: current.state, to: state });
    });
    return controlStatus(db);
  }
  // Inside a transaction, or not. An error reading it is a refusal, never a pass.
  async function assertControl(db, active, needed, read = (ref) => ref.get()) {
    let snap;
    try { snap = await read(control.controlRef(db)); } catch (err) {
      throw refuse('unavailable', 'The control record could not be read, so nothing was erased. Retry.');
    }
    const current = control.readControl(snap, active, Date.now());
    control.requireControl(current, needed);
    return current;
  }

  // `identity` only for a fresh sign-in.
  async function status(db, uid, { identity = true } = {}) {
    const doc = refs(db, uid);
    const [snap, user, moderation] = await Promise.all([doc.request.get(), doc.user.get(), doc.moderation.get()]);
    const open = snap.exists ? snap.data() : null;
    return {
      request: open && { ...publicRequest(open), holdIntact: holdStillApplies(open, user, moderation) },
      // Withdrawing a request does not restore access: the operator has to see this.
      suspended: holdIn(user, moderation) !== null,
      deletion: await deletionProgress(uid),
      ...(identity && { identity: await identityOf(uid, user) }),
      ...await controlStatus(db),
    };
  }

  async function record(db, request, { userId: uid, ticket, method }, active) {
    if (uid === request.auth.uid) throw refuse('failed-precondition', 'You cannot erase your own account here.');
    const doc = refs(db, uid);
    let account = null;
    try {
      account = await getAuth().getUser(uid);
    } catch (err) {
      if (err.code !== 'auth/user-not-found') throw refuse('internal', 'Could not load account; retry.');
    }
    refuseStaff(account);
    await db.runTransaction(async (tx) => {
      const [existing, job, fence, user, moderation] = await Promise.all(
        [doc.request, doc.job, doc.fence, doc.user, doc.moderation].map((ref) => tx.get(ref)),
      );
      await assertControl(db, active, 'not-halted', (ref) => tx.get(ref));
      const open = existing.exists ? existing.data() : null;
      if (open && open.state !== 'withdrawn') {
        if (open.ticket !== ticket) {
          throw refuse('already-exists', 'This account already has a deletion request under another ticket.');
        }
        if (open.state === 'waiting' && !fence.exists && !holdStillApplies(open, user, moderation)) {
          throw refuse('failed-precondition',
            'The suspension was lifted or replaced since this request. Withdraw it, then record a new one.');
        }
        return; // the same request again
      }
      if (job.exists && job.data().state === 'completed') {
        throw refuse('failed-precondition', 'This account has already been erased.');
      }
      // A deletion its owner started with a fresh sign-in, and could not finish. The account
      // is already unusable, so there is nothing left to hold. Only the owner's own recorded
      // authorization counts. A fence without it is blocked too, but nobody is known to have
      // asked: it needs verification, the full hold and a notice like any other request.
      const ownerStarted = ownerAuthorized(uid, fence.exists ? fence.data() : null, job.exists ? job.data() : null);
      let held = null;
      if (fence.exists && !ownerStarted && method === 'account_email' && !(user.exists && user.data().emailVerified === true)) {
        throw refuse('failed-precondition', 'This account has no verified e-mail address. Verify by carrier proof.');
      }
      if (!fence.exists) {
        if (!account) throw refuse('not-found', 'No such account.');
        held = holdIn(user, moderation);
        if (!account.disabled || held === null) {
          throw refuse('failed-precondition', 'Suspend the account first (Admin > Users), then record the request.');
        }
        if (method === 'account_email' && user.data().emailVerified !== true) {
          throw refuse('failed-precondition', 'This account has no verified e-mail address. Verify by carrier proof.');
        }
      }
      const recordedMethod = ownerStarted ? 'owner_started' : method;
      const requestedAt = Timestamp.now();
      tx.set(doc.request, {
        requestId: randomUUID(),
        ticket,
        method: recordedMethod,
        state: 'waiting',
        requestedAt,
        requestedBy: request.auth.uid,
        holdSuspendedAt: held === null ? null : Timestamp.fromMillis(held),
        holdDays: active.activation.procedure.holdDays,
        dataEpoch: active.activation.dataEpoch,
        fenced: fence.exists,
        notice: null,
      });
      audit(db, tx, request, 'request', uid, { ticket, method: recordedMethod, requestedAt });
    });
    return status(db, uid);
  }

  async function openRequest(db, tx, uid, ticket) {
    const snap = await tx.get(refs(db, uid).request);
    const open = snap.exists ? snap.data() : null;
    if (!open || open.ticket !== ticket) throw refuse('not-found', 'No deletion request with this ticket.');
    return open;
  }

  // The account holder was told, or cannot be and the approved procedure allows for that.
  async function recordNotice(db, request, input, active) {
    const { userId: uid, ticket, requestId } = input;
    const { procedure } = active.activation;
    const [kind, code, allowed] = input.action === 'notice' ? ['sent', input.channel, procedure.channels] : ['exception', input.exception, procedure.exceptions];
    if (!allowed.includes(code)) throw refuse('failed-precondition', 'The approved procedure does not allow this.');
    const account = await getAuth().getUser(uid).catch(() => null);
    await db.runTransaction(async (tx) => {
      const open = await openRequest(db, tx, uid, ticket);
      const user = await tx.get(refs(db, uid).user);
      await assertControl(db, active, 'not-halted', (ref) => tx.get(ref));
      requireConfirmedRequest(open, requestId);
      if (open.state !== 'waiting' || open.method === 'owner_started') throw refuse('failed-precondition', 'This request does not need a notice.');
      const emailVerified = user.exists && user.data().emailVerified === true;
      if (code === 'account_email' && !emailVerified) throw refuse('failed-precondition', 'This account has no verified e-mail address.');
      if (code === 'account_phone' && !account?.phoneNumber) throw refuse('failed-precondition', 'This account has no phone number.');
      if (code === 'no_contact_route' && emailVerified) throw refuse('failed-precondition', 'This account has a verified e-mail address. Use it.');
      // Recording again starts the notice period again.
      tx.update(refs(db, uid).request, { notice: { kind, code, recordedAt: Timestamp.now(), recordedBy: request.auth.uid } });
      auditControl(db, tx, request, input.action, { targetUserId: uid, ticket, requestId, code });
    });
    return status(db, uid);
  }

  async function withdraw(db, request, { userId: uid, ticket }) {
    await db.runTransaction(async (tx) => {
      const open = await openRequest(db, tx, uid, ticket);
      if (open.state === 'withdrawn') return;
      const job = await tx.get(refs(db, uid).job);
      if (job.exists && job.data().state === 'completed') throw refuse('failed-precondition', 'This account has already been erased.');
      // Only an acceptance ends the waiting, and it writes the request and the fence together. A fence without one says
      // that some deletion was begun, by the owner perhaps; a state without one was edited or restored on its own. In
      // both cases the request can be withdrawn. An accepted one cannot, whatever its state says.
      const accepted = (await tx.get(refs(db, uid).fence)).data()?.operatorAuthorization;
      if (accepted && (open.state !== 'waiting' || accepted.requestId === open.requestId)) throw refuse('failed-precondition', 'Erasure has started and cannot be withdrawn.');
      tx.update(refs(db, uid).request, { state: 'withdrawn', withdrawnAt: Timestamp.now() });
      audit(db, tx, request, 'withdraw', uid, open);
    });
    return status(db, uid, { identity: false });
  }

  async function finish(db, request, uid, open) {
    const batch = db.batch();
    batch.update(refs(db, uid).request, { state: 'completed', completedAt: Timestamp.now() });
    audit(db, batch, request, 'complete', uid, open);
    await batch.commit();
    return status(db, uid);
  }

  async function erase(db, request, { userId: uid, ticket, requestId }, active) {
    if (uid === request.auth.uid) throw refuse('failed-precondition', 'You cannot erase your own account here.');
    const doc = refs(db, uid);
    const [snap, job, fence] = await Promise.all([doc.request.get(), doc.job.get(), doc.fence.get()]);
    const open = snap.exists ? snap.data() : null;
    if (!open || open.ticket !== ticket) throw refuse('not-found', 'No deletion request with this ticket.');
    requireConfirmedRequest(open, requestId);
    if (job.exists && job.data().state === 'completed') {
      return open.state === 'completed' ? status(db, uid) : finish(db, request, uid, open);
    }
    await assertControl(db, active, 'open');
    // Only a deletion somebody is known to have authorized is resumed without the hold: this same
    // request, already accepted once, or the owner's own.
    const authorized = (fenceData, jobData, current) =>
      operatorStarted(fenceData, current.requestId) || ownerAuthorized(uid, fenceData, jobData);
    const eligible = (fenceData, jobData, current) => {
      if (authorized(fenceData, jobData, current)) return;
      requireHoldServed(current, { resumable: Boolean(fenceData) });
      requireSameEpoch(current, active);
      requireNotice(current, active.activation.procedure);
    };
    const resuming = fence.exists;
    eligible(fence.exists ? fence.data() : null, job.exists ? job.data() : null, open);
    await checkRateLimit(request.auth.uid, 'adminEraseAccount', { limit: DAILY_ERASE_LIMIT, windowSec: 86400 });

    // Set from the Auth record that checkTarget is given, and judged in gate after the hold.
    let signInEnabled = false;
    let acceptedUnder = null; // the state of the control record when this erasure was accepted
    try {
      await eraseAccount(uid, {
        operator: {
          resuming,
          requestId,
          // Between steps: a halt stops the rest, also one that was lifted before anyone looked, and so does every
          // other change of the control record, or one that can no longer be verified. The end of the hour does not.
          checkpoint: async () => {
            const { changeId } = await assertControl(db, active, 'not-halted');
            if (changeId !== acceptedUnder) throw refuse('failed-precondition', 'The control record was changed while this erasure ran, so it stopped.');
          },
          // Read from Auth, under the admin-role lock, just before acceptance.
          checkTarget: (account) => {
            refuseStaff(account);
            signInEnabled = account.disabled !== true;
          },
          // Runs inside the transaction that accepts the deletion: everything that made the request
          // eligible is read again here, so none of it can change between the check and the fence.
          gate: async (tx, { fence: fenceNow, job: jobNow }) => {
            const current = await openRequest(db, tx, uid, ticket);
            requireConfirmedRequest(current, requestId);
            acceptedUnder = (await assertControl(db, active, 'open', (ref) => tx.get(ref))).changeId;
            eligible(fenceNow, jobNow, current);
            if (!fenceNow) {
              const [user, moderation, change] = await Promise.all(
                [tx.get(doc.user), tx.get(doc.moderation), suspensionChangeState(tx, uid)]);
              if (change === 'busy') {
                throw refuse('aborted', 'A suspension change is in progress for this account. Retry when it has finished.');
              }
              if (change === 'restoring' || !sameSuspension(current, user, moderation)) {
                throw refuse('failed-precondition',
                  'The suspension was lifted or replaced since the request. Withdraw it and start again.');
              }
              if (signInEnabled) {
                throw refuse('failed-precondition', 'Suspend the account first (Admin > Users). Its sign-in is enabled.');
              }
              if (current.method === 'account_email' && user.data().emailVerified !== true) {
                throw refuse('failed-precondition', 'This account no longer has a verified e-mail address.');
              }
            }
            return () => {
              tx.update(doc.request, { state: 'erasing', startedAt: Timestamp.now() });
              audit(db, tx, request, 'start', uid, current);
            };
          },
        },
      });
    } catch (err) {
      const progress = await deletionProgress(uid).catch(() => null);
      const started = (await doc.request.get()).data()?.state === 'erasing';
      // 'already-exists' is another call still at work: nothing has been concluded.
      if (!started || err.code === 'already-exists') throw err;
      if ((await doc.job.get()).data()?.state === 'failed') {
        const batch = db.batch();
        audit(db, batch, request, 'partial', uid, open);
        await batch.commit().catch(() => {});
      }
      throw new HttpsError(
        err instanceof HttpsError ? err.code : 'internal',
        'Erasure is NOT complete. Run it again to resume.',
        progress || undefined,
      );
    }

    // Success is reported only from the job record, never from the call returning.
    const after = await doc.job.get();
    if (!after.exists || after.data().state !== 'completed') {
      throw refuse('internal', 'Erasure is NOT complete. Run it again to resume.');
    }
    return finish(db, request, uid, open);
  }

  return async function adminEraseAccountHandler(request) {
    let asked = { action: null };
    try {
      await requireFounder(request, requireCurrentAdmin);
      const { assertion, ...input } = parseInput(request.data);
      asked = input;
      const db = getFirestore();
      const verdict = currentActivation();
      const active = verdict.ok ? verdict : null;
      if (CONFIRMED.includes(asked.action)) {
        if (!active) throw Object.assign(refuse('failed-precondition', 'Operator deletion is not activated.'), { reason: verdict.reason });
        if (assertion === undefined) {
          const challenge = await control.issueChallenge(db, { uid: request.auth.uid, input: asked, active, now: Date.now() });
          logOutcome(asked.action, asked.userId, 'challenge');
          return challenge;
        }
        const confirmed = await control.consumeAssertion(db, { uid: request.auth.uid, input: asked, assertion, active, now: Date.now() });
        const batch = db.batch();
        auditControl(db, batch, request, 'confirmed', { ...confirmed, purpose: asked.action, activationSha256: active.sha256, ...(asked.userId && { targetUserId: asked.userId, ticket: asked.ticket }) });
        await batch.commit();
      }
      const result = await perform(db, request, asked, active);
      logOutcome(asked.action, asked.userId, 'done');
      return result;
    } catch (err) {
      logOutcome(asked.action, asked.userId, 'refused', err.reason || (err instanceof HttpsError ? err.code : 'internal'));
      throw err;
    }
  };

  function perform(db, request, input, active) {
    switch (input.action) {
      case 'status': return status(db, input.userId);
      case 'withdraw': return withdraw(db, request, input);
      case 'request': return record(db, request, input, active);
      case 'notice':
      case 'notice_exception': return recordNotice(db, request, input, active);
      case 'erase': return erase(db, request, input, active);
      case 'control': return controlStatus(db);
      default: return changeControl(db, request, input.action, active);
    }
  }
}

module.exports = { createOperatorErasure, ownerAuthorized, HOLD_MS, DAILY_ERASE_LIMIT, _operatorDeletionHooks: hooks };
