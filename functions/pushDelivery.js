'use strict';

// STUB until the backend stream's functions/pushDelivery.js is merged. Same interface and rules; take THEIR file at
// integration and keep the two message copy keys below in their pushCopy.js. Listed in handoffs/messages.md.

const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

const COPY = {
  en: { message_new_title: 'New parking message', message_new_body: 'Open ParQueen to view.' },
  es: { message_new_title: 'Nuevo mensaje de estacionamiento', message_new_body: 'Abre ParQueen para verlo.' },
};

async function sendToUser(uid, { category, titleKey, bodyKey, data = {}, fromUid, collapseKey }, { db = getFirestore(), send = message => getMessaging().send(message) } = {}) {
  const [prefsSnap, devicesSnap] = await Promise.all([
    db.doc(`users/${uid}/private/preferences`).get(), db.collection(`users/${uid}/devices`).get(),
  ]);
  const prefs = prefsSnap.exists ? prefsSnap.data() : {};
  if (prefs.pushCategories && prefs.pushCategories[category] === false) return { sent: 0, skipped: 'category_off' };
  if (fromUid) {
    const lists = await Promise.all([uid, fromUid].map(id => db.doc(`users/${id}/private/social`).get()));
    const blocked = lists.map(snap => (snap.exists && Array.isArray(snap.data().blockedUsers) ? snap.data().blockedUsers : []));
    if (blocked[0].includes(fromUid) || blocked[1].includes(uid)) return { sent: 0, skipped: 'blocked' };
  }
  const devices = devicesSnap.docs.map(doc => doc.data()).filter(device => typeof device.token === 'string' && device.token);
  const targets = devices.filter(device => device.paused !== true);
  if (prefs.fcmToken && !devices.some(device => device.token === prefs.fcmToken)) targets.push({ token: prefs.fcmToken, lang: prefs.language });
  const results = await Promise.allSettled(targets.map(({ token, lang }) => {
    const copy = COPY[lang === 'es' ? 'es' : 'en'];
    return send({
      token, notification: { title: copy[titleKey], body: copy[bodyKey] }, data,
      ...(collapseKey ? { android: { collapseKey }, apns: { headers: { 'apns-collapse-id': collapseKey } } } : {}),
    });
  }));
  return { sent: results.filter(result => result.status === 'fulfilled').length };
}

module.exports = { sendToUser };
