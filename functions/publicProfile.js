'use strict';

// WP-03 / BC-01. The only server writer of publicProfiles/{uid}: what one
// driver may read about another outside a Ping's own snapshot fields.
//
// Approved field set (Profile D-01 and the "How others see you" preview):
// display name, approved photo, title. The same preview lists username, Crown
// total and member-since as not shown, so they are not copied. Vehicle stays
// on the Ping and claim snapshots only. Never add contact, location, trust,
// moderation or activity fields here.
const PUBLIC_PROFILE_COLLECTION = 'publicProfiles';
const PUBLIC_PROFILE_FIELDS = Object.freeze(['displayName', 'avatarUrl', 'title']);
const NAME_MAX = 100;
const URL_MAX = 2048;

// Must match utils/crowns.ts and titleForCrowns in firestore.rules.
const TITLE_THRESHOLDS = Object.freeze([
  [3000, 'Urban Legend'], [1500, 'Parking Veteran'], [750, 'Block Captain'],
  [400, 'Parking Expert'], [150, 'Neighborhood Guide'], [50, 'Street Scout'],
  [10, 'Trusted Driver'],
]);

function titleOf(crowns) {
  const value = Number.isFinite(crowns) ? crowns : 0;
  const band = TITLE_THRESHOLDS.find(([min]) => value >= min);
  return band ? band[1] : 'Newcomer';
}

// Only the moderated, published copy (moderateAvatarUpload writes
// avatars/{uid}/...). Upload and candidate paths, other hosts and another
// account's file are not an approved photo.
function approvedAvatarUrl(uid, value) {
  if (typeof value !== 'string' || value.length > URL_MAX) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'firebasestorage.googleapis.com') return null;
  const match = /^\/v0\/b\/[^/]+\/o\/([^/]+)$/.exec(url.pathname);
  if (!match) return null;
  let path;
  try { path = decodeURIComponent(match[1]); } catch { return null; }
  return path === `avatars/${uid}` || path.startsWith(`avatars/${uid}/`) ? value : null;
}

function buildPublicProfile(uid, user) {
  if (!user || typeof user !== 'object') return null;
  const name = typeof user.fullName === 'string' ? user.fullName.trim().slice(0, NAME_MAX) : '';
  return {
    displayName: name || null,
    avatarUrl: approvedAvatarUrl(uid, user.avatarUrl),
    // Derived from Crowns, never the stored title (Profile D-03).
    title: titleOf(user.crowns),
  };
}

function sameProfile(current, next) {
  if (!current) return false;
  const keys = Object.keys(current);
  return keys.length === PUBLIC_PROFILE_FIELDS.length
    && PUBLIC_PROFILE_FIELDS.every((key) => current[key] === next[key]);
}

function validUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128 && !uid.includes('/');
}

// Re-reads the source inside the transaction, so a late or repeated event can
// only write the current truth. A deletion fence, or a missing user, removes
// the projection and is never followed by a rewrite.
async function syncPublicProfile(db, uid, { dryRun = false } = {}) {
  if (!validUid(uid)) return { outcome: 'ignored' };
  const userRef = db.doc(`users/${uid}`);
  const fenceRef = db.doc(`accountLifecycle/${uid}`);
  const profileRef = db.doc(`${PUBLIC_PROFILE_COLLECTION}/${uid}`);
  return db.runTransaction(async (tx) => {
    const [userSnap, fenceSnap, profileSnap] = await Promise.all([
      tx.get(userRef), tx.get(fenceRef), tx.get(profileRef),
    ]);
    const next = userSnap.exists && !fenceSnap.exists ? buildPublicProfile(uid, userSnap.data()) : null;
    if (!next) {
      if (!profileSnap.exists) return { outcome: 'absent' };
      if (!dryRun) tx.delete(profileRef);
      return { outcome: 'removed' };
    }
    if (sameProfile(profileSnap.exists ? profileSnap.data() : null, next)) return { outcome: 'unchanged' };
    if (!dryRun) tx.set(profileRef, next);
    return { outcome: profileSnap.exists ? 'updated' : 'created' };
  });
}

module.exports = {
  PUBLIC_PROFILE_COLLECTION,
  PUBLIC_PROFILE_FIELDS,
  approvedAvatarUrl,
  buildPublicProfile,
  syncPublicProfile,
  titleOf,
};
