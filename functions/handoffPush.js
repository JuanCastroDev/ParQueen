'use strict';

// Handoff and message pushes, driven by documents other code already commits.
// The push is a side effect: it never writes claim, handoff or chat state.
//
// A trigger may run twice or late. Each push is reserved once in
// notificationDeliveries, and an event older than MAX_EVENT_AGE_MS is dropped,
// because "the driver has arrived" an hour later is false.
const { Timestamp } = require('firebase-admin/firestore');
const { createHash } = require('crypto');
const { sendToUser } = require('./pushDelivery');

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

async function reserveDelivery(db, id, record) {
  const ref = db.doc(`notificationDeliveries/${id}`);
  return db.runTransaction(async (tx) => {
    if ((await tx.get(ref)).exists) return false;
    tx.set(ref, { ...record, status: 'reserved', reservedAt: Timestamp.now() });
    return true;
  });
}

async function sendOnce(id, record, message, deps) {
  if (!(await reserveDelivery(deps.db, id, record))) return { status: 'skipped', reason: 'duplicate' };
  const result = await sendToUser(record.recipientUserId, {
    ...message,
    fromUid: record.actorUserId,
    data: { ...message.data, deliveryId: id },
  }, deps);
  await deps.db.doc(`notificationDeliveries/${id}`).update({
    status: result.status,
    completedAt: Timestamp.now(),
    failureCode: result.code || result.reason || null,
  });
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
  // Clients may write some of these types under any id, as often as they like.
  // The key is what happened, not the document, so repeats stay quiet.
  const window = Math.floor(Date.parse(event.time) / (notice.type === 'delayed' ? DELAY_WINDOW_MS : MAX_EVENT_AGE_MS));
  return sendOnce(
    deliveryIdOf('notice', notice.type, notice.spotId, notice.targetUserId, actor, window),
    { functionName: 'pushHandoffNotice', spotId: notice.spotId, actorUserId: actor, recipientUserId: notice.targetUserId },
    { category: 'handoffs', titleKey: `${copy}_title`, bodyKey: `${copy}_body`, data },
    deps,
  );
}

async function pushNewMessage(event, deps) {
  const { chatId, messageId } = event.params || {};
  const senderId = event.data?.data?.()?.senderId;
  if (!chatId || !messageId || typeof senderId !== 'string' || !eventIsFresh(event, deps.now())) {
    return { status: 'skipped', reason: 'event' };
  }
  const chat = await deps.db.doc(`chats/${chatId}`).get();
  const participants = chat.exists && !chat.data().deleting ? chat.data().participants : null;
  if (!Array.isArray(participants) || !participants.includes(senderId)) return { status: 'skipped', reason: 'event' };
  const recipient = participants.find((uid) => typeof uid === 'string' && uid !== senderId);
  if (!recipient) return { status: 'skipped', reason: 'event' };
  return sendOnce(
    deliveryIdOf('message', chatId, messageId, recipient),
    { functionName: 'pushNewMessage', spotId: null, actorUserId: senderId, recipientUserId: recipient },
    {
      category: 'messages',
      titleKey: 'message_title',
      bodyKey: 'message_body',
      data: { navigationVersion: '1', navigationType: 'notifications' },
      // One lock-screen entry per conversation, not one per message.
      collapseKey: deliveryIdOf('chat', chatId).slice(0, 45),
    },
    deps,
  );
}

module.exports = {
  MAX_EVENT_AGE_MS, NOTICE_COPY, handoffStep, pushHandoffNotice, pushHandoffProgress, pushNewMessage,
};
