#!/usr/bin/env node
'use strict';

/**
 * Erases ONE named account from the operator's own computer, for someone who is entitled to it and
 * cannot do it in the app: the number is gone for good, or the person is under 18.
 *
 * It runs the self-service erasure itself (deleteAccount in functions/index.js): the same steps, the
 * same order, the same job record, the same records kept without the person's identity. Nothing is
 * deployed for it, and there is no address on the internet that can start it.
 *
 * In this order:
 *   1. Check who is asking. Suspend the account. Send the notice to the contacts on the account.
 *   2. --record --notice=<sent|no-contact>   records that request. Its wait starts now, on the server's clock.
 *      --withdraw                            ends it, after any objection. So does lifting the suspension.
 *   3. After the wait, without an option: a report. Writes nothing.
 *   4. --apply "--confirm=ERASE <account ID>" erases. Everything in the report is checked again, together
 *      with accepting the deletion. An interrupted one goes on when the same command is run again.
 * Never prints a phone number, an e-mail address or a message.
 *
 * Give or take away no staff role while it runs, by any tool. It checks for a role when it accepts the
 * deletion and once more before the first thing is deleted, both under the lock that setStaffRole holds.
 * That lock lasts two minutes at a time: a role given later, during a long deletion, stops it only before
 * the sign-in account is removed, when the data is already gone.
 *
 * Uses Application Default Credentials (see migrate-private-profile.js):
 *   $env:GCLOUD_PROJECT = "parkqueen-46475363-ccf36"
 *   node scripts/erase-one-account.js --uid=<account ID> --reason=<owner|minor> --ticket=<your reference>
 */

const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { assertMigrationProject, PRODUCTION_PROJECT_ID } = require('./migrationTarget');

const DAY_MS = 24 * 60 * 60 * 1000;
// Counted from the recorded request. It lets a real owner object to a request made by someone else.
// A suspended account shows nothing and collects nothing meanwhile.
const HOLD_DAYS = { owner: 14, minor: 3 };
const NOTICES = ['sent', 'no-contact'];
// As in functions/index.js: how long the shared role lock is held at most, how often it is tried, and how
// long a running deletion may stay silent before another call may take over.
const LOCK_LEASE_MS = 120_000;
const LOCK_ATTEMPTS = 6;
const JOB_LEASE_MS = 600_000;
const ACCOUNT_ID = /^[A-Za-z0-9_:-]{1,128}$/;
// An opaque reference: no spaces, so no names or sentences.
const TICKET = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
const FLAGS = new Set(['uid', 'reason', 'ticket', 'confirm', 'notice']);
const ACTIONS = { '--record': 'record', '--withdraw': 'withdraw', '--apply': 'erase' };
const AUDIT = 'user.erase.local.';

const millis = (value) => (typeof value?.toMillis === 'function' ? value.toMillis() : null);

function parseArgs(argv) {
  const input = { action: 'report' };
  for (const arg of argv) {
    if (Object.hasOwn(ACTIONS, arg) && input.action === 'report') { input.action = ACTIONS[arg]; continue; }
    const [, name, value] = /^--([a-z]+)=(.*)$/s.exec(arg) || [];
    if (!FLAGS.has(name) || input[name] !== undefined) throw new Error(`Unknown or repeated option: ${arg.split('=')[0]}`);
    input[name] = value;
  }
  if (!ACCOUNT_ID.test(input.uid ?? '')) throw new Error('--uid must be exactly one account ID.');
  if (!Object.hasOwn(HOLD_DAYS, input.reason ?? '')) throw new Error('--reason must be owner or minor.');
  if (!TICKET.test(input.ticket ?? '')) throw new Error('--ticket must be 3 to 40 letters, digits or hyphens.');
  if (input.action === 'record' ? !NOTICES.includes(input.notice) : input.notice !== undefined) {
    throw new Error('--record needs --notice=sent, or --notice=no-contact when the account has no contact. Nothing else takes it.');
  }
  if (input.action === 'erase' && input.confirm !== `ERASE ${input.uid}`) {
    throw new Error('To erase, add "--confirm=ERASE <account ID>" with the same account ID.');
  }
  return input;
}

class Refusal extends Error {
  constructor(refusals) {
    super(`REFUSED\n- ${refusals.map(({ message }) => message).join('\n- ')}`);
    this.codes = refusals.map(({ code }) => code);
  }
}

/** Everything that stands against erasing this account now. The report and the acceptance both ask here. */
function refusalsFor(facts, { reason, ticket }) {
  const { account, user, moderation, request, reports, started } = facts;
  const refusals = [];
  const refuse = (code, message) => refusals.push({ code, message });
  if (facts.running) refuse('running', 'A deletion of this account is running, or was cut off less than 10 minutes ago. Try again later.');
  if (account?.customClaims?.role) refuse('staff', 'It is a staff account. Remove the role first.');
  if (reports.some((report) => report.legalHold !== undefined && report.legalHold !== false)) {
    refuse('legal_hold', 'A report about or by this account is on legal hold.');
  }
  // Accepted earlier, here or in the app by its owner. Only finishing is left.
  if (started) {
    if (!account && !facts.cleaned) refuse('sign_in_gone', 'The sign-in account is gone, but its data is not. This command cannot finish that.');
    return refusals;
  }
  if (!account) refuse('no_account', 'There is no such account.');
  if (reports.some((report) => report.reportedUserId === facts.uid && report.status === 'pending')) {
    refuse('open_report', 'A report about this account is still open. Close it first.');
  }
  const suspendedAt = millis(moderation?.suspendedAt);
  const suspended = user?.status === 'Suspended' && user.productAccessBlocked === true
    && moderation?.status === 'Suspended' && account?.disabled === true && suspendedAt !== null;
  if (facts.suspensionChange === 'busy') {
    refuse('suspension_changing', 'A suspension change is running. Try again in two minutes.');
  } else if (!suspended || facts.suspensionChange === 'restoring') {
    refuse('not_suspended', 'The account is not suspended. Suspend it first (Admin > Users).');
  }
  if (request?.state !== 'waiting' || request.ticket !== ticket || request.reason !== reason || millis(request.requestedAt) === null) {
    refuse('no_request', 'No request with this ticket and reason is waiting. Record it with --record.');
  } else if (millis(request.holdSuspendedAt) !== suspendedAt) {
    refuse('request_outdated', 'The suspension was lifted or replaced since the request. Record the request again.');
  } else if (facts.now < waitEnd(request)) {
    refuse('waiting', `The ${HOLD_DAYS[reason]}-day wait ends ${new Date(waitEnd(request)).toISOString()}.`);
  }
  return refusals;
}
const waitEnd = ({ requestedAt, reason }) => millis(requestedAt) + HOLD_DAYS[reason] * DAY_MS;

// These stand against recording a request, too. An open report or a legal hold may end during the wait.
const RECORD_NEEDS = new Set(['running', 'staff', 'no_account', 'suspension_changing', 'not_suspended']);

function describe({ account, user, started, done, request }) {
  return [
    `Username:       ${user?.username ?? '(none)'}`,
    `Number ends in: ${account?.phoneNumber?.slice(-2) ?? '(none)'}`,
    `Created:        ${account ? new Date(account.metadata.creationTime).toISOString().slice(0, 7) : '(no sign-in account)'}`,
    `Request:        ${request ? `${request.ticket}, ${request.state}` : 'none recorded'}`,
    `Deletion:       ${done ? 'complete' : started ? 'started, not finished' : 'not started'}`,
  ].join('\n');
}

function operations({ db, auth, deleteAccount, suspensionChangeState, Timestamp, FieldValue }, input) {
  const { uid, reason, ticket, notice } = input;
  const refs = {
    user: db.doc(`users/${uid}`),
    moderation: db.doc(`users/${uid}/private/moderation`),
    fence: db.doc(`accountLifecycle/${uid}`),
    job: db.doc(`accountDeletionJobs/${uid}`),
    request: db.doc(`accountErasureRequests/${uid}`),
  };
  const reportsWhere = (field) => db.collection('reports').where(field, '==', uid);
  const signIn = () => auth.getUser(uid).catch((error) => {
    if (error.code === 'auth/user-not-found') return null;
    throw error;
  });

  const openRequestId = (request) => (request?.ticket === ticket && request.reason === reason
    && ['waiting', 'erasing'].includes(request.state) ? request.requestId : null);

  /**
   * A transaction that refuses returns its refusal and so ends like any other. Thrown inside, it would leave
   * the documents it read locked for a minute, because this process exits before the rollback is sent.
   */
  async function decide(work) {
    const result = await db.runTransaction(work);
    if (result instanceof Error) throw result;
    return result;
  }

  /** One consistent view of the database, dated by its server. The sign-in record cannot be part of it. */
  async function look(tx, account) {
    const [request, user, moderation, fence, job, about, by, suspensionChange, log] = await Promise.all([
      ...[refs.request, refs.user, refs.moderation, refs.fence, refs.job, reportsWhere('reportedUserId'), reportsWhere('reporterId')]
        .map((source) => tx.get(source)),
      suspensionChangeState(tx, uid),
      tx.get(db.collection('adminAuditLog').where('targetUserId', '==', uid)),
    ]);
    const now = request.readTime.toMillis();
    const work = job.data();
    const attempts = log.docs.map((doc) => doc.data()).filter((entry) => entry.attemptId && entry.action?.startsWith(AUDIT));
    const ended = new Set(attempts.filter((entry) => entry.action !== `${AUDIT}start`).map((entry) => entry.attemptId));
    const starts = attempts.filter((entry) => entry.action === `${AUDIT}start`)
      .sort((a, b) => millis(a.createdAt) - millis(b.createdAt));
    return {
      uid, account, now, suspensionChange,
      user: user.data(),
      moderation: moderation.data(),
      request: request.data(),
      reports: [...about.docs, ...by.docs].map((doc) => doc.data()),
      started: fence.exists,
      done: work?.state === 'completed',
      running: work?.state === 'running' && now - (millis(work.leaseAt) ?? 0) < JOB_LEASE_MS,
      // The step before the sign-in account is removed. The steps run in order, and each must succeed.
      cleaned: work?.steps?.storagePublished === 'done',
      attemptNumber: work?.attemptNumber ?? 0,
      cutOff: starts.filter((entry) => !ended.has(entry.attemptId)),
      lastStart: starts.at(-1),
      recordedComplete: attempts.some((entry) => entry.action === `${AUDIT}complete`),
    };
  }

  /** One new record for each event of each request or attempt. create() never replaces an earlier one. */
  function audit(writer, event, id, details) {
    writer.create(db.doc(`adminAuditLog/localErasure_${uid}_${id}_${event}`), {
      targetType: 'user', targetUserId: uid, adminId: 'local-operator', reason, ticket,
      ...details,
      action: `${AUDIT}${event}`,
      createdAt: FieldValue.serverTimestamp(),
    });
  }

  const report = async () => {
    const account = await signIn();
    return db.runTransaction((tx) => look(tx, account), { readOnly: true });
  };

  async function record() {
    const account = await signIn();
    return decide(async (tx) => {
      const facts = await look(tx, account);
      if (facts.started) return new Refusal([{ code: 'started', message: 'The deletion has already started. Run the command with --apply to finish it.' }]);
      const refusals = refusalsFor(facts, input).filter(({ code }) => RECORD_NEEDS.has(code));
      if (refusals.length) return new Refusal(refusals);
      const { request, moderation } = facts;
      if (request?.state === 'waiting' && millis(request.holdSuspendedAt) === millis(moderation.suspendedAt)) {
        if (request.ticket === ticket && request.reason === reason && request.notice === notice) return 'ALREADY RECORDED. Nothing was changed.';
        return new Refusal([{ code: 'other_request', message: 'Another request for this account is waiting. Withdraw that one first.' }]);
      }
      const requestId = randomUUID();
      tx.set(refs.request, {
        requestId, ticket, reason, notice,
        state: 'waiting',
        requestedAt: FieldValue.serverTimestamp(),
        requestedBy: 'local-operator',
        holdSuspendedAt: moderation.suspendedAt,
      });
      audit(tx, 'request', requestId, { requestId, notice });
      return 'REQUEST RECORDED.';
    });
  }

  function withdraw() {
    return decide(async (tx) => {
      const [snap, fence] = await Promise.all([tx.get(refs.request), tx.get(refs.fence)]);
      const request = snap.data();
      if (request?.ticket !== ticket || request.reason !== reason) return new Refusal([{ code: 'no_request', message: 'No request with this ticket and reason.' }]);
      if (request.state === 'withdrawn') return 'ALREADY WITHDRAWN. Nothing was changed.';
      if (request.state !== 'waiting' || fence.exists) return new Refusal([{ code: 'started', message: 'The deletion has started and cannot be withdrawn.' }]);
      tx.update(refs.request, { state: 'withdrawn', withdrawnAt: FieldValue.serverTimestamp() });
      audit(tx, 'withdraw', request.requestId, { requestId: request.requestId });
      return 'REQUEST WITHDRAWN. The account stays suspended.';
    });
  }

  const busy = () => Object.assign(new Error('Another role change or deletion is running.'), { code: 'aborted' });

  /** Runs `work` while holding the lock that setStaffRole and every account deletion hold. */
  async function withRoleLock(work) {
    const roleLock = db.doc('adminRoleLock/singleton');
    const owner = `local_erasure:${randomUUID()}`;
    const isOwner = (snap) => snap.data()?.ownerOperationId === owner;
    const acquire = () => db.runTransaction(async (tx) => {
      const snap = await tx.get(roleLock);
      const now = snap.readTime;
      if (snap.exists && millis(snap.data().leaseExpiresAt) > now.toMillis()) return false;
      tx.set(roleLock, { ownerOperationId: owner, acquiredAt: now, leaseExpiresAt: Timestamp.fromMillis(now.toMillis() + LOCK_LEASE_MS) });
      return true;
    });
    let acquired = false;
    for (let attempt = 0; attempt < LOCK_ATTEMPTS && !acquired; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(400 * attempt, 2000)));
      acquired = await acquire();
    }
    if (!acquired) throw busy();
    try {
      return await work(async (tx) => isOwner(await tx.get(roleLock)));
    } finally {
      await db.runTransaction(async (tx) => { if (isOwner(await tx.get(roleLock))) tx.delete(roleLock); }).catch(() => {});
    }
  }

  /**
   * The decision. In one transaction: everything is read again, and either it is refused and nothing is
   * written, or the deletion is accepted with the fence that deleteAccount then resumes from. A role cannot
   * change meanwhile (the lock), nor can a suspension be lifted afterwards (it reads the fence). A role given
   * after it is found by runDeletion.
   */
  const accept = (attemptId) => withRoleLock(async (stillLocked) => {
    const account = await signIn();
    return decide(async (tx) => {
      if (!await stillLocked(tx)) return busy();
      const facts = await look(tx, account);
      if (facts.done) return { finished: true };
      const refusals = refusalsFor(facts, input);
      if (refusals.length) return new Refusal(refusals);
      const { request, started } = facts;
      const requestId = openRequestId(request);
      if (!started) {
        tx.create(refs.fence, { decision: 'delete', fenceGeneration: 1, fencedAt: FieldValue.serverTimestamp(), source: 'deleteAccount' });
      }
      if (requestId && request.state === 'waiting') tx.update(refs.request, { state: 'erasing', startedAt: FieldValue.serverTimestamp() });
      for (const { attemptId: earlier, reason: r, ticket: t, requestId: q } of facts.cutOff) {
        audit(tx, 'interrupted', earlier, { attemptId: earlier, reason: r, ticket: t, requestId: q ?? null });
      }
      audit(tx, 'start', attemptId, { attemptId, requestId });
      // Everything was erased, the sign-in account too, and only this mark is missing.
      const finished = started && !account;
      if (finished) {
        tx.update(refs.job, {
          state: 'completed', status: 'complete', currentStep: null, completedAt: FieldValue.serverTimestamp(),
          'steps.authUser': 'done', stepsDone: FieldValue.arrayUnion('authUser'),
        });
      }
      return { finished, attemptNumber: facts.attemptNumber };
    });
  });

  /** The job record says complete: the last attempt gets that record, unless it has it already. */
  const recordCompletion = () => db.runTransaction(async (tx) => {
    const { done, lastStart, recordedComplete, request } = await look(tx, null);
    if (!done || !lastStart || recordedComplete) return;
    const { attemptId, requestId, reason: r, ticket: t } = lastStart;
    audit(tx, 'complete', attemptId, { attemptId, requestId, reason: r, ticket: t });
    if (requestId && request?.requestId === requestId) tx.update(refs.request, { state: 'completed', completedAt: FieldValue.serverTimestamp() });
  });

  /**
   * deleteAccount takes the lock again and, before it deletes anything, reads the sign-in account afresh. For
   * its own callers a role there is no obstacle. Here it is: this read then fails, and deleteAccount stops.
   */
  async function runDeletion() {
    let staff = false;
    auth.getUser = async (id) => {
      const account = await Object.getPrototypeOf(auth).getUser.call(auth, id);
      staff = id === uid && Boolean(account.customClaims?.role);
      if (staff) throw new Error('staff');
      return account;
    };
    try {
      await deleteAccount.run({ auth: { uid, token: { uid, auth_time: Math.floor(Date.now() / 1000) } }, data: {} });
      return null;
    } catch (error) {
      return staff ? Object.assign(new Error('It became a staff account. Remove the role first.'), { code: 'staff' }) : error;
    } finally {
      delete auth.getUser;
    }
  }

  async function erase(seen) {
    const attemptId = randomUUID();
    const note = (event, details) => {
      const batch = db.batch();
      audit(batch, event, attemptId, { attemptId, requestId: openRequestId(seen.request), ...details });
      return batch.commit().catch(() => console.error('This attempt could not be recorded.'));
    };
    // Only ever a code. A message could name the account's data.
    const codeOf = (error) => {
      if (Number.isInteger(error?.code)) return `grpc-${error.code}`;
      return /^[a-z][a-z/-]{1,39}$/.test(error?.code) ? error.code : 'unknown';
    };
    let accepted;
    try {
      const refusals = refusalsFor(seen, input);
      if (refusals.length) throw new Refusal(refusals);
      accepted = await accept(attemptId);
    } catch (error) {
      if (error instanceof Refusal) await note('refused', { refusals: error.codes });
      else await note('failed', { errorCode: codeOf(error), step: null });
      if (codeOf(error) === 'aborted') throw new Error(`NOTHING WAS CHANGED. Run the same command again in two minutes.\n${error.message}`);
      throw error;
    }
    const failure = accepted.finished ? null : await runDeletion();
    // Success is what the job record says, never that the call returned.
    const job = (await refs.job.get()).data();
    if (job?.state !== 'completed') {
      // The step this attempt stopped at. An older attempt may have left one behind.
      const step = job?.attemptNumber > accepted.attemptNumber
        ? Object.keys(job.steps ?? {}).find((name) => job.steps[name] === 'error') ?? null : null;
      const errorCode = codeOf(failure);
      await note('failed', { errorCode, step });
      const next = errorCode === 'staff' ? failure.message : 'Run the same command again.';
      throw new Error(`NOT COMPLETE. ${next}\nReason: ${errorCode}${step ? `, at the step ${step}` : ''}`);
    }
    await recordCompletion();
  }

  return { report, record, withdraw, erase, recordCompletion };
}

async function main() {
  const projectId = assertMigrationProject();
  const input = parseArgs(process.argv.slice(2));
  // Never half a local copy: the real sign-in service together with an emulated database.
  if (projectId === PRODUCTION_PROJECT_ID && Object.keys(process.env).some((name) => name.endsWith('_EMULATOR_HOST'))) {
    throw new Error('An emulator is configured in this window. Open a new one.');
  }
  // Read by functions/index.js when it is loaded: which project and which photo storage.
  process.env.FIREBASE_CONFIG = JSON.stringify({
    projectId,
    storageBucket: projectId === PRODUCTION_PROJECT_ID ? `${projectId}.firebasestorage.app` : `${projectId}.appspot.com`,
  });
  process.env.GOOGLE_CLOUD_QUOTA_PROJECT ??= projectId;

  const functionsRequire = createRequire(path.resolve(__dirname, '../functions/index.js'));
  const { deleteAccount } = functionsRequire('./index.js');
  const { suspensionChangeState } = functionsRequire('./suspensionAccess.js');
  const { getFirestore, Timestamp, FieldValue } = functionsRequire('firebase-admin/firestore');
  const { getAuth } = functionsRequire('firebase-admin/auth');
  const act = operations({ db: getFirestore(), auth: getAuth(), deleteAccount, suspensionChangeState, Timestamp, FieldValue }, input);

  if (input.action === 'record' || input.action === 'withdraw') {
    console.log(await act[input.action]());
    const { request } = await act.report();
    if (request?.state === 'waiting') console.log(`The wait ends ${new Date(waitEnd(request)).toISOString()}.`);
    return;
  }
  const seen = await act.report();
  console.log(describe(seen));
  if (seen.done) {
    if (input.action === 'erase') await act.recordCompletion();
    console.log('ALREADY COMPLETE. Nothing to do.');
    return;
  }
  if (input.action === 'erase') {
    await act.erase(seen);
    console.log('ERASURE COMPLETE.');
    return;
  }
  const refusals = refusalsFor(seen, input);
  if (refusals.length) throw new Refusal(refusals);
  console.log('READY. Nothing was changed. To erase, add: --apply "--confirm=ERASE <account ID>"');
}

if (require.main === module) {
  main().then(() => process.exit(0), (error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, operations, HOLD_DAYS };
