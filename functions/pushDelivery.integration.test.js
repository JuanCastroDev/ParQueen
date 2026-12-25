'use strict';

// BC-08 / BC-10 against the Firestore emulator. Nothing is sent to FCM.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { sendToUser } = require('./pushDelivery');
const { pushHandoffNotice, pushHandoffProgress } = require('./handoffPush');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

let sequence = 0;
const nextId = (label) => `pd_${label}_${Date.now()}_${++sequence}`;

function harness(respond = () => ({ success: true })) {
  const sent = [];
  return {
    sent,
    deps: {
      db,
      now: () => Date.now(),
      sendEach: async (pushes) => {
        sent.push(...pushes);
        const responses = pushes.map(respond);
        const successCount = responses.filter((r) => r.success).length;
        return { responses, successCount, failureCount: responses.length - successCount };
      },
    },
  };
}

async function driver(extra = {}) {
  const uid = nextId('u');
  await db.doc(`users/${uid}/private/preferences`).set({ lang: 'es', ...extra });
  await db.doc(`users/${uid}/devices/device_0001`).set({
    token: `token_${uid}`, paused: false, platform: 'ios', lang: 'en', updatedAt: Timestamp.now(),
  });
  return uid;
}

const event = (params, data) => ({ time: new Date().toISOString(), params, data });
const snap = (value) => ({ data: () => value });
const message = { category: 'handoffs', titleKey: 'arrived_title', bodyKey: 'arrived_body', data: {} };

describe('push delivery', () => {
  it('respects the category, a pause and a block', async () => {
    const h = harness();
    const off = await driver({ pushCategories: { handoffs: false } });
    expect(await sendToUser(off, message, h.deps)).toEqual({ status: 'skipped', reason: 'category' });
    const paused = await driver();
    await db.doc(`users/${paused}/devices/device_0001`).update({ paused: true });
    expect(await sendToUser(paused, message, h.deps)).toEqual({ status: 'skipped', reason: 'no_device' });
    const me = await driver();
    const other = await driver();
    await db.doc(`users/${other}/private/social`).set({ blockedUsers: [me] });
    expect(await sendToUser(me, { ...message, fromUid: other }, h.deps)).toEqual({ status: 'skipped', reason: 'blocked' });
    expect(h.sent).toEqual([]);
  });

  it('removes a dead device token', async () => {
    const uid = await driver();
    const h = harness(() => ({ success: false, error: { code: 'messaging/registration-token-not-registered' } }));
    expect((await sendToUser(uid, message, h.deps)).status).toBe('failed');
    expect((await db.doc(`users/${uid}/devices/device_0001`).get()).exists).toBe(false);
  });

  it('tells the finder about a claim and a cancellation, and drops a stale event', async () => {
    const finder = await driver();
    const claimer = await driver();
    const spotId = nextId('spot');
    const after = { finderId: finder, interestedUserId: claimer, status: 'interested', claimState: 'heading', claimGenerationId: 'g1' };
    await db.doc(`spots/${spotId}`).set(after);
    const h = harness();
    const change = { before: snap({ finderId: finder, status: 'available' }), after: snap(after) };
    const stale = { ...event({ spotId }, change), time: new Date(Date.now() - 3_600_000).toISOString() };
    expect(await pushHandoffProgress(stale, h.deps)).toEqual({ status: 'skipped', reason: 'event' });
    expect((await pushHandoffProgress(event({ spotId }, change), h.deps)).status).toBe('sent');
    const notice = snap({ type: 'claimer_cancelled', targetUserId: finder, senderId: claimer, spotId });
    expect((await pushHandoffNotice(event({}, notice), h.deps)).status).toBe('sent');
    expect(h.sent.map((p) => p.token)).toEqual([`token_${finder}`, `token_${finder}`]);
  });
});
