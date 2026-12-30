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
 * Reports by default and writes nothing. It erases only with --apply and the typed confirmation.
 * Never prints a phone number, an e-mail address or a message.
 *
 * Uses Application Default Credentials (see migrate-private-profile.js):
 *   $env:GCLOUD_PROJECT = "parkqueen-46475363-ccf36"
 *   node scripts/erase-one-account.js --uid=<account ID> --reason=<owner|minor> --ticket=<your reference>
 *   ... --apply "--confirm=ERASE <account ID>"
 */

const { createRequire } = require('node:module');
const path = require('node:path');
const { assertMigrationProject, PRODUCTION_PROJECT_ID } = require('./migrationTarget');

const DAY_MS = 24 * 60 * 60 * 1000;
// How long the account must have been suspended. The wait lets a real owner object to a request made
// by someone else. A suspended account shows nothing and collects nothing meanwhile.
const HOLD_DAYS = { owner: 14, minor: 3 };
const ACCOUNT_ID = /^[A-Za-z0-9_:-]{1,128}$/;
// An opaque reference: no spaces, so no names or sentences.
const TICKET = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
const FLAGS = new Set(['uid', 'reason', 'ticket', 'confirm']);

const millis = (value) => (typeof value?.toMillis === 'function' ? value.toMillis() : null);

function parseArgs(argv) {
  const input = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') { input.apply = true; continue; }
    const [, name, value] = /^--([a-z]+)=(.*)$/s.exec(arg) || [];
    if (!FLAGS.has(name) || input[name] !== undefined) throw new Error(`Unknown or repeated option: ${arg.split('=')[0]}`);
    input[name] = value;
  }
  if (!ACCOUNT_ID.test(input.uid ?? '')) throw new Error('--uid must be exactly one account ID.');
  if (!Object.hasOwn(HOLD_DAYS, input.reason ?? '')) throw new Error('--reason must be owner or minor.');
  if (!TICKET.test(input.ticket ?? '')) throw new Error('--ticket must be 3 to 40 letters, digits or hyphens.');
  if (input.apply && input.confirm !== `ERASE ${input.uid}`) {
    throw new Error('To erase, add "--confirm=ERASE <account ID>" with the same account ID.');
  }
  return input;
}

/** Everything that decides whether the account may be erased now. Reads only. */
async function examine({ db, auth }, { uid, reason }, nowMs) {
  const [user, moderation, fence, job, about, by] = await Promise.all([
    db.doc(`users/${uid}`).get(),
    db.doc(`users/${uid}/private/moderation`).get(),
    db.doc(`accountLifecycle/${uid}`).get(),
    db.doc(`accountDeletionJobs/${uid}`).get(),
    db.collection('reports').where('reportedUserId', '==', uid).get(),
    db.collection('reports').where('reporterId', '==', uid).get(),
  ]);
  const account = await auth.getUser(uid).catch((error) => {
    if (error.code === 'auth/user-not-found') return null;
    throw error;
  });
  const reports = [...about.docs, ...by.docs].map((doc) => doc.data());
  const state = {
    account,
    user: user.data() ?? null,
    done: job.data()?.state === 'completed',
    // A deletion that was accepted earlier, here or in the app by its owner. Only finishing is left.
    started: fence.exists,
    refusals: [],
  };
  if (state.done) return state;
  if (!account && !state.started) state.refusals.push('There is no such account.');
  if (account?.customClaims?.role) state.refusals.push('It is a staff account. Remove the role first.');
  if (reports.some((report) => report.legalHold !== undefined && report.legalHold !== false)) {
    state.refusals.push('A report about or by this account is on legal hold.');
  }
  if (state.started) return state;
  if (about.docs.some((doc) => doc.data().status === 'pending')) {
    state.refusals.push('A report about this account is still open. Close it first.');
  }
  const suspendedAt = millis(moderation.data()?.suspendedAt);
  const suspended = state.user?.status === 'Suspended' && state.user.productAccessBlocked === true
    && moderation.data()?.status === 'Suspended' && account?.disabled === true && suspendedAt !== null;
  if (!suspended) {
    state.refusals.push('The account is not suspended. Suspend it first (Admin > Users).');
  } else if (nowMs < suspendedAt + HOLD_DAYS[reason] * DAY_MS) {
    state.refusals.push(`The ${HOLD_DAYS[reason]}-day wait ends ${new Date(suspendedAt + HOLD_DAYS[reason] * DAY_MS).toISOString()}.`);
  }
  return state;
}

function describe({ account, user, started, done }) {
  return [
    `Username:       ${user?.username ?? '(none)'}`,
    `Number ends in: ${account?.phoneNumber?.slice(-2) ?? '(none)'}`,
    `Created:        ${account ? new Date(account.metadata.creationTime).toISOString().slice(0, 7) : '(no sign-in account)'}`,
    `Deletion:       ${done ? 'complete' : started ? 'started, not finished' : 'not started'}`,
  ].join('\n');
}

async function main() {
  const projectId = assertMigrationProject();
  const input = parseArgs(process.argv.slice(2));
  const { uid, reason, ticket } = input;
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
  const { getFirestore, Timestamp } = functionsRequire('firebase-admin/firestore');
  const { getAuth } = functionsRequire('firebase-admin/auth');
  const db = getFirestore();
  const services = { db, auth: getAuth() };

  const before = await examine(services, input, Date.now());
  console.log(describe(before));
  if (before.done) { console.log('ALREADY COMPLETE. Nothing to do.'); return; }
  if (before.refusals.length) throw new Error(`REFUSED\n- ${before.refusals.join('\n- ')}`);
  if (!input.apply) {
    console.log('READY. Nothing was changed. To erase, add: --apply "--confirm=ERASE <account ID>"');
    return;
  }

  const audit = (event) => db.doc(`adminAuditLog/localErasure_${uid}_${ticket}_${event}`).set({
    action: `user.erase.local.${event}`,
    targetType: 'user',
    targetUserId: uid,
    adminId: 'local-operator',
    reason,
    ticket,
    createdAt: Timestamp.now(),
  });
  await audit('start');
  let failure = null;
  try {
    await deleteAccount.run({ auth: { uid, token: { uid, auth_time: Math.floor(Date.now() / 1000) } }, data: {} });
  } catch (error) {
    failure = error;
  }
  // Success is what the job record says, never that the call returned.
  const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
  if (job?.state !== 'completed') {
    throw new Error(`NOT COMPLETE. Run the same command again.\n${failure?.message ?? 'The job record is not complete.'}`);
  }
  await audit('complete');
  console.log('ERASURE COMPLETE.');
}

if (require.main === module) {
  main().then(() => process.exit(0), (error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, HOLD_DAYS };
