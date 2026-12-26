// Emulator proof that the functions PR447 adds are wired: each trigger fires on
// its document and each callable is exposed and refuses a stranger. Emulators
// only; refuses to run against anything else. Run with the emulator log captured:
//
//   firebase emulators:exec --only functions,firestore,auth --project demo-parkqueen-triggers \
//     "node scripts/release-preflight/verify-new-triggers.mjs" 2>&1 | tee triggers.log
// (needs functions/.env.demo-parkqueen-triggers with the two WAITLIST_ parameters).
// The emulator may also write functions/.env.local with default CURB_ values;
// delete it afterwards, or the functions test runners refuse to start.
//
// then each event function below must appear in the log as "Beginning execution":
// syncPublicProfile, syncBlockAuthority, screenClientReport, screenClientChat,
// recordConversationEvents, notifyNewMessage, pushHandoffProgress, pushHandoffNotice.
import { createRequire } from 'node:module';

const PROJECT = process.env.GCLOUD_PROJECT;
const FIRESTORE = process.env.FIRESTORE_EMULATOR_HOST;
const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST;
if (!PROJECT?.startsWith('demo-') || !FIRESTORE || !AUTH) {
  console.error('BLOCKED: run inside firebase emulators:exec with a demo- project');
  process.exit(1);
}

const require = createRequire(new URL('../../functions/index.js', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

initializeApp({ projectId: PROJECT });
const db = getFirestore();
const failures = [];
const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`); if (!ok) failures.push(label); };

async function eventually(label, read, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await read()) return check(label, true);
    await new Promise((done) => setTimeout(done, 500));
  }
  return check(label, false);
}

const now = Date.now();
const [a, b] = ['wiring-a', 'wiring-b'];
for (const uid of [a, b]) await db.doc(`users/${uid}`).set({ username: uid, fullName: uid, status: 'Active' });
await eventually('syncPublicProfile writes publicProfiles', async () => (await db.doc(`publicProfiles/${a}`).get()).exists);

await db.doc(`users/${a}/private/social`).set({ blockedUsers: [b] });
await eventually('syncBlockAuthority writes the other side restriction',
  async () => (await db.doc(`users/${b}/private/restrictions`).get()).exists);

await db.doc('reports/wiring-report').set({
  reporterId: a, reportedUserId: b, type: 'behavior', reason: 'Spam', status: 'pending',
  conversationId: `${a}_${b}`, createdAt: Timestamp.now(),
});
await eventually('screenClientReport marks a client-written report',
  async () => (await db.doc('reports/wiring-report').get()).data()?.source === 'client_unverified');

await db.doc('chats/wiring-shell').set({ id: 'wiring-shell', participants: [a, b], relatedSpotTitle: 'free text' });
await eventually('screenClientChat clears a client-written chat title',
  async () => (await db.doc('chats/wiring-shell').get()).data()?.relatedSpotTitle === undefined);

// The rest have no effect without a live conversation or a device token; the
// emulator log is the evidence that they ran.
await db.doc('spots/wiring-spot').set({ finderId: a, status: 'available', expiresAt: Timestamp.fromMillis(now + 600_000) });
await db.doc('spots/wiring-spot').update({ status: 'interested', interestedUserId: b });
await db.doc(`chats/${a}_${b}/messages/wiring-message`).set({ senderId: a, text: 'x', timestamp: Timestamp.now() });
await db.doc('spotNotifications/wiring-notice').set({
  userId: b, type: 'delayed', spotId: 'wiring-spot', createdAt: Timestamp.now(), read: false,
});

const signUp = await fetch(`http://${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ returnSecureToken: true }),
});
const { idToken } = await signUp.json();
const call = async (name, token) => {
  const response = await fetch(`http://127.0.0.1:5001/${PROJECT}/us-central1/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ data: {} }),
  });
  const body = await response.json().catch(() => null);
  return { http: response.status, status: body?.error?.status ?? null };
};
for (const name of ['openConversation', 'startRequest', 'submitReport', 'discoverPings']) {
  const stranger = await call(name);
  check(`${name} refuses a caller who is not signed in (${stranger.status})`, stranger.status === 'UNAUTHENTICATED');
  const noAppCheck = await call(name, idToken);
  check(`${name} refuses a signed-in caller with no App Check token (${noAppCheck.status})`,
    noAppCheck.status === 'UNAUTHENTICATED');
}

// Give the event triggers time to finish before the emulators stop.
await new Promise((done) => setTimeout(done, 15_000));
console.log(failures.length ? `WIRING FAILED: ${failures.length}` : 'WIRING OK');
process.exit(failures.length ? 1 : 0);
