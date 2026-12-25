'use strict';

// Handoff pushes, driven by documents other code already commits.
// The push is a side effect: it never writes claim, handoff or chat state.
//
// A trigger may run twice or late. Each push is leased in
// notificationDeliveries (see pushDelivery), and an event older than
// MAX_EVENT_AGE_MS is dropped, because "the driver has arrived" an hour later
// is false.
//
// A spotNotifications document is a claim that something happened, and
// installed clients write some of them. No push is sent until the Ping and the
// feedback the server holds agree with it.
const { createHash } = require('crypto');
const { finishDelivery, reserveDelivery, sendToUser } = require('./pushDelivery');

const MAX_EVENT_AGE_MS = 10 * 60 * 1000;
const DELAY_WINDOW_MS = 3 * 60 * 1000;

// spotNotifications type -> copy. nearby_spot and scheduled_claim_reminder
// are pushed by the function that writes them.
const NOTICE_COPY = Object.freeze({
  claimer_cancelled: 'claimer_cancelled',
  cancelled: 'ping_cancelled',
  scheduled_claim_auto_released: 'released_claimer',
  scheduled_claim_released_owner: 'released_owner',
  owner_leaving_now: 'leaving_now',
  delayed: 'delayed',
  handoff_success: 'handoff_success',
});

function deliveryIdOf(...parts) {
  return `push_${createHash('sha256').update(parts.map(String).join('\u001f')).digest('hex')}`;
}

function eventIsFresh(event, nowMs) {
  const at = Date.parse(event && event.time);
  return Number.isFinite(at) && nowMs - at <= MAX_EVENT_AGE_MS;
}

async function sendOnce(id, record, message, deps) {
  const ref = deps.db.doc(`notificationDeliveries/${id}`);
  const state = await reserveDelivery(deps.db, ref, record, deps.now());
  if (state === 'done') return { status: 'skipped', reason: 'duplicate' };
  if (state === 'busy') throw new Error('push delivery in flight');
  const result = await sendToUser(record.recipientUserId, {
    ...message,
    fromUid: record.actorUserId,
    collapseKey: id.slice(0, 64),
    data: { ...message.data, deliveryId: id },
  }, deps);
  await finishDelivery(ref, result);
  return result;
}

function pingData(spotId) {
  return { navigationVersion: '1', navigationType: 'ping', spotId };
}

// What just happened to the finder's Ping, or null.
function handoffStep(before, after) {
  if (!after || typeof after.finderId !== 'string' || !after.finderId) return null;
  const claimer = after.interestedUserId;
  if (typeof claimer !== 'string' || !claimer || claimer === after.finderId) return null;
  const sameClaim = !!before && before.interestedUserId === claimer
    && (before.claimGenerationId || null) === (after.claimGenerationId || null);
  if (after.status === 'interested') {
    if (!sameClaim || before.status !== 'interested') {
      return { step: 'claimed', body: after.claimState === 'committed' ? 'claimed_scheduled_body' : 'claimed_heading_body' };
    }
    if (before.claimState === 'committed' && after.claimState === 'heading') return { step: 'heading', body: 'heading_body' };
    return null;
  }
  if (after.status === 'occupied' && after.claimState === 'arrived_pending_outcome'
    && before?.claimState !== 'arrived_pending_outcome') return { step: 'arrived', body: 'arrived_body' };
  return null;
}

async function pushHandoffProgress(event, deps) {
  const spotId = event.params?.spotId;
  const step = handoffStep(event.data?.before?.data(), event.data?.after?.data());
  if (!step || !spotId || !eventIsFresh(event, deps.now())) return { status: 'skipped', reason: 'event' };
  const after = event.data.after.data();
  const current = await deps.db.doc(`spots/${spotId}`).get();
  const live = current.exists ? current.data() : null;
  if (!live || live.interestedUserId !== after.interestedUserId || live.claimState !== after.claimState
    || (live.claimGenerationId || null) !== (after.claimGenerationId || null)) {
    return { status: 'skipped', reason: 'superseded' };
  }
  const cycle = after.claimGenerationId || (after.claimStartedAt?.toMillis?.() ?? 'legacy');
  return sendOnce(
    deliveryIdOf('handoff', spotId, step.step, after.interestedUserId, cycle),
    { functionName: 'pushHandoffProgress', spotId, actorUserId: after.interestedUserId, recipientUserId: after.finderId },
    { category: 'handoffs', titleKey: `${step.step}_title`, bodyKey: step.body, data: pingData(spotId) },
    deps,
  );
}

const SUCCESS_OUTCOMES = ['participant_success', 'success'];

// Does the server's own state back what this notice says? Returns how often
// this kind of push may repeat, or null when it must not be sent.
async function verifyNotice(db, notice, actor, eventMs) {
  const { type, spotId, targetUserId: target } = notice;
  if (spotId.includes('/') || !spotId) return null;
  const snap = await db.doc(`spots/${spotId}`).get();
  const spot = snap.exists ? snap.data() : null;
  const every = (ms) => Math.floor(eventMs / ms);
  const claim = () => spot.claimGenerationId || spot.claimStartedAt?.toMillis?.() || 'legacy';

  // Server-only types: refused if the claim they say ended is still held.
  if (type === 'cancelled' || type === 'scheduled_claim_auto_released') {
    return spot?.interestedUserId === target ? null : [every(MAX_EVENT_AGE_MS)];
  }
  if (type === 'scheduled_claim_released_owner') {
    return spot && actor && spot.interestedUserId === actor ? null : [every(MAX_EVENT_AGE_MS)];
  }
  if (!actor) return null;
  if (type === 'handoff_success') {
    if (actor.includes('/')) return null;
    const feedback = (await db.doc(`spotFeedback/${spotId}_${actor}`).get()).data();
    if (!feedback || feedback.userId !== actor || feedback.finderId !== target
      || !SUCCESS_OUTCOMES.includes(feedback.outcome)) return null;
    if (spot && (spot.finderId !== target || spot.interestedUserId !== actor)) return null;
    return []; // one per finder, driver and Ping, ever.
  }
  if (!spot) return null;
  if (type === 'claimer_cancelled') {
    return spot.finderId === target && spot.interestedUserId !== actor ? [every(MAX_EVENT_AGE_MS)] : null;
  }
  // delayed and owner_leaving_now: only the owner, only to the driver holding the Ping.
  if (spot.finderId !== actor || spot.interestedUserId !== target) return null;
  if (type === 'owner_leaving_now') {
    return spot.status === 'interested' && spot.ownerLeavingNow === true ? [claim()] : null;
  }
  if (type === 'delayed') {
    const live = ['interested', 'occupied'].includes(spot.status)
      && !['completed_success', 'unconfirmed'].includes(spot.claimState);
    return live ? [claim(), every(DELAY_WINDOW_MS)] : null;
  }
  return null;
}

async function pushHandoffNotice(event, deps) {
  const notice = event.data?.data?.();
  const copy = notice && Object.prototype.hasOwnProperty.call(NOTICE_COPY, notice.type) ? NOTICE_COPY[notice.type] : null;
  if (!copy || typeof notice.targetUserId !== 'string' || !notice.targetUserId
    || typeof notice.spotId !== 'string' || !eventIsFresh(event, deps.now())) {
    return { status: 'skipped', reason: 'event' };
  }
  const actor = notice.senderId || notice.subjectUserId || null;
  if (actor === notice.targetUserId) return { status: 'skipped', reason: 'event' };
  // The Ping behind a cancelled notice is gone, so it opens the bell list.
  const data = notice.type === 'cancelled'
    ? { navigationVersion: '1', navigationType: 'notifications' }
    : pingData(notice.spotId);
  const repeat = await verifyNotice(deps.db, notice, actor, Date.parse(event.time));
  if (!repeat) return { status: 'skipped', reason: 'unverified' };
  // Clients may write some of these types under any id, as often as they like.
  // The key is what happened, not the document, so repeats stay quiet.
  return sendOnce(
    deliveryIdOf('notice', notice.type, notice.spotId, notice.targetUserId, actor, ...repeat),
    { functionName: 'pushHandoffNotice', spotId: notice.spotId, actorUserId: actor, recipientUserId: notice.targetUserId },
    { category: 'handoffs', titleKey: `${copy}_title`, bodyKey: `${copy}_body`, data },
    deps,
  );
}

module.exports = {
  MAX_EVENT_AGE_MS, NOTICE_COPY, handoffStep, pushHandoffNotice, pushHandoffProgress,
};
