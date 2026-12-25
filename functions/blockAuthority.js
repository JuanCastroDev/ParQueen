'use strict';

// WP-04 / BC-04. One server answer to "is this pair blocked?" for claims,
// pushes and the client's restricted lists.
//
// users/{uid}/private/social.blockedUsers stays the only block record. A block
// in either direction restricts both drivers. Unblock removes that record and
// nothing else: restrictedAt on the pair's conversations is never cleared, and
// no claim, conversation or notification is restored.
//
// users/{uid}/private/restrictions.hiddenUserIds is derived from both drivers'
// records so a client can also hide a driver who blocked it. Clients cannot
// write it.
const { FieldValue } = require('firebase-admin/firestore');

const PAIR_CONCURRENCY = 10;
const CHAT_PAGE = 200;

function validUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128
    && !uid.includes('/') && uid !== '.' && uid !== '..';
}

function privateRef(db, uid, name) {
  return db.collection('users').doc(uid).collection('private').doc(name);
}

function blockedUsersOf(snap) {
  const list = snap && snap.exists ? (snap.data() || {}).blockedUsers : null;
  return Array.isArray(list) ? list.filter(validUid) : [];
}

function blockedEitherWay(uidA, snapA, uidB, snapB) {
  return blockedUsersOf(snapA).includes(uidB) || blockedUsersOf(snapB).includes(uidA);
}

// `reader` is a transaction, or null for a plain read.
async function pairIsBlocked(db, uidA, uidB, reader = null) {
  if (!validUid(uidA) || !validUid(uidB) || uidA === uidB) return false;
  const read = (ref) => (reader ? reader.get(ref) : ref.get());
  const [snapA, snapB] = await Promise.all([
    read(privateRef(db, uidA, 'social')), read(privateRef(db, uidB, 'social')),
  ]);
  return blockedEitherWay(uidA, snapA, uidB, snapB);
}

// The recipients who are not in a blocked pair with `uid`.
async function withoutBlockedPairs(db, uid, recipientIds) {
  if (!validUid(uid) || recipientIds.length === 0) return recipientIds;
  const own = await privateRef(db, uid, 'social').get();
  const snaps = await Promise.all(recipientIds.map((id) => privateRef(db, id, 'social').get()));
  return recipientIds.filter((id, i) => !blockedEitherWay(uid, own, id, snaps[i]));
}

function changedUids(before, after) {
  const a = new Set(before);
  const b = new Set(after);
  return [...new Set([...before, ...after])].filter((uid) => a.has(uid) !== b.has(uid));
}

function withMember(list, uid, present) {
  const current = Array.isArray(list) ? list.filter(validUid) : [];
  if (current.includes(uid) === present) return null;
  return present ? [...current, uid] : current.filter((id) => id !== uid);
}

// Recomputes one pair from the current records, so event order does not matter.
async function syncPair(db, uidA, uidB) {
  if (!validUid(uidA) || !validUid(uidB) || uidA === uidB) return { blocked: false };
  return db.runTransaction(async (tx) => {
    const sides = [[uidA, uidB], [uidB, uidA]];
    const [socialA, socialB, ...rest] = await Promise.all([
      tx.get(privateRef(db, uidA, 'social')),
      tx.get(privateRef(db, uidB, 'social')),
      ...sides.flatMap(([uid]) => [
        tx.get(privateRef(db, uid, 'restrictions')),
        tx.get(db.collection('users').doc(uid)),
        tx.get(db.collection('accountLifecycle').doc(uid)),
      ]),
    ]);
    const blocked = blockedEitherWay(uidA, socialA, uidB, socialB);
    sides.forEach(([uid, other], i) => {
      const [restrictions, user, fence] = rest.slice(i * 3, i * 3 + 3);
      // Never write under an account that is being deleted or is gone.
      if (!user.exists || fence.exists) return;
      const next = withMember(restrictions.exists ? restrictions.data().hiddenUserIds : [], other, blocked);
      if (next) tx.set(privateRef(db, uid, 'restrictions'), { hiddenUserIds: next });
    });
    return { blocked };
  });
}

// A block ends the pair's existing conversations for good. The stamp is set
// once and an unblock does not remove it.
async function restrictConversations(db, uidA, uidB) {
  let stamped = 0;
  let cursor = null;
  for (;;) {
    const base = db.collection('chats').where('participants', 'array-contains', uidA)
      .orderBy('__name__').limit(CHAT_PAGE);
    const page = await (cursor ? base.startAfter(cursor) : base).get();
    for (const chat of page.docs) {
      if (!(chat.data().participants || []).includes(uidB)) continue;
      stamped += await db.runTransaction(async (tx) => {
        const fresh = await tx.get(chat.ref);
        if (!fresh.exists || fresh.data().deleting || fresh.data().restrictedAt) return 0;
        tx.update(chat.ref, { restrictedAt: FieldValue.serverTimestamp() });
        return 1;
      });
    }
    if (page.size < CHAT_PAGE) return stamped;
    cursor = page.docs[page.docs.length - 1];
  }
}

async function applyBlockChange(db, uid, before, after) {
  if (!validUid(uid)) return { pairs: 0 };
  const uids = changedUids(before.filter(validUid), after.filter(validUid));
  for (let i = 0; i < uids.length; i += PAIR_CONCURRENCY) {
    await Promise.all(uids.slice(i, i + PAIR_CONCURRENCY).map(async (other) => {
      const { blocked } = await syncPair(db, uid, other);
      if (blocked) await restrictConversations(db, uid, other);
    }));
  }
  return { pairs: uids.length };
}

// Account deletion: takes the deleted account out of other drivers' block and
// hidden lists. A pair is only ever listed on both sides, so the account's own
// two records name everyone who can hold it. Block records go too, or a later
// sync would list the account again. Run before the account's own tree is removed.
async function forgetBlockedAccount(db, uid) {
  if (!validUid(uid)) return;
  const [social, restrictions] = await Promise.all([
    privateRef(db, uid, 'social').get(), privateRef(db, uid, 'restrictions').get(),
  ]);
  const hidden = restrictions.exists ? (restrictions.data() || {}).hiddenUserIds : null;
  const others = [...new Set([...blockedUsersOf(social), ...(Array.isArray(hidden) ? hidden.filter(validUid) : [])])]
    .filter((other) => other !== uid);
  const remove = (ref, field) => ref.update({ [field]: FieldValue.arrayRemove(uid) })
    .catch((error) => { if (error.code !== 5) throw error; }); // 5: that driver has no such record.
  for (let i = 0; i < others.length; i += PAIR_CONCURRENCY) {
    await Promise.all(others.slice(i, i + PAIR_CONCURRENCY).flatMap((other) => [
      remove(privateRef(db, other, 'social'), 'blockedUsers'),
      remove(privateRef(db, other, 'restrictions'), 'hiddenUserIds'),
    ]));
  }
}

module.exports = {
  applyBlockChange,
  forgetBlockedAccount,
  blockedUsersOf,
  pairIsBlocked,
  restrictConversations,
  syncPair,
  withoutBlockedPairs,
};
