'use strict';

// PQ447-03. Earlier app versions kept private data on users/{uid}, which
// installed clients of other drivers may still read. This moves each value to
// the owner-only (or server-only) place current code reads, then deletes it from
// the root document. Run by scripts/retire-private-root-fields.js.
//
// firestore.rules (rootHoldsNoPrivateFields) refuses a peer read while any of
// PEER_BLOCKING_FIELDS is still there; keep the two lists equal.
const { FieldValue } = require('firebase-admin/firestore');

const text = (value) => typeof value === 'string' && value !== '';
const flag = (value) => typeof value === 'boolean';
const present = (value) => value !== undefined && value !== null && value !== '';

// field -> [destination, is the value worth keeping there]. A destination a
// client can write only keeps values its rules would accept.
const MOVES = Object.freeze({
  email: ['private/account', text],
  moderationStatus: ['private/account', text],
  reportCount: ['private/account', Number.isFinite],
  dob: ['private/profile', present],
  gender: ['private/profile', present],
  homeArea: ['private/profile', present],
  driverType: ['private/profile', present],
  ageRange: ['private/profile', present],
  fcmToken: ['private/preferences', (value) => text(value) && value.length <= 4096],
  notificationsEnabled: ['private/preferences', flag],
  notificationRadius: ['private/preferences', (value) => Number.isFinite(value) && value >= 0.1 && value <= 50],
  sharePreciseLocation: ['private/preferences', flag],
  lang: ['private/preferences', (value) => value === 'en' || value === 'es'],
  blockedUsers: ['private/social', (value) => Array.isArray(value) && value.length <= 500 && value.every(text)],
  lastGeohash: ['userLocations', (value) => text(value) && value.length <= 12],
  lastGeohashUpdatedAt: ['userLocations', (value) => !!value && typeof value.toMillis === 'function'],
});
// Held elsewhere already (Firebase Auth) or no longer collected at all.
const DROPPED = Object.freeze(['phone', 'phoneNumber', 'password', '_placeholderPw', 'lastParkedLocation']);
// Suspension details of accounts suspended before private/moderation existed.
// They move as one set, because readers take the whole private document.
const SUSPENSION = Object.freeze(['suspendedAt', 'suspendedBy', 'suspensionReason', 'unsuspendedAt', 'unsuspendedBy']);

const PEER_BLOCKING_FIELDS = Object.freeze([...Object.keys(MOVES), ...DROPPED]);
const RETIRED_FIELDS = Object.freeze([...PEER_BLOCKING_FIELDS, ...SUSPENSION]);

function refFor(db, uid, destination) {
  return destination === 'userLocations' ? db.doc(`userLocations/${uid}`) : db.doc(`users/${uid}/${destination}`);
}

// One transaction per account, so an interrupted run leaves each account either
// untouched or done. A value already at the destination wins.
async function retirePrivateRootFields(db, uid, { apply = false } = {}) {
  const userRef = db.doc(`users/${uid}`);
  return db.runTransaction(async (tx) => {
    const [user, fence] = await Promise.all([tx.get(userRef), tx.get(db.doc(`accountLifecycle/${uid}`))]);
    const data = user.exists ? user.data() : {};
    const fields = RETIRED_FIELDS.filter((field) => field in data);
    if (fields.length === 0) return { outcome: 'clean', fields };
    // Deletion owns a fenced account; nothing may be created under it.
    if (fence.exists) return { outcome: 'skipped', fields };
    if (!apply) return { outcome: 'would-migrate', fields };

    const destinations = [...new Set([...fields.filter((f) => MOVES[f]).map((f) => MOVES[f][0]), 'private/moderation'])];
    const current = new Map(await Promise.all(destinations.map(async (destination) => {
      const snap = await tx.get(refFor(db, uid, destination));
      return [destination, snap.exists ? snap.data() : null];
    })));
    const writes = new Map();
    for (const field of fields) {
      if (!MOVES[field]) continue;
      const [destination, keep] = MOVES[field];
      if (!keep(data[field]) || present(current.get(destination)?.[field])) continue;
      writes.set(destination, { ...writes.get(destination), [field]: data[field] });
    }
    const suspension = SUSPENSION.filter((field) => present(data[field]));
    if (suspension.length && !current.get('private/moderation')) {
      writes.set('private/moderation', Object.fromEntries(suspension.map((field) => [field, data[field]])));
    }
    for (const [destination, values] of writes) tx.set(refFor(db, uid, destination), values, { merge: true });
    tx.update(userRef, Object.fromEntries(fields.map((field) => [field, FieldValue.delete()])));
    return { outcome: 'migrated', fields };
  });
}

module.exports = { PEER_BLOCKING_FIELDS, RETIRED_FIELDS, retirePrivateRootFields };
