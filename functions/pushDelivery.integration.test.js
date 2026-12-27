'use strict';

// BC-08 / BC-10 against the Firestore emulator. Nothing is sent to FCM.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { LEASE_MS, sendToUser } = require('./pushDelivery');
const { pushHandoffNotice, pushHandoffProgress } = require('./handoffPush');
const { createMessagePush } = require('./messagePush');
const { userRecordDenies } = require('./productAccess');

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
    // The cancellation the notice reports: the claim is released.
    await db.doc(`spots/${spotId}`).set({ finderId: finder, status: 'available' });
    const notice = snap({ type: 'claimer_cancelled', targetUserId: finder, senderId: claimer, spotId });
    expect((await pushHandoffNotice(event({}, notice), h.deps)).status).toBe('sent');
    expect(h.sent.map((p) => p.token)).toEqual([`token_${finder}`, `token_${finder}`]);
  });
});

// PQ447-06: what installed clients write is a claim, not the event.
describe('handoff notices are checked against the server state', () => {
  async function pair(spot = {}) {
    const finder = await driver();
    const claimer = await driver();
    const spotId = nextId('spot');
    await db.doc(`spots/${spotId}`).set({
      finderId: finder, interestedUserId: claimer, status: 'interested', claimState: 'heading',
      claimGenerationId: 'g1', ...spot,
    });
    const notice = (type, from, to) => snap({ type, senderId: from, targetUserId: to, spotId, message: 'anything' });
    return { finder, claimer, spotId, notice };
  }
  const push = async (h, notice, at = Date.now()) =>
    pushHandoffNotice({ time: new Date(at).toISOString(), params: {}, data: notice }, h.deps);

  it('refuses every type that contradicts the Ping', async () => {
    const p = await pair();
    const h = harness();
    for (const [type, from, to] of [
      ['claimer_cancelled', p.claimer, p.finder], // still holds the claim
      ['claimer_cancelled', p.finder, p.claimer], // wrong direction
      ['handoff_success', p.claimer, p.finder], // no feedback filed
      ['handoff_success', p.finder, p.claimer],
      ['owner_leaving_now', p.finder, p.claimer], // the owner has not said so on the Ping
      ['owner_leaving_now', p.claimer, p.finder],
      ['cancelled', p.finder, p.claimer], // the claim is still held
      ['scheduled_claim_auto_released', null, p.claimer],
    ]) {
      expect(await push(h, p.notice(type, from, to)), type).toEqual({ status: 'skipped', reason: 'unverified' });
    }
    await db.doc(`spots/${p.spotId}`).delete();
    for (const type of ['claimer_cancelled', 'owner_leaving_now']) {
      expect((await push(h, p.notice(type, p.finder, p.claimer))).status, type).toBe('skipped');
    }
    expect(h.sent).toEqual([]);
  });

  it('pushes a verified departure once per claim, whatever the number of notices', async () => {
    const p = await pair({ ownerLeavingNow: true });
    const h = harness();
    const notice = p.notice('owner_leaving_now', p.finder, p.claimer);
    expect((await push(h, notice)).status).toBe('sent');
    expect(await push(h, notice)).toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(await push(h, notice, Date.now() + 9 * 60_000)).toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(await push(h, notice, Date.now() - 11 * 60_000)).toEqual({ status: 'skipped', reason: 'event' });
    await db.doc(`spots/${p.spotId}`).update({ claimGenerationId: 'g2' });
    expect((await push(h, notice)).status).toBe('sent');
    expect(h.sent).toHaveLength(2);
  });

  it('pushes success only for filed feedback, and once for the client and server notices together', async () => {
    const p = await pair({ status: 'occupied', claimState: 'arrived_pending_outcome' });
    const h = harness();
    await db.doc(`spotFeedback/${p.spotId}_${p.claimer}`).set({
      spotId: p.spotId, userId: p.claimer, finderId: p.finder, outcome: 'failed',
    });
    expect((await push(h, p.notice('handoff_success', p.claimer, p.finder))).status).toBe('skipped');
    await db.doc(`spotFeedback/${p.spotId}_${p.claimer}`).update({ outcome: 'participant_success' });
    expect((await push(h, p.notice('handoff_success', p.claimer, p.finder))).status).toBe('sent');
    expect(await push(h, p.notice('handoff_success', p.claimer, p.finder), Date.now() - 9 * 60_000))
      .toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(h.sent.map((m) => m.token)).toEqual([`token_${p.finder}`]);
  });

  it('pushes a departure only from the owner to the driver holding the Ping, and nothing to a blocked pair', async () => {
    const p = await pair({ ownerLeavingNow: true });
    const h = harness();
    expect((await push(h, p.notice('owner_leaving_now', p.claimer, p.finder))).status).toBe('skipped');
    expect((await push(h, p.notice('owner_leaving_now', p.finder, p.claimer))).status).toBe('sent');
    const blocked = await pair({ ownerLeavingNow: true });
    await db.doc(`users/${blocked.claimer}/private/social`).set({ blockedUsers: [blocked.finder] });
    expect(await push(h, blocked.notice('owner_leaving_now', blocked.finder, blocked.claimer)))
      .toEqual({ status: 'skipped', reason: 'blocked' });
    expect(h.sent).toHaveLength(1);
  });

  // Nothing records that a delay happened, so a delay document proves nothing.
  it('never pushes a delay notice, however well it matches the Ping', async () => {
    const p = await pair();
    const h = harness();
    for (const [from, to] of [[p.finder, p.claimer], [p.claimer, p.finder]]) {
      expect(await push(h, p.notice('delayed', from, to))).toEqual({ status: 'skipped', reason: 'event' });
    }
    expect(h.sent).toEqual([]);
  });
});

// PQ447-09. At least once, never exactly once.
describe('push recovery', () => {
  async function claimed() {
    const finder = await driver();
    const claimer = await driver();
    const spotId = nextId('spot');
    const after = { finderId: finder, interestedUserId: claimer, status: 'interested', claimState: 'heading', claimGenerationId: 'g1' };
    await db.doc(`spots/${spotId}`).set(after);
    const change = { before: snap({ finderId: finder, status: 'available' }), after: snap(after) };
    return { finder, event: event({ spotId }, change) };
  }
  const delivery = async (uid) =>
    (await db.collection('notificationDeliveries').where('recipientUserId', '==', uid).get()).docs.map((d) => d.data());
  const failing = (code) => () => ({ success: false, error: { code } });

  it('asks for redelivery while another execution holds the lease, and takes over an abandoned one', async () => {
    const c = await claimed();
    const dead = harness();
    let reached;
    const inFlight = new Promise((resolve) => { reached = resolve; });
    dead.deps.sendEach = () => { reached(); return new Promise(() => {}); }; // dies mid-send
    void pushHandoffProgress(c.event, dead.deps);
    await inFlight;
    const h = harness();
    await expect(pushHandoffProgress(c.event, h.deps)).rejects.toThrow('in flight');
    expect(h.sent).toEqual([]);
    const later = { ...h.deps, now: () => Date.now() + LEASE_MS + 1000 };
    expect((await pushHandoffProgress(c.event, later)).status).toBe('sent');
    expect(await pushHandoffProgress(c.event, later)).toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(h.sent).toHaveLength(1);
    expect(await delivery(c.finder)).toEqual([expect.objectContaining({ status: 'sent', attempts: 2 })]);
  });

  it('retries a wholly refused send a limited number of times', async () => {
    const c = await claimed();
    const h = harness(failing('messaging/server-unavailable'));
    await expect(pushHandoffProgress(c.event, h.deps)).rejects.toThrow('retry');
    await expect(pushHandoffProgress(c.event, h.deps)).rejects.toThrow('retry');
    expect((await pushHandoffProgress(c.event, h.deps)).status).toBe('failed');
    expect(await pushHandoffProgress(c.event, h.deps)).toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(h.sent).toHaveLength(3);
    expect(await delivery(c.finder)).toEqual([expect.objectContaining({ status: 'failed', attempts: 3 })]);
  });

  it('does not repeat a partly delivered push to reach the device that failed', async () => {
    const c = await claimed();
    await db.doc(`users/${c.finder}/devices/device_0002`).set({
      token: `second_${c.finder}`, paused: false, platform: 'android', updatedAt: Timestamp.now(),
    });
    const h = harness((m) => (m.token.startsWith('second_')
      ? { success: false, error: { code: 'messaging/internal-error' } } : { success: true }));
    expect((await pushHandoffProgress(c.event, h.deps)).status).toBe('sent');
    expect(await pushHandoffProgress(c.event, h.deps)).toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(h.sent).toHaveLength(2);
    expect(await delivery(c.finder)).toEqual([expect.objectContaining({ sentCount: 1, failedCount: 1 })]);
  });

  it('retries a refused message push and sends once for duplicate trigger executions', async () => {
    const from = await driver();
    const to = await driver();
    for (const uid of [from, to]) await db.doc(`users/${uid}`).set({ status: 'Active' });
    const chatId = nextId('chat');
    await db.doc(`chats/${chatId}`).set({ participants: [from, to] });
    let refuse = true;
    const h = harness(() => (refuse ? failing('messaging/unavailable-now')() : { success: true }));
    const notify = createMessagePush({
      db, stableId: (...parts) => parts.join('_'), userRecordDenies,
      sendToUser: (uid, m) => sendToUser(uid, m, h.deps),
    });
    const created = {
      id: 'e1', params: { chatId, messageId: 'm1' },
      data: snap({ senderId: from, text: 'hi', timestamp: Timestamp.now() }),
    };
    h.deps.sendEach = async () => { throw Object.assign(new Error('offline'), { code: 'app/network-error' }); };
    await expect(notify(created)).rejects.toThrow('retry');
    refuse = false;
    let sends = 0;
    h.deps.sendEach = async (pushes) => {
      sends += 1;
      return { successCount: pushes.length, failureCount: 0, responses: pushes.map(() => ({ success: true })) };
    };
    const both = await Promise.allSettled([notify(created), notify(created)]);
    // The other execution either finds the lease held or finds the work done.
    const outcomes = both.map((r) => r.value ?? r.reason.message);
    expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
    expect(['push delivery in flight', 'duplicate']).toContain(outcomes.find((o) => o !== 'sent'));
    expect(await notify(created)).toBe('duplicate');
    expect(sends).toBe(1);
  });
});
