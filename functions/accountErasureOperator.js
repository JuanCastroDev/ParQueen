'use strict';

// Operator-assisted erasure, for a verified deletion request from someone who cannot sign in.
//
// This module only decides WHETHER one named account may be erased. The erasure itself is the
// self-service one (index.js eraseAccount): same steps, same order, same job record.
//
// Off unless OPERATOR_DELETION_FOUNDER_UID names the founder's account.

const { randomUUID } = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { suspensionChangeState } = require('./suspensionAccess');

const HOLD_DAYS = 14;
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
  withdraw: ['userId', 'ticket'],
  erase: ['userId', 'ticket', 'requestId', 'confirm'],
};

const refuse = (code, message) => new HttpsError(code, message);

async function requireFounder(request, requireCurrentAdmin) {
  await requireCurrentAdmin(request);
  const founder = (process.env.OPERATOR_DELETION_FOUNDER_UID || '').trim();
  if (!founder) throw refuse('failed-precondition', 'Operator deletion is not enabled.');
  if (request.auth.uid !== founder) throw refuse('permission-denied', 'Founder only.');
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
  const allowed = ['action', ...INPUTS[action]];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw refuse('invalid-argument', 'Unexpected input.');
  }
  if (typeof input.userId !== 'string' || !ACCOUNT_ID.test(input.userId)) {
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
  if (action === 'erase' && (typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId))) {
    throw refuse('invalid-argument', 'Check status first, then confirm the request shown.');
  }
  return input;
}

function refuseStaff(userRecord) {
  if (userRecord && userRecord.customClaims && userRecord.customClaims.role) {
    throw refuse('failed-precondition', 'A staff account cannot be erased here. Remove the role first.');
  }
}

const millis = (value) => (value && typeof value.toMillis === 'function' ? value.toMillis() : null);

// The founder confirms one recorded request. A later one, even under the same ticket, is another request.
function requireConfirmedRequest(data, requestId) {
  if (data.requestId !== requestId) {
    throw refuse('failed-precondition', 'This is not the request you confirmed. Check status and confirm again.');
  }
  if (data.state === 'withdrawn') throw refuse('failed-precondition', 'This request was withdrawn.');
}

// Before anything has been erased: the request is waiting and its hold has been served.
function requireHoldServed(data) {
  if (data.method === 'owner_started') throw refuse('failed-precondition', 'No deletion is in progress.');
  if (data.state !== 'waiting') throw refuse('failed-precondition', 'This request can no longer be used. Check status.');
  const eligibleAt = millis(data.requestedAt) + HOLD_MS;
  if (Date.now() < eligibleAt) {
    throw refuse('failed-precondition', `The ${HOLD_DAYS}-day hold ends ${new Date(eligibleAt).toISOString()}.`);
  }
}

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
    method,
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

// A waiting request can only be carried out while the suspension it was recorded under is in place.
const holdStillApplies = (data, userSnap, moderationSnap) =>
  data.method === 'owner_started' || holdIn(userSnap, moderationSnap) === millis(data.holdSuspendedAt);

function publicRequest(data) {
  if (!data) return null;
  return {
    state: data.state,
    requestId: data.requestId,
    ticket: data.ticket,
    method: data.method,
    requestedAt: millis(data.requestedAt),
    eligibleAt: data.method === 'owner_started' ? millis(data.requestedAt) : millis(data.requestedAt) + HOLD_MS,
  };
}

function createOperatorErasure({ requireCurrentAdmin, eraseAccount, deletionProgress, checkRateLimit }) {
  async function status(db, uid) {
    const doc = refs(db, uid);
    const [snap, user, moderation] = await Promise.all([doc.request.get(), doc.user.get(), doc.moderation.get()]);
    const open = snap.exists ? snap.data() : null;
    return {
      request: open && { ...publicRequest(open), holdIntact: holdStillApplies(open, user, moderation) },
      // Withdrawing a request does not restore access: the operator has to see this.
      suspended: holdIn(user, moderation) !== null,
      deletion: await deletionProgress(uid),
    };
  }

  async function record(db, request, { userId: uid, ticket, method }) {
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
      // is already unusable, so there is nothing left to hold.
      const ownerStarted = fence.exists;
      let held = null;
      if (!ownerStarted) {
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

  async function withdraw(db, request, { userId: uid, ticket }) {
    await db.runTransaction(async (tx) => {
      const open = await openRequest(db, tx, uid, ticket);
      if (open.state === 'withdrawn') return;
      const fence = await tx.get(refs(db, uid).fence);
      if (open.state !== 'waiting' || fence.exists) {
        throw refuse('failed-precondition', 'Erasure has started and cannot be withdrawn.');
      }
      tx.update(refs(db, uid).request, { state: 'withdrawn', withdrawnAt: Timestamp.now() });
      audit(db, tx, request, 'withdraw', uid, open);
    });
    return status(db, uid);
  }

  async function finish(db, request, uid, open) {
    const batch = db.batch();
    batch.update(refs(db, uid).request, { state: 'completed', completedAt: Timestamp.now() });
    audit(db, batch, request, 'complete', uid, open);
    await batch.commit();
    return status(db, uid);
  }

  async function erase(db, request, { userId: uid, ticket, requestId }) {
    if (uid === request.auth.uid) throw refuse('failed-precondition', 'You cannot erase your own account here.');
    const doc = refs(db, uid);
    const [snap, job, fence] = await Promise.all([doc.request.get(), doc.job.get(), doc.fence.get()]);
    const open = snap.exists ? snap.data() : null;
    if (!open || open.ticket !== ticket) throw refuse('not-found', 'No deletion request with this ticket.');
    requireConfirmedRequest(open, requestId);
    if (job.exists && job.data().state === 'completed') {
      return open.state === 'completed' ? status(db, uid) : finish(db, request, uid, open);
    }
    // Once the fence exists the account is already being erased, and only finishing is left.
    const resuming = fence.exists;
    if (!resuming) requireHoldServed(open);
    await checkRateLimit(request.auth.uid, 'adminEraseAccount', { limit: DAILY_ERASE_LIMIT, windowSec: 86400 });

    // Set from the Auth record that checkTarget is given, and judged in gate after the hold.
    let signInEnabled = false;
    try {
      await eraseAccount(uid, {
        operator: {
          resuming,
          // Read from Auth, under the admin-role lock, just before acceptance.
          checkTarget: (account) => {
            refuseStaff(account);
            signInEnabled = account.disabled !== true;
          },
          // Runs inside the transaction that accepts the deletion: everything that made the request
          // eligible is read again here, so none of it can change between the check and the fence.
          gate: async (tx, { fenced }) => {
            const current = await openRequest(db, tx, uid, ticket);
            requireConfirmedRequest(current, requestId);
            if (!fenced) {
              requireHoldServed(current);
              const [user, moderation, change] = await Promise.all(
                [tx.get(doc.user), tx.get(doc.moderation), suspensionChangeState(tx, uid)]);
              if (change === 'busy') {
                throw refuse('aborted', 'A suspension change is in progress for this account. Retry when it has finished.');
              }
              if (change === 'restoring' || holdIn(user, moderation) !== millis(current.holdSuspendedAt)) {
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
    await requireFounder(request, requireCurrentAdmin);
    const input = parseInput(request.data);
    const db = getFirestore();
    if (input.action === 'status') return status(db, input.userId);
    if (input.action === 'request') return record(db, request, input);
    if (input.action === 'withdraw') return withdraw(db, request, input);
    return erase(db, request, input);
  };
}

module.exports = { createOperatorErasure, HOLD_MS, DAILY_ERASE_LIMIT };
