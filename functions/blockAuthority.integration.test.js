'use strict';

// BC-04 against the Firestore and Functions emulators.
const { randomUUID } = require('node:crypto');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { applyBlockChange, pairIsBlocked, withoutBlockedPairs } = require('./blockAuthority');
const { claimSpot, prepareClaimIntent } = require('./claimSpot');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

let sequence = 0;
function pair() {
  sequence += 1;
  const s = `${Date.now()}_${sequence}`;
  return { a: `ba_a_${s}`, b: `ba_b_${s}`, c: `ba_c_${s}` };
}

const social = (uid) => db.doc(`users/${uid}/private/social`);
const hidden = async (uid) => {
  const snap = await db.doc(`users/${uid}/private/restrictions`).get();
  return snap.exists ? snap.data().hiddenUserIds : [];
};

async function seed({ a, b, c }) {
  await Promise.all([a, b, c].map((uid) => db.doc(`users/${uid}`).set({ username: uid, status: 'Active' })));
  await db.doc(`chats/${a}_${b}`).set({ id: `${a}_${b}`, participants: [a, b] });
  await db.doc(`chats/${a}_${c}`).set({ id: `${a}_${c}`, participants: [a, c] });
}

describe('block authority', () => {
  it('derives both restricted lists, stamps the pair conversation once, and unblock restores nothing', async () => {
    const p = pair();
    await seed(p);
    await social(p.a).set({ blockedUsers: [p.b] });
    await applyBlockChange(db, p.a, [], [p.b]);

    expect(await hidden(p.a)).toEqual([p.b]);
    expect(await hidden(p.b)).toEqual([p.a]);
    expect(await pairIsBlocked(db, p.b, p.a)).toBe(true);
    expect(await withoutBlockedPairs(db, p.b, [p.a, p.c])).toEqual([p.c]);
    const stamped = (await db.doc(`chats/${p.a}_${p.b}`).get()).data().restrictedAt;
    expect(stamped).toBeDefined();
    expect((await db.doc(`chats/${p.a}_${p.c}`).get()).data().restrictedAt).toBeUndefined();

    await social(p.a).set({ blockedUsers: [] });
    await applyBlockChange(db, p.a, [p.b], []);
    expect(await hidden(p.a)).toEqual([]);
    expect(await hidden(p.b)).toEqual([]);
    expect((await db.doc(`chats/${p.a}_${p.b}`).get()).data().restrictedAt).toEqual(stamped);
  });

  it('keeps the pair hidden while the other side still blocks, and never writes under a fenced account', async () => {
    const p = pair();
    await seed(p);
    await social(p.a).set({ blockedUsers: [] });
    await social(p.b).set({ blockedUsers: [p.a] });
    await db.doc(`accountLifecycle/${p.b}`).set({ decision: 'delete' });
    await applyBlockChange(db, p.a, [p.b], []);
    expect(await hidden(p.a)).toEqual([p.b]);
    expect((await db.doc(`users/${p.b}/private/restrictions`).get()).exists).toBe(false);
  });

  it.each([['claimer blocks finder', false], ['finder blocks claimer', true]])(
    'refuses a claim when the %s', async (_label, finderBlocks) => {
      const p = pair();
      await seed(p);
      const spotId = `ba_spot_${p.a}`;
      await db.doc(`spots/${spotId}`).set({
        finderId: p.b, status: 'available', type: 'free', pingMode: 'now',
        reportedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 600_000),
      });
      await social(finderBlocks ? p.b : p.a).set({ blockedUsers: [finderBlocks ? p.a : p.b] });
      const request = { auth: { uid: p.a }, data: { spotId, attemptId: randomUUID(), mode: 'immediate', etaMinutes: 4 } };
      const prepared = await prepareClaimIntent(request, { db });
      expect(prepared.state).toBe('unavailable');
      const claimed = await claimSpot(request, { db });
      expect(claimed.outcome).toBe('unavailable');
      expect((await db.doc(`spots/${spotId}`).get()).data().status).toBe('available');
    },
  );

  it('runs from the deployed trigger on a client block write', async () => {
    const p = pair();
    await seed(p);
    await social(p.a).set({ blockedUsers: [p.b] });
    await expect.poll(() => hidden(p.b), { timeout: 30000, interval: 500 }).toEqual([p.a]);
    await expect.poll(async () => !!(await db.doc(`chats/${p.a}_${p.b}`).get()).data().restrictedAt,
      { timeout: 30000, interval: 500 }).toBe(true);
  });
});
