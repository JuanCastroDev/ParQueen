'use strict';

// PQ447-02 / BC-04: server-authorized discovery, against the Firestore emulator.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { geohashForLocation, geohashQueryBounds } = require('geofire-common');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { discoverPingsHandler, openPings, MAX_CALLS_PER_WINDOW } = require('./discoverPings');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

const CENTER = { lat: 40.7549, lng: -73.984, radiusMiles: 2 };
let sequence = 0;
const uid = (name) => `dp_${name}_${Date.now()}_${(sequence += 1)}`;

const user = (id, extra = {}) => db.doc(`users/${id}`).set({ username: id, status: 'Active', ...extra });
const block = (who, whom) => db.doc(`users/${who}/private/social`).set({ blockedUsers: whom });

// Points spread inside about half a mile of the center.
const point = (i) => ({ lat: CENTER.lat + ((i % 7) - 3) * 0.001, lng: CENTER.lng + ((i % 5) - 2) * 0.0012 });
async function ping(id, finderId, overrides = {}, i = 0) {
  const { lat, lng } = point(i);
  await db.doc(`spots/${id}`).set({
    finderId, finderName: finderId, type: 'free', status: 'available', pingMode: 'now', source: 'my_car',
    lat, lng, geohash: geohashForLocation([lat, lng]), address: `${id} Street`,
    reportedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 1_500_000),
    ...overrides,
  });
}

async function clearSpots() {
  const all = await db.collection('spots').get();
  await Promise.all(all.docs.map((doc) => doc.ref.delete()));
}

const call = (callerUid, data = CENTER) => discoverPingsHandler(
  { auth: callerUid ? { uid: callerUid } : null, data }, { db, now: () => Timestamp.now() },
);
const ids = async (callerUid) => (await call(callerUid)).pings.map((p) => p.id).sort();

describe('discoverPings: who sees what', () => {
  beforeAll(clearSpots);
  afterAll(clearSpots);

  it('leaves out blocked pairs in both directions on the very next call, and nothing else', async () => {
    const [me, blockedByMe, blocksMe, other] = ['me', 'mine', 'theirs', 'other'].map(uid);
    await Promise.all([me, blockedByMe, blocksMe, other].map((id) => user(id)));
    await ping('a', blockedByMe, {}, 1);
    await ping('b', blocksMe, {}, 2);
    await ping('c', other, {}, 3);
    expect(await ids(me)).toEqual(['a', 'b', 'c']);

    // No trigger runs here: the block records themselves are the authority.
    await block(me, [blockedByMe]);
    await block(blocksMe, [me]);
    expect(await ids(me)).toEqual(['c']);
    // The blocked driver does not see the blocker's Ping either.
    await ping('mine', me, {}, 4);
    expect(await ids(blockedByMe)).toEqual(['b', 'c']);
    expect(await ids(blocksMe)).toEqual(['a', 'c']);

    await block(me, []);
    expect(await ids(me)).toEqual(['a', 'c']);
    await clearSpots();
  });

  it('returns only open, unexpired Pings of other drivers, without claim or private fields', async () => {
    const [me, finder, claimer] = ['me', 'finder', 'claimer'].map(uid);
    await Promise.all([me, finder, claimer].map((id) => user(id)));
    await ping('open', finder, { claimGenerationId: 'g'.repeat(64), finderTitle: 'Newcomer' }, 1);
    await ping('claimed', finder, { status: 'interested', interestedUserId: claimer }, 2);
    await ping('occupied', finder, { status: 'occupied' }, 3);
    await ping('expired', finder, { expiresAt: Timestamp.fromMillis(Date.now() - 1000) }, 4);
    await ping('own', me, {}, 5);
    await ping('orphan', '', {}, 6);

    const { pings } = await call(me);
    expect(pings.map((p) => p.id)).toEqual(['open']);
    expect(Object.keys(pings[0]).sort()).toEqual([
      'address', 'expiresAt', 'finderId', 'finderName', 'finderTitle', 'geohash', 'id',
      'lat', 'lng', 'pingMode', 'reportedAt', 'status', 'type',
    ]);
    expect(typeof pings[0].expiresAt).toBe('number');
    await clearSpots();
  });

  it('the block check costs one query however many Pings there are, and more only per blocker', async () => {
    const [me, blocker] = ['me', 'blocker'].map(uid);
    await user(me);
    for (let i = 0; i < 4; i += 1) await ping(`c${i}`, uid(`cf${i}`), {}, i);
    const stats = {};
    await openPings(db, me, CENTER, Timestamp.now(), stats);
    expect(stats.blockReads).toBe(2);
    await block(blocker, [me]);
    await block(uid('second'), [me]);
    await openPings(db, me, CENTER, Timestamp.now(), stats);
    expect(stats.blockReads).toBe(3);
    await clearSpots();
  });

  it('refuses signed-out, suspended, blocked-from-product and deleting callers, and bad areas', async () => {
    const [suspended, barred, deleting, ok] = ['suspended', 'barred', 'deleting', 'ok'].map(uid);
    await user(suspended, { status: 'Suspended' });
    await user(barred, { productAccessBlocked: true });
    await user(deleting);
    await db.doc(`accountLifecycle/${deleting}`).set({ state: 'deleting' });
    await user(ok);
    await expect(call(null)).rejects.toMatchObject({ code: 'unauthenticated' });
    for (const who of [suspended, barred, deleting]) {
      await expect(call(who)).rejects.toMatchObject({ code: 'permission-denied' });
    }
    for (const data of [undefined, {}, { ...CENTER, lat: 91 }, { ...CENTER, lng: '1' }, { ...CENTER, radiusMiles: 0 }, { ...CENTER, radiusMiles: 500 }]) {
      await expect(discoverPingsHandler({ auth: { uid: ok }, data }, { db, now: () => Timestamp.now() }))
        .rejects.toMatchObject({ code: 'invalid-argument' });
    }
  });

  it('stops a looping caller without writing anything', async () => {
    const me = uid('loop');
    await user(me);
    for (let i = 0; i < MAX_CALLS_PER_WINDOW; i += 1) await call(me);
    await expect(call(me)).rejects.toMatchObject({ code: 'resource-exhausted' });
    expect((await db.collection('rateLimits').where('uid', '==', me).get()).size).toBe(0);
  });
});

// Billable Firestore operations for one synthetic map session, old client listeners against the callable.
// Billing model (Firestore pricing): a query is billed one read per returned document and at least one;
// a listener is billed one read per document added or updated in its results, and one for a document
// that leaves them because it changed (not for a delete); a rules get()/exists() is a billed read.
describe('discovery cost per 10 minute map session', () => {
  const SESSION_SECONDS = 600;
  const POLL_SECONDS = 30;
  const POLLS = 1 + SESSION_SECONDS / POLL_SECONDS;
  const RANGES = geohashQueryBounds([CENTER.lat, CENTER.lng], CENTER.radiusMiles * 1609.34);
  const ACCESS_READS = 2; // accountLifecycle/{uid} and users/{uid}
  const table = [];

  const openQuery = ([start, end], now) => db.collection('spots')
    .where('status', '==', 'available').where('expiresAt', '>', now)
    .where('geohash', '>=', start).where('geohash', '<=', end).orderBy('geohash');

  // The installed client's listeners on the same ranges, counting billable changes.
  async function listen() {
    const now = Timestamp.now();
    const state = { reads: 0, seen: new Set() };
    const stops = await Promise.all(RANGES.map((range) => new Promise((resolve, reject) => {
      let first = true;
      const stop = openQuery(range, now).onSnapshot(async (snap) => {
        if (first) {
          first = false;
          state.reads += Math.max(1, snap.size);
          snap.docs.forEach((doc) => state.seen.add(doc.id));
          resolve(stop);
          return;
        }
        for (const change of snap.docChanges()) {
          if (change.type !== 'removed' || (await change.doc.ref.get()).exists) state.reads += 1;
        }
      }, reject);
    })));
    return { state, stop: () => stops.forEach((stop) => stop()) };
  }

  afterAll(async () => {
    await clearSpots();
    console.log(`Discovery, ${RANGES.length} geohash ranges at 2 mi, ${SESSION_SECONDS}s session, poll ${POLL_SECONDS}s`);
    console.table(table);
  });

  it.each([0, 10, 50])('%i open Pings in range, three changes during the session', async (openCount) => {
    await clearSpots();
    const me = uid('viewer');
    await user(me);
    const finders = [];
    for (let i = 0; i < openCount; i += 1) finders.push(uid(`f${i}`));
    await Promise.all(finders.map((finder, i) => ping(`s${i}`, finder, {}, i)));
    const late = uid('late');

    const old = await listen();
    let reads = 0;
    let fixedPerPoll = null;
    for (let poll = 0; poll < POLLS; poll += 1) {
      // Another driver shares, one Ping is claimed, one is deleted.
      if (poll === 5) await ping('late', late, {}, 3);
      if (poll === 10 && openCount) await db.doc('spots/s0').update({ status: 'interested', interestedUserId: late });
      if (poll === 15 && openCount) await db.doc('spots/s1').delete();
      const stats = {};
      await openPings(db, me, CENTER, Timestamp.now(), stats);
      expect(stats.queries).toBe(RANGES.length);
      const total = ACCESS_READS + stats.blockReads + stats.queryReads;
      if (poll === 0) fixedPerPoll = total;
      reads += total;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    old.stop();

    // New: per poll R = 2 access + 1 own block list + max(1, drivers who blocked the viewer)
    // + sum over ranges of max(1, results).
    const inRanges = (await Promise.all(RANGES.map((r) => openQuery(r, Timestamp.now()).get())));
    const endQueryReads = inRanges.reduce((sum, page) => sum + Math.max(1, page.size), 0);
    const oldReads = old.state.reads + 2; // rules: users/{uid} and accountLifecycle/{uid}
    table.push({
      openPings: openCount,
      oldReads,
      oldWrites: 0,
      oldInvocations: 0,
      newReads: reads,
      newWrites: 0,
      newInvocations: POLLS,
      newReadsFirstPoll: fixedPerPoll,
      newReadsLastPoll: ACCESS_READS + 2 + endQueryReads,
    });
    // Formula check on the first poll: a range with no result still bills one read.
    expect(fixedPerPoll).toBeGreaterThanOrEqual(ACCESS_READS + 2 + Math.max(openCount, RANGES.length));
    expect(fixedPerPoll).toBeLessThanOrEqual(ACCESS_READS + 2 + openCount + RANGES.length);
    expect(oldReads).toBeLessThan(reads);
  });
});
