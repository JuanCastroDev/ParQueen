'use strict';

// Conversations per Ping and pair of drivers (WP-50, WP-51; Messages D-01, D-03, F-01, F-03, F-05).
//
// chats/{id} holds two kinds of document:
//  - legacy pair chats, id = sorted "uidA_uidB", created by clients. Those that already had messages keep working
//    for old and new clients (FD-02). Any other one only takes a message while a live Ping connects the two drivers.
//  - per-Ping conversations, kind 'ping', id = p_<hash>. Only the server creates them. One per Ping and pair, for good:
//    removing one never frees its id, so it cannot come back or be started again for the same Ping.
//
// `participants` is who can still see the document: Rules, both client generations and account deletion read it.
// `members` is always both drivers. Removing a conversation takes the driver out of `participants` only.
//
// Parking events are recorded only from confirmed spots/{pingId} changes, whichever client or sweeper made them.

const { createHash } = require('crypto');
const { userRecordDenies: recordDenies } = require('./productAccess');

const ARRIVED = 'arrived_pending_outcome';
const MAX_EVENTS = 60;
const MAX_CONVERSATIONS_PER_PING = 200;
const RESTARTABLE = new Set(['driver-cancelled', 'claim-expired']);
// Order of events recorded with the same time.
const RANK = { 'new-request': 0, claimed: 1, reserved: 1, 'leaving-early': 2, arrived: 3, parked: 4 };
const END_KINDS = new Set(['parked', 'driver-cancelled', 'sharer-cancelled', 'claim-expired', 'ping-ended', 'stopped', 'taken']);

const hashId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
const pingConversationId = (pingId, uidA, uidB) => `p_${hashId('ping', pingId, ...[uidA, uidB].sort())}`;
const isPingConversation = chat => !!chat && chat.kind === 'ping';
const membersOf = chat => (Array.isArray(chat.members) ? chat.members : Array.isArray(chat.participants) ? chat.participants : []);

function millis(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
const claimantOf = spot => (spot && (spot.status === 'interested' || spot.status === 'occupied') && typeof spot.interestedUserId === 'string'
  && spot.interestedUserId ? spot.interestedUserId : null);
const claimKey = (spot, fallbackMs) => millis(spot.claimStartedAt) ?? fallbackMs;

/** The event a claim leaves in the conversation. The id comes from the claim, so recording it twice changes nothing. */
function claimEvent(spot, atMs) {
  const startedMs = claimKey(spot, atMs);
  const reservedFor = spot.claimState === 'committed' ? millis(spot.reportedAt) : null;
  return { id: `claim-${startedMs}`, kind: reservedFor !== null ? 'reserved' : 'claimed', atMs: startedMs, ...(reservedFor !== null ? { timeMs: reservedFor } : {}) };
}

/**
 * What one spots/{pingId} write means for its conversations. `driver` names the conversation it belongs to;
 * `others` is for every driver except that one. Nothing is guessed: an unclear change yields no event.
 */
function deriveSpotChanges(before, after, nowMs) {
  if (!before) return [];
  const was = claimantOf(before);
  const is = claimantOf(after);
  const wasKey = was ? claimKey(before, nowMs) : null;
  const changes = [];
  const add = (target, kind, id, extra = {}) => changes.push({ ...target, event: { id, kind, atMs: nowMs, ...extra } });

  if (!after) {
    const expired = before.source === 'admin' || before.status === 'occupied' || (millis(before.expiresAt) ?? 0) <= nowMs;
    if (expired) add({ others: null }, 'ping-ended', 'end');
    else {
      if (was) add({ driver: was }, 'sharer-cancelled', 'end');
      add({ others: was }, 'stopped', 'end');
    }
    return changes;
  }

  const sameClaim = was && is === was && claimKey(after, nowMs) === wasKey;
  if (was && !sameClaim) {
    const releasedMs = millis(after.claimAutoReleasedAt);
    const autoReleased = releasedMs !== null && releasedMs !== millis(before.claimAutoReleasedAt);
    const deadline = before.claimState === 'committed' ? millis(before.claimAutoReleaseAt) : millis(before.interestExpiresAt);
    const kind = autoReleased || (deadline !== null && deadline <= nowMs) ? 'claim-expired' : 'driver-cancelled';
    add({ driver: was }, kind, `release-${wasKey}`);
  }
  if (is && !sameClaim) changes.push({ driver: is, event: claimEvent(after, nowMs) });
  if (is) {
    const key = claimKey(after, nowMs);
    const became = (field, value) => after[field] === value && !(sameClaim && before[field] === value);
    if (sameClaim && after.ownerLeavingNow && !before.ownerLeavingNow) add({ driver: is }, 'leaving-early', `leaving-${key}`);
    if (became('claimState', ARRIVED)) add({ driver: is }, 'arrived', `arrived-${key}`);
    if (became('claimState', 'completed_success')) add({ driver: is }, 'parked', 'end');
    if (became('claimState', 'unconfirmed')) add({ driver: is }, 'ping-ended', 'end');
    if (after.status === 'occupied' && before.status !== 'occupied') add({ others: is }, 'taken', 'end');
  }
  return changes;
}

const eventMs = event => millis(event.at) ?? event.atMs ?? 0;

/**
 * The state that a list of events adds up to. Deliveries can arrive late or out of order, so the state is always
 * recomputed from the sorted list, never stepped. A new claim or an accepted repeat request opens the next attempt.
 */
function projectEvents(events) {
  const sorted = [...events].sort((a, b) => eventMs(a) - eventMs(b) || (RANK[a.kind] ?? 5) - (RANK[b.kind] ?? 5));
  let attempt = 1;
  let ended = null;
  for (const event of sorted) {
    if (END_KINDS.has(event.kind)) ended = ended ?? event;
    else if (ended && (event.kind === 'claimed' || event.kind === 'reserved' || event.kind === 'new-request')) { attempt += 1; ended = null; }
    event.attempt = attempt;
  }
  return { events: sorted, attempt, state: ended ? 'ended' : 'open', endReason: ended ? ended.kind : null, endedAtMs: ended ? eventMs(ended) : null };
}

/** The write that adds `incoming` to a conversation, or null when it changes nothing. */
function eventsPatch(chat, incoming, Timestamp) {
  const events = Array.isArray(chat.events) ? chat.events.map(event => ({ ...event })) : [];
  const known = new Set(events.map(event => event.id));
  const fresh = incoming.filter(event => !known.has(event.id) && (events.length < MAX_EVENTS || END_KINDS.has(event.kind)));
  if (fresh.length === 0) return null;
  for (const { atMs, timeMs, ...event } of fresh) {
    events.push({ ...event, at: Timestamp.fromMillis(atMs), ...(timeMs !== undefined ? { time: Timestamp.fromMillis(timeMs) } : {}) });
  }
  const next = projectEvents(events);
  return {
    events: next.events, attempt: next.attempt, state: next.state, endReason: next.endReason,
    endedAt: next.endedAtMs === null ? null : Timestamp.fromMillis(next.endedAtMs),
  };
}

/** Why this driver pair can't talk about this Ping right now: null, 'taken' or 'ended'. Reads the live Ping. */
function livePingRefusal(spot, driverId, sharerId, nowMs) {
  if (!spot || spot.finderId !== sharerId) return 'ended';
  const claimant = claimantOf(spot);
  if (spot.status === 'available') return (millis(spot.expiresAt) ?? 0) > nowMs ? null : 'ended';
  if (spot.status === 'interested') return claimant === driverId ? null : 'taken';
  if (spot.status === 'occupied') return claimant === driverId && spot.claimState === ARRIVED ? null : claimant === driverId ? 'ended' : 'taken';
  return 'ended';
}

const UNAVAILABLE_MESSAGE = "You can't message this user.";

// A deleted, deleting or suspended account takes no new contact. History stays readable.
async function accountIsReachable(tx, db, uid) {
  const [fence, user] = await Promise.all([tx.get(db.doc(`accountLifecycle/${uid}`)), tx.get(db.doc(`users/${uid}`))]);
  return !fence.exists && user.exists && !recordDenies(user.data());
}

const LEGACY_SPOT_LIMIT = 20;

/**
 * A pair chat with history from before this release keeps working (FD-02). This server stamps pingGate on the first
 * message it admits, so "has messages and no pingGate" means it was already a conversation.
 */
async function isHistoricalPairChat(tx, chatRef, chat) {
  if (chat.pingGate) return false;
  if (chat.lastMessageTimestamp) return true;
  return !(await tx.get(chatRef.collection('messages').limit(1))).empty;
}

/**
 * The live Ping that lets `uid` write to `other` in a pair chat, or null. Same eligibility as openConversation: a
 * driver may ask about an open Ping or one they hold; a sharer may write to the driver holding their Ping, or answer
 * about the open Ping this chat was last admitted for. A per-Ping conversation that is over, restricted or removed for
 * that Ping and pair closes this route too.
 */
async function livePairPing(tx, db, chat, uid, other, nowMs) {
  const spots = db.collection('spots');
  const answering = chat.pingGate && typeof chat.pingGate.pingId === 'string' ? chat.pingGate.pingId : null;
  const [asDriver, asSharer, open, answered] = await Promise.all([
    tx.get(spots.where('finderId', '==', other).where('interestedUserId', '==', uid).limit(LEGACY_SPOT_LIMIT)),
    tx.get(spots.where('finderId', '==', uid).where('interestedUserId', '==', other).limit(LEGACY_SPOT_LIMIT)),
    tx.get(spots.where('finderId', '==', other).where('status', '==', 'available').limit(LEGACY_SPOT_LIMIT)),
    answering ? tx.get(db.doc(`spots/${answering}`)) : null,
  ]);
  const candidates = [
    ...[...asDriver.docs, ...open.docs].map(spot => ({ spot, sharerId: other, driverId: uid })),
    ...[...asSharer.docs, ...(answered && answered.exists ? [answered] : [])].map(spot => ({ spot, sharerId: uid, driverId: other })),
  ];
  for (const { spot, sharerId, driverId } of candidates) {
    if (livePingRefusal(spot.data(), driverId, sharerId, nowMs) !== null) continue;
    const own = await tx.get(db.doc(`chats/${pingConversationId(spot.id, uid, other)}`));
    const conversation = own.exists ? own.data() : null;
    if (conversation && (conversation.restrictedAt || conversation.state === 'ended' || (conversation.participants || []).length < 2)) continue;
    return spot.id;
  }
  return null;
}

/**
 * sendMessage's extra checks. Returns what to merge into the chat along with the message (a pair chat's pingGate),
 * or null.
 */
async function assertConversationOpen({ tx, db, chatRef, chat, uid, attempt, HttpsError, nowMs }) {
  const refuse = code => { throw new HttpsError('failed-precondition', 'This conversation can no longer receive messages.', { code }); };
  const members = membersOf(chat);
  // Neutral on purpose: the same answer as a block, so it never says that the other driver removed it.
  if (members.some(member => !chat.participants.includes(member))) {
    throw new HttpsError('permission-denied', UNAVAILABLE_MESSAGE, { code: 'conversation-unavailable' });
  }
  const others = members.filter(member => member !== uid);
  for (const other of others) {
    if (!(await accountIsReachable(tx, db, other))) {
      throw new HttpsError('permission-denied', UNAVAILABLE_MESSAGE, { code: 'conversation-unavailable' });
    }
  }
  if (!isPingConversation(chat)) {
    if (await isHistoricalPairChat(tx, chatRef, chat)) return null;
    const pingId = others.length === 1 ? await livePairPing(tx, db, chat, uid, others[0], nowMs) : null;
    if (!pingId) refuse('conversation-ended');
    return { pingGate: { pingId } };
  }
  if (chat.restrictedAt) throw new HttpsError('permission-denied', UNAVAILABLE_MESSAGE, { code: 'conversation-unavailable' });
  if (chat.state === 'ended') refuse('conversation-ended');
  // A message written for an earlier request never lands in a later one.
  if (attempt !== undefined && attempt !== chat.attempt) refuse('conversation-ended');
  const spotSnap = await tx.get(db.doc(`spots/${chat.pingId}`));
  const refusal = livePingRefusal(spotSnap.exists ? spotSnap.data() : null, chat.driverId, chat.sharerId, nowMs);
  if (refusal) refuse(`conversation-${refusal}`);
  return null;
}

const SPOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const OP_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;

/**
 * deps: { db, HttpsError, FieldValue, Timestamp, checkRateLimit, assertProductAccess, throwIfDeleting, userRecordDenies, usersAreBlocked, hooks }
 */
function createConversationHandlers(deps) {
  const { db, HttpsError, FieldValue, Timestamp, checkRateLimit, assertProductAccess, throwIfDeleting, userRecordDenies, usersAreBlocked, hooks } = deps;
  const fail = (code, message = 'This conversation is not available.') => new HttpsError('failed-precondition', message, { code });
  const chats = () => db.collection('chats');

  // The same fence sendMessage reads: a deletion or suspension that commits first stops this write.
  async function assertCallerInTransaction(tx, uid) {
    throwIfDeleting(await tx.get(db.doc(`accountLifecycle/${uid}`)));
    const caller = await tx.get(db.doc(`users/${uid}`));
    if (userRecordDenies(caller.exists ? caller.data() : null)) throw new HttpsError('permission-denied', 'Product access is not available.');
  }

  /** Opens (or returns) the one conversation this pair has about this Ping. Everything but the ids comes from the Ping. */
  async function openConversation(request) {
    if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    const uid = request.auth.uid;
    await assertProductAccess(uid);
    const { pingId, otherUserId } = request.data || {};
    if (typeof pingId !== 'string' || !SPOT_ID_RE.test(pingId) || typeof otherUserId !== 'string' || !otherUserId
      || otherUserId.length > 128 || otherUserId.includes('/') || otherUserId === uid) {
      throw new HttpsError('invalid-argument', 'A valid pingId and otherUserId are required.');
    }
    await checkRateLimit(uid, 'openConversation', { limit: 60, windowSec: 3600 });
    const chatRef = chats().doc(pingConversationId(pingId, uid, otherUserId));
    if (typeof hooks.beforeProtectedWrite === 'function') await hooks.beforeProtectedWrite({ uid, op: 'openConversation' });

    return db.runTransaction(async tx => {
      await assertCallerInTransaction(tx, uid);
      const [chatSnap, spotSnap] = await Promise.all([tx.get(chatRef), tx.get(db.doc(`spots/${pingId}`))]);
      if (chatSnap.exists) {
        if (!chatSnap.data().participants.includes(uid)) throw fail('conversation-removed');
        return { conversationId: chatRef.id, created: false };
      }
      const spot = spotSnap.exists ? spotSnap.data() : null;
      const sharerId = spot && spot.finderId;
      if (sharerId !== uid && sharerId !== otherUserId) throw fail('conversation-ended');
      const driverId = sharerId === uid ? otherUserId : uid;
      const nowMs = Date.now();
      const refusal = livePingRefusal(spot, driverId, sharerId, nowMs);
      if (refusal) throw fail(`conversation-${refusal}`);
      // A sharer answers drivers; the only one they may write to first is the driver holding their Ping.
      if (sharerId === uid && claimantOf(spot) !== driverId) throw fail('conversation-unavailable');
      if (!(await accountIsReachable(tx, db, otherUserId)) || await usersAreBlocked(tx, uid, otherUserId)) throw fail('conversation-unavailable');

      const members = [uid, otherUserId].sort();
      const address = typeof spot.address === 'string' ? spot.address.slice(0, 500) : '';
      const claimed = claimantOf(spot) === driverId ? eventsPatch({}, [claimEvent(spot, nowMs)], Timestamp) : null;
      tx.set(chatRef, {
        id: chatRef.id, kind: 'ping', pingId, sharerId, driverId, members, participants: members,
        address, relatedSpotTitle: address, // relatedSpotTitle: what already-installed clients show.
        startedBy: uid, createdAt: FieldValue.serverTimestamp(),
        events: [], attempt: 1, state: 'open', endReason: null, endedAt: null, ...claimed,
      });
      return { conversationId: chatRef.id, created: true };
    });
  }

  /** F-01 / F-05: one explicit repeat request after the driver cancelled or the claim ran out. It never claims. */
  async function startRequest(request) {
    if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    const uid = request.auth.uid;
    await assertProductAccess(uid);
    const { conversationId, opId } = request.data || {};
    if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId) || typeof opId !== 'string' || !OP_ID_RE.test(opId)) {
      throw new HttpsError('invalid-argument', 'A valid conversationId and opId are required.');
    }
    const chatRef = chats().doc(conversationId);
    const started = chat => (chat && chat.driverId === uid && chat.repeat && chat.repeat.opId === opId ? { status: 'started', attempt: chat.repeat.attempt } : null);
    const before = await chatRef.get();
    const replay = before.exists && started(before.data());
    if (replay) return replay; // the same request again: same answer, no allowance or quota used.
    await checkRateLimit(uid, 'startRequest', { limit: 10, windowSec: 3600 });
    if (typeof hooks.beforeProtectedWrite === 'function') await hooks.beforeProtectedWrite({ uid, op: 'startRequest' });

    return db.runTransaction(async tx => {
      await assertCallerInTransaction(tx, uid);
      const chatSnap = await tx.get(chatRef);
      const chat = chatSnap.exists ? chatSnap.data() : null;
      if (!isPingConversation(chat) || chat.driverId !== uid || !chat.participants.includes(uid)) throw fail('request-ineligible');
      const done = started(chat);
      if (done) return done;
      if (chat.repeat) throw fail('request-used');
      if (chat.participants.length !== 2 || chat.restrictedAt || chat.state !== 'ended' || !RESTARTABLE.has(chat.endReason)) throw fail('request-ineligible');
      const spotSnap = await tx.get(db.doc(`spots/${chat.pingId}`));
      const spot = spotSnap.exists ? spotSnap.data() : null;
      const nowMs = Date.now();
      const availableNow = spot && spot.status === 'available' && (millis(spot.reportedAt) ?? Infinity) <= nowMs
        && livePingRefusal(spot, uid, chat.sharerId, nowMs) === null;
      if (!availableNow || !(await accountIsReachable(tx, db, chat.sharerId)) || await usersAreBlocked(tx, uid, chat.sharerId)) {
        throw fail('request-ineligible');
      }
      const patch = eventsPatch(chat, [{ id: `request-${opId}`, kind: 'new-request', atMs: Math.max(nowMs, (millis(chat.endedAt) ?? 0) + 1) }], Timestamp);
      if (!patch || patch.state !== 'open') throw fail('request-ineligible');
      tx.update(chatRef, { ...patch, repeat: { opId, attempt: patch.attempt, startedAt: Timestamp.fromMillis(nowMs) } });
      return { status: 'started', attempt: patch.attempt };
    });
  }

  /** Records one spots/{pingId} write in that Ping's conversations. Safe to repeat and to receive out of order. */
  async function recordSpotChange(pingId, before, after, nowMs) {
    const changes = deriveSpotChanges(before, after, nowMs);
    if (changes.length === 0) return 0;
    const snap = await chats().where('pingId', '==', pingId).limit(MAX_CONVERSATIONS_PER_PING).get();
    let written = 0;
    for (const { ref } of snap.docs) {
      written += await db.runTransaction(async tx => {
        const fresh = await tx.get(ref);
        const chat = fresh.exists ? fresh.data() : null;
        if (!isPingConversation(chat) || chat.restrictedAt || chat.deleting) return 0;
        const incoming = changes.filter(change => (change.driver !== undefined ? change.driver === chat.driverId : change.others !== chat.driverId)).map(change => change.event);
        const patch = incoming.length ? eventsPatch(chat, incoming, Timestamp) : null;
        if (!patch) return 0;
        if (await usersAreBlocked(tx, chat.driverId, chat.sharerId)) {
          // Nothing about the other driver after a block, and unblocking later does not reopen it.
          tx.update(ref, { restrictedAt: FieldValue.serverTimestamp() });
          return 0;
        }
        tx.update(ref, patch);
        return 1;
      });
    }
    return written;
  }

  /**
   * Takes one driver out of a per-Ping conversation. The other driver's copy is untouched, and the document stays
   * so the same Ping and pair can never be opened again (F-03). Messages go once neither driver has it.
   */
  async function removeForDriver(chatRef, uid) {
    const emptied = await db.runTransaction(async tx => {
      const [snap, caller] = await Promise.all([tx.get(chatRef), tx.get(db.doc(`users/${uid}`))]);
      if (!snap.exists || !snap.data().participants.includes(uid)) return false;
      if (userRecordDenies(caller.exists ? caller.data() : null)) throw new HttpsError('permission-denied', 'Product access is not available.');
      tx.set(chatRef, { participants: FieldValue.arrayRemove(uid), removedBy: { [uid]: FieldValue.serverTimestamp() } }, { merge: true });
      return snap.data().participants.length === 1;
    });
    if (emptied) await db.recursiveDelete(chatRef.collection('messages'));
  }

  return { openConversation, startRequest, recordSpotChange, removeForDriver };
}

module.exports = {
  createConversationHandlers, assertConversationOpen, pingConversationId, isPingConversation, membersOf,
  deriveSpotChanges, projectEvents, eventsPatch, livePingRefusal,
};
