'use strict';

// WP-18 / BC-08, BC-10. The one way the server sends a push to an account.
// Must run as parqueen-messaging: the other service accounts have no FCM role.
const { FieldValue, Timestamp } = require('firebase-admin/firestore');
const { sanitizeError } = require('./redactForLog');
const { pushCopy } = require('./pushCopy');
const { categoryAllowed, pushTargets } = require('./pushTargets');
const { collectStaleTokens } = require('./notifyFanout');
const { pairIsBlocked } = require('./blockAuthority');

const MAX_DEVICES = 20;

// A send-once reservation is a lease, not a lock: an execution that dies
// between reserving and recording a result must not silence the event for
// good. The lease outlasts the triggers' 60 s timeout. Delivery is therefore
// at least once, never exactly once: a crash after FCM accepted a push can
// repeat it.
const LEASE_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 3;
// FCM refused or never answered, and may accept the same push later.
const TRANSIENT_CODES = new Set([
  'messaging/internal-error', 'messaging/server-unavailable', 'messaging/unknown-error',
  'messaging/message-rate-exceeded', 'messaging/unknown', 'app/network-error', 'app/network-timeout',
]);

// 'acquired': send now. 'busy': another execution holds the lease, ask again
// later. 'done': nothing left to do.
async function reserveDelivery(db, ref, record, nowMs = Date.now()) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      tx.set(ref, { ...record, status: 'reserved', attempts: 1, reservedAt: Timestamp.fromMillis(nowMs) });
      return 'acquired';
    }
    const { status, reservedAt, attempts = 1 } = snap.data();
    if (status !== 'reserved' && status !== 'retry') return 'done';
    if (status === 'reserved' && nowMs - (reservedAt?.toMillis?.() ?? 0) < LEASE_MS) return 'busy';
    if (attempts >= MAX_ATTEMPTS) {
      tx.update(ref, { status: 'abandoned', completedAt: Timestamp.fromMillis(nowMs) });
      return 'done';
    }
    tx.update(ref, { status: 'reserved', attempts: attempts + 1, reservedAt: Timestamp.fromMillis(nowMs) });
    return 'acquired';
  });
}

// Records how a send ended. Throws when the trigger should be delivered again:
// no device accepted the push and the reason may pass. A partly delivered push
// is final: the devices that failed are counted, not sent again, because a
// resend would repeat it on the devices that already have it.
async function finishDelivery(ref, result) {
  const retry = !!result?.retryable && (await ref.get()).get('attempts') < MAX_ATTEMPTS;
  await ref.update({
    status: retry ? 'retry' : (result?.status ?? 'failed'),
    completedAt: Timestamp.now(),
    failureCode: result?.code || result?.reason || null,
    sentCount: result?.sent ?? 0,
    failedCount: result?.failed ?? 0,
  });
  if (retry) throw new Error('push not delivered, retry');
}

function preferencesRef(db, uid) {
  return db.doc(`users/${uid}/private/preferences`);
}

async function readPushAccount(db, uid) {
  const [prefs, devices] = await Promise.all([
    preferencesRef(db, uid).get(),
    db.collection(`users/${uid}/devices`).orderBy('updatedAt', 'desc').limit(MAX_DEVICES).get(),
  ]);
  return {
    prefs: prefs.exists ? prefs.data() : null,
    devices: devices.docs.map((d) => ({ id: d.id, data: d.data() })),
  };
}

function buildPush(target, { titleKey, bodyKey, params, data, collapseKey }) {
  return {
    token: target.token,
    notification: {
      title: pushCopy(titleKey, target.lang, params),
      body: pushCopy(bodyKey, target.lang, params),
    },
    data,
    android: { priority: 'high', ...(collapseKey ? { collapseKey } : {}) },
    apns: {
      ...(collapseKey ? { headers: { 'apns-collapse-id': collapseKey } } : {}),
      payload: { aps: { sound: 'default', badge: 1 } },
    },
  };
}

// Removes a token FCM reported as dead, only where it is still stored. A token
// written after the send is a different value and stays.
async function removeStaleToken(db, uid, token) {
  const devices = await db.collection(`users/${uid}/devices`).where('token', '==', token).get();
  const drop = (ref, field, apply) => db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (current.exists && current.data()[field] === token) apply(tx, ref);
  }).catch(() => {});
  await Promise.all([
    drop(preferencesRef(db, uid), 'fcmToken', (tx, ref) => tx.update(ref, { fcmToken: FieldValue.delete() })),
    ...devices.docs.map((d) => drop(d.ref, 'token', (tx, ref) => tx.delete(ref))),
  ]);
}

async function deliver(uid, targets, message, { db, sendEach }) {
  const pushes = targets.map((target) => buildPush(target, message));
  try {
    const result = await sendEach(pushes);
    const stale = [...new Set(collectStaleTokens(pushes, result.responses))];
    await Promise.all(stale.map((token) => removeStaleToken(db, uid, token).catch(() => {})));
    const retryable = result.successCount === 0
      && result.responses.some((r) => !r.success && TRANSIENT_CODES.has(r.error?.code));
    return {
      status: result.successCount > 0 ? 'sent' : 'failed',
      sent: result.successCount,
      failed: result.failureCount,
      code: result.responses.find((r) => !r.success)?.error?.code || null,
      ...(retryable ? { retryable } : {}),
    };
  } catch (error) {
    const code = String(error?.code || 'messaging/unknown');
    return {
      status: 'failed', sent: 0, failed: pushes.length, code, error,
      ...(TRANSIENT_CODES.has(code) ? { retryable: true } : {}),
    };
  }
}

// Never throws for a delivery problem: a push must not fail the work behind
// it. `fromUid` is the other driver; a blocked pair gets no push.
async function sendToUser(uid, message, deps) {
  const { db } = deps;
  const { category, fromUid = null, ignoreMasterSwitch = false } = message;
  if (typeof uid !== 'string' || !uid || uid.includes('/')) return { status: 'skipped', reason: 'recipient' };
  try {
    const [{ prefs, devices }, blocked] = await Promise.all([
      readPushAccount(db, uid),
      fromUid ? pairIsBlocked(db, uid, fromUid) : false,
    ]);
    if (blocked) return { status: 'skipped', reason: 'blocked' };
    if (!categoryAllowed(prefs, category, ignoreMasterSwitch)) return { status: 'skipped', reason: 'category' };
    const targets = pushTargets(prefs, devices);
    if (targets.length === 0) return { status: 'skipped', reason: 'no_device' };
    const result = await deliver(uid, targets, message, deps);
    if (result.error) console.error(`Push failed (${category}) for ${uid.slice(0, 4)}***`, sanitizeError(result.error));
    return result;
  } catch (error) {
    console.error(`Push failed (${category}) for ${uid.slice(0, 4)}***`, sanitizeError(error));
    // Nothing was handed to FCM.
    return { status: 'failed', sent: 0, failed: 0, code: 'internal', retryable: true };
  }
}

module.exports = {
  LEASE_MS, MAX_ATTEMPTS, MAX_DEVICES,
  deliver, finishDelivery, readPushAccount, removeStaleToken, reserveDelivery, sendToUser,
};
