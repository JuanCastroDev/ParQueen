'use strict';

// Server-authorized discovery of open Pings (PQ447-02, SG-03, BC-04).
//
// Firestore Rules cannot filter a query, so while a signed-in driver may list
// `spots` where status == 'available', a blocked pair still receives each
// other's Pings. This callable runs the same geohash queries with the Admin
// SDK and leaves out every Ping whose finder is in a blocked pair with the
// caller. The block records themselves are read on each call (not the derived
// hidden list), so a block applies on the next call with no trigger or
// backfill in between. Drivers who blocked the caller are found with one query
// (the collection-group index on private.blockedUsers), so the block check does
// not grow with the number of Pings. STEP 2 of firestore.rules then refuses the open list.

const { HttpsError } = require('firebase-functions/v2/https');
const { geohashQueryBounds } = require('geofire-common');
const { assertProductAccess } = require('./productAccess');
const { blockedUsersOf } = require('./blockAuthority');

const MILES_TO_METERS = 1609.34;
const MAX_RADIUS_MILES = 10;
const RANGE_LIMIT = 200;
const WINDOW_MS = 60_000;
const MAX_CALLS_PER_WINDOW = 60;
const MAX_TRACKED_CALLERS = 5000;

// What an open Ping shows to a driver who is not part of it. Claim fields,
// generation ids and the saved-car marker stay on the server.
const TEXT_FIELDS = [
  'type', 'status', 'address', 'geohash', 'finderId', 'finderName', 'finderTitle',
  'finderVehicleColor', 'finderVehicleType', 'finderVehicleBrand', 'pingMode', 'originSpotId',
];
const NUMBER_FIELDS = ['lat', 'lng'];
const TIME_FIELDS = ['reportedAt', 'expiresAt'];

// Per instance, so it costs no reads or writes. It stops a looping client; it
// is not an authorization boundary (App Check, auth and product access are).
const recentCalls = new Map();

function assertNotLooping(uid, nowMs) {
  const entry = recentCalls.get(uid);
  if (!entry || nowMs - entry.startMs >= WINDOW_MS) {
    if (recentCalls.size >= MAX_TRACKED_CALLERS) recentCalls.clear();
    recentCalls.set(uid, { startMs: nowMs, count: 1 });
    return;
  }
  entry.count += 1;
  if (entry.count > MAX_CALLS_PER_WINDOW) {
    throw new HttpsError('resource-exhausted', 'Too many requests. Try again later.');
  }
}

function parseArea(data) {
  const { lat, lng, radiusMiles } = data || {};
  const within = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  if (!within(lat, -90, 90) || !within(lng, -180, 180) || !within(radiusMiles, 0.05, MAX_RADIUS_MILES)) {
    throw new HttpsError('invalid-argument', 'A valid search area is required.');
  }
  return { lat, lng, radiusMiles };
}

const millis = (value) => (value && typeof value.toMillis === 'function' ? value.toMillis() : null);

function publicPing(id, data) {
  const ping = { id };
  for (const field of TEXT_FIELDS) if (typeof data[field] === 'string') ping[field] = data[field];
  for (const field of NUMBER_FIELDS) if (typeof data[field] === 'number') ping[field] = data[field];
  for (const field of TIME_FIELDS) if (millis(data[field]) !== null) ping[field] = millis(data[field]);
  return ping;
}

/**
 * The open Pings in the geohash cells covering the area, without blocked pairs.
 * As with the client query it replaces, a cell can reach past the radius; the
 * client applies the exact distance. `stats` receives the billable reads.
 */
async function openPings(db, uid, area, now, stats = {}) {
  const bounds = geohashQueryBounds([area.lat, area.lng], area.radiusMiles * MILES_TO_METERS);
  const ranges = [...new Map(bounds.map((range) => [range.join('|'), range])).values()];
  const [own, inbound, ...pages] = await Promise.all([
    db.doc(`users/${uid}/private/social`).get(),
    db.collectionGroup('private').where('blockedUsers', 'array-contains', uid).get(),
    ...ranges.map(([start, end]) => db.collection('spots')
      .where('status', '==', 'available')
      .where('expiresAt', '>', now)
      .where('geohash', '>=', start)
      .where('geohash', '<=', end)
      .orderBy('geohash')
      .limit(RANGE_LIMIT)
      .get()),
  ]);

  const found = new Map();
  for (const page of pages) for (const doc of page.docs) found.set(doc.id, doc.data());
  const hidden = new Set(blockedUsersOf(own));
  for (const doc of inbound.docs) if (doc.id === 'social') hidden.add(doc.ref.parent.parent.id);

  stats.queries = ranges.length;
  // A query is billed at least one read, even with no result.
  stats.queryReads = pages.reduce((sum, page) => sum + Math.max(1, page.size), 0);
  stats.blockReads = 1 + Math.max(1, inbound.size);

  return [...found.entries()]
    // The caller's own Pings have their own live listener. A Ping without a
    // finder cannot be checked against a block list.
    .filter(([, ping]) => typeof ping.finderId === 'string' && ping.finderId
      && ping.finderId !== uid && !hidden.has(ping.finderId))
    .map(([id, ping]) => publicPing(id, ping));
}

async function discoverPingsHandler(request, { db, now }) {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Authentication required.');
  const area = parseArea(request.data);
  const at = now();
  assertNotLooping(uid, at.toMillis());
  await assertProductAccess(uid, db);
  return { pings: await openPings(db, uid, area, at) };
}

module.exports = { discoverPingsHandler, openPings, MAX_CALLS_PER_WINDOW, MAX_RADIUS_MILES };
