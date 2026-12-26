'use strict';

// Account deletion: account ids left in records that are about something else.
// Both are safe to repeat; each page is found by what it removes.

const PAGE = 400;

// Notices this account's actions put in other drivers' inboxes stay theirs, without saying who.
async function anonymizeSentNotices(db, uid) {
  for (;;) {
    const page = await db.collection('spotNotifications').where('senderId', '==', uid).limit(PAGE).get();
    if (page.empty) return;
    const batch = db.batch();
    page.docs.forEach((doc) => batch.update(doc.ref, { senderId: '[deleted]' }));
    await batch.commit();
  }
}

// Rate-limit counters are keyed by the account id. The deletion limit itself is
// kept: it bounds retries of this very operation, and it expires.
async function deleteRateLimits(db, uid) {
  const snap = await db.collection('rateLimits').where('uid', '==', uid).get();
  const docs = snap.docs.filter((doc) => doc.data().operation !== 'deleteAccount');
  for (let i = 0; i < docs.length; i += PAGE) {
    const batch = db.batch();
    docs.slice(i, i + PAGE).forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }
}

module.exports = { anonymizeSentNotices, deleteRateLimits };
