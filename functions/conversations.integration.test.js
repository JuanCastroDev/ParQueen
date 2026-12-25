'use strict';

// WP-50 / WP-51 against the Firestore emulator: one conversation per Ping and pair, removal, parking events, the one
// repeat request, and the send refusals.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { createConversationHandlers, assertConversationOpen } = require('./conversations');
const { throwIfDeleting, userRecordDenies } = require('./productAccess');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

const handlers = createConversationHandlers({
  db, HttpsError, FieldValue, Timestamp, throwIfDeleting, userRecordDenies,
  checkRateLimit: async () => {}, assertProductAccess: async () => {}, usersAreBlocked: async () => false, hooks: {},
});

let sequence = 0;
async function ping() {
  sequence += 1;
  const s = `${Date.now()}_${sequence}`;
  const sharer = `cv_sharer_${s}`;
  const driver = `cv_driver_${s}`;
  const pingId = `cv_ping_${s}`;
  await db.doc(`users/${sharer}`).set({ status: 'Active' });
  await db.doc(`users/${driver}`).set({ status: 'Active' });
  const spot = {
    finderId: sharer, status: 'available', address: '1 Main St',
    reportedAt: Timestamp.fromMillis(Date.now() - 1000), expiresAt: Timestamp.fromMillis(Date.now() + 600_000),
  };
  await db.doc(`spots/${pingId}`).set(spot);
  return { sharer, driver, pingId, spot };
}

const as = (uid, data) => ({ auth: { uid }, data });
const open = (p) => handlers.openConversation(as(p.driver, { pingId: p.pingId, otherUserId: p.sharer }));
const chat = async (id) => (await db.doc(`chats/${id}`).get()).data();
const reason = (code) => expect.objectContaining({ details: expect.objectContaining({ code }) });
const send = (uid, id, attempt) => db.runTransaction(async (tx) => {
  const snap = await tx.get(db.doc(`chats/${id}`));
  await assertConversationOpen({ tx, db, chat: snap.data(), uid, attempt, HttpsError, nowMs: Date.now() });
});

describe('per-Ping conversations', () => {
  it('opens one conversation per Ping and pair, and a removed one never comes back', async () => {
    const p = await ping();
    const first = await open(p);
    expect(await open(p)).toEqual({ conversationId: first.conversationId, created: false });
    expect(await chat(first.conversationId)).toMatchObject({ kind: 'ping', pingId: p.pingId, sharerId: p.sharer, driverId: p.driver });

    const ref = db.doc(`chats/${first.conversationId}`);
    await handlers.removeForDriver(ref, p.driver);
    expect((await chat(first.conversationId)).participants).toEqual([p.sharer]);
    await expect(open(p)).rejects.toEqual(reason('conversation-removed'));
    await expect(send(p.sharer, first.conversationId)).rejects.toEqual(reason('conversation-unavailable'));
  });

  it('records the claim and its cancellation once, then allows exactly one repeat request', async () => {
    const p = await ping();
    const { conversationId } = await open(p);
    const claimed = { ...p.spot, status: 'interested', interestedUserId: p.driver, claimState: 'heading', claimStartedAt: Timestamp.now() };
    await handlers.recordSpotChange(p.pingId, p.spot, claimed, Date.now());
    await handlers.recordSpotChange(p.pingId, claimed, p.spot, Date.now());
    expect(await handlers.recordSpotChange(p.pingId, claimed, p.spot, Date.now())).toBe(0);
    expect(await chat(conversationId)).toMatchObject({ state: 'ended', endReason: 'driver-cancelled', attempt: 1 });
    await expect(send(p.driver, conversationId, 1)).rejects.toEqual(reason('conversation-ended'));

    const restart = (opId) => handlers.startRequest(as(p.driver, { conversationId, opId }));
    expect(await restart('operation-1')).toEqual({ status: 'started', attempt: 2 });
    expect(await restart('operation-1')).toEqual({ status: 'started', attempt: 2 });
    await expect(restart('operation-2')).rejects.toEqual(reason('request-used'));
    await expect(send(p.driver, conversationId, 2)).resolves.toBeUndefined();
    await expect(send(p.driver, conversationId, 1)).rejects.toEqual(reason('conversation-ended'));
  });

  it('keeps a restricted conversation closed', async () => {
    const p = await ping();
    const { conversationId } = await open(p);
    await db.doc(`chats/${conversationId}`).update({ restrictedAt: Timestamp.now() });
    await expect(send(p.driver, conversationId)).rejects.toEqual(reason('conversation-unavailable'));
  });
});
