'use strict';

// BC-04 against the Firestore and Functions emulators.
const { randomUUID } = require('node:crypto');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const {
  applyBlockChange, backfillBlockRestrictions, forgetBlockedAccount, pairIsBlocked, withoutBlockedPairs,
} = require('./blockAuthority');
const { claimSpot, prepareClaimIntent } = require('./claimSpot');
const { waitForTriggerBacklog } = require('./waitForTriggerBacklog');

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

// Several tests below wait on the deployed trigger.
beforeAll(() => waitForTriggerBacklog(db), 300_000);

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

const restrictedAt = async (id) => (await db.doc(`chats/${id}`).get()).data().restrictedAt;
const blockList = async (uid) => ((await social(uid).get()).data() || {}).blockedUsers;
const poll = { timeout: 30000, interval: 500 };
// restrictConversations compares a block's time with the chat's createTime, which the server assigns. In production
// both are server times, so take the block's time from the chat: the emulator's clock can lead Node's by a millisecond.
const justAfterCreated = async (id) => (await db.doc(`chats/${id}`).get()).createTime.toMillis() + 1;

// SM-26. No block record is written here, so the deployed trigger cannot do the work for these: each call is the
// event as the trigger would receive it after the block had already been lifted again.
describe('block events that arrive late', () => {
  it('a block lifted before its event is handled still closes the conversation that existed then', async () => {
    const p = pair();
    await seed(p);
    await applyBlockChange(db, p.a, [], [p.b], await justAfterCreated(`${p.a}_${p.b}`));
    expect(await restrictedAt(`${p.a}_${p.b}`)).toBeDefined();
    expect(await restrictedAt(`${p.a}_${p.c}`)).toBeUndefined();
    expect(await hidden(p.a)).toEqual([]);
    expect(await hidden(p.b)).toEqual([]);
  });

  it('does not close a conversation that began after the lifted block', async () => {
    const p = pair();
    await seed(p);
    const blockedAt = Date.now() - 60_000;
    await applyBlockChange(db, p.a, [], [p.b], blockedAt);
    expect(await restrictedAt(`${p.a}_${p.b}`)).toBeUndefined();
  });

  it('gives the same result for duplicate and out-of-order delivery', async () => {
    const p = pair();
    await seed(p);
    const at = await justAfterCreated(`${p.a}_${p.b}`);
    await applyBlockChange(db, p.a, [p.b], [], at + 1); // the unblock first
    expect(await restrictedAt(`${p.a}_${p.b}`)).toBeUndefined();
    await applyBlockChange(db, p.a, [], [p.b], at);
    const stamped = await restrictedAt(`${p.a}_${p.b}`);
    expect(stamped).toBeDefined();
    await applyBlockChange(db, p.a, [], [p.b], at);
    await applyBlockChange(db, p.a, [p.b], [], at + 1);
    expect(await restrictedAt(`${p.a}_${p.b}`)).toEqual(stamped);
    expect(await hidden(p.a)).toEqual([]);
    expect(await hidden(p.b)).toEqual([]);
  });
});

// PQ447-05. A block made before the trigger existed: the record is there, no restrictions document is and the
// conversation is still open. The write below fires the trigger once; its effects are then removed.
async function historicalBlock(blocker, blocked) {
  const chatId = [blocker, blocked].sort().join('_');
  await db.doc(`users/${blocker}`).set({ username: blocker });
  await db.doc(`users/${blocked}`).set({ username: blocked });
  await db.doc(`chats/${chatId}`).set({ id: chatId, participants: [blocker, blocked] });
  await social(blocker).set({ blockedUsers: [blocked] });
  await expect.poll(async () => !!(await restrictedAt(chatId)), poll).toBe(true);
  await Promise.all([blocker, blocked].map((uid) => db.doc(`users/${uid}/private/restrictions`).delete()));
  await db.doc(`chats/${chatId}`).set({ id: chatId, participants: [blocker, blocked] });
  return chatId;
}

describe('blocks made before the block authority', () => {
  it('backfill restricts both drivers and closes their chat; a dry run writes nothing and a rerun changes nothing', async () => {
    const stamp = Date.now();
    // Sorts after every uid other tests create, so `after` limits the backfill to these two.
    const blocker = `zz_${stamp}_a`;
    const blocked = `zz_${stamp}_b`;
    const chatId = await historicalBlock(blocker, blocked);
    const options = { after: `zz_${stamp}`, pageSize: 1 };

    expect(await backfillBlockRestrictions(db, options)).toEqual({ accounts: 2, blocks: 1, conversations: 0 });
    expect((await db.doc(`users/${blocked}/private/restrictions`).get()).exists).toBe(false);
    expect(await restrictedAt(chatId)).toBeUndefined();

    expect(await backfillBlockRestrictions(db, { ...options, apply: true })).toEqual({ accounts: 2, blocks: 1, conversations: 1 });
    expect(await hidden(blocker)).toEqual([blocked]);
    expect(await hidden(blocked)).toEqual([blocker]);
    const stamped = await restrictedAt(chatId);
    expect(stamped).toBeDefined();
    expect((await backfillBlockRestrictions(db, { ...options, apply: true })).conversations).toBe(0);
    expect(await restrictedAt(chatId)).toEqual(stamped);
  });

  it('backfill resumes from the last completed page after an interruption', async () => {
    const stamp = Date.now() + 1;
    const [first, second, other] = [`zz_${stamp}_a`, `zz_${stamp}_b`, `zz_${stamp}_c`];
    await historicalBlock(first, other);
    await historicalBlock(second, other);
    let resumeAt = `zz_${stamp}`;
    await expect(backfillBlockRestrictions(db, {
      apply: true, after: resumeAt, pageSize: 1,
      onPage: (cursor) => { resumeAt = cursor; throw new Error('interrupted'); },
    })).rejects.toThrow('interrupted');
    expect(resumeAt).toBe(first);
    expect(await hidden(second)).toEqual([]);
    await backfillBlockRestrictions(db, { apply: true, after: resumeAt, pageSize: 1 });
    expect(await hidden(other)).toEqual(expect.arrayContaining([first, second]));
    expect(await hidden(second)).toEqual([other]);
  });

  it('account deletion removes one-way blocks that no restrictions document records, and root lists', async () => {
    const p = pair();
    const gone = `gone_${p.a}`;
    // More inbound blockers than one query page.
    const blockers = Array.from({ length: 12 }, (_, i) => `${p.b}_${i}`);
    await Promise.all(blockers.map((uid) => historicalBlock(uid, gone)));
    await db.doc(`users/${p.c}`).set({ username: 'legacy', blockedUsers: [gone, 'kept'] });
    expect((await db.doc(`users/${gone}/private/restrictions`).get()).exists).toBe(false);

    await forgetBlockedAccount(db, gone);
    for (const uid of blockers) expect(await blockList(uid)).toEqual([]);
    expect((await db.doc(`users/${p.c}`).get()).data().blockedUsers).toEqual(['kept']);
  });

  it('account deletion interrupted part way finishes on retry, and the block trigger does not list the account again', async () => {
    const p = pair();
    const gone = `gone_${p.a}`;
    await historicalBlock(p.b, gone); // inbound
    await historicalBlock(gone, p.c); // outbound
    await social(p.c).set({ blockedUsers: [gone] }); // and mutual
    await db.doc(`accountLifecycle/${gone}`).set({ decision: 'delete' });

    const proto = Object.getPrototypeOf(db.doc('users/x'));
    const original = proto.update;
    const spy = vi.spyOn(proto, 'update').mockImplementation(function update(...args) {
      if (this.path === `users/${p.b}/private/social`) return Promise.reject(new Error('interrupted'));
      return original.apply(this, args);
    });
    try {
      await expect(forgetBlockedAccount(db, gone)).rejects.toThrow('interrupted');
    } finally {
      spy.mockRestore();
    }
    // The account's own list is only cleared once everyone else's is.
    expect(await blockList(gone)).toEqual([p.c]);
    expect(await blockList(p.b)).toEqual([gone]);

    await forgetBlockedAccount(db, gone);
    expect(await blockList(p.b)).toEqual([]);
    expect(await blockList(p.c)).toEqual([]);
    expect(await blockList(gone)).toEqual([]);
    await expect.poll(async () => [await hidden(p.b), await hidden(p.c)], poll).toEqual([[], []]);
  });
});
