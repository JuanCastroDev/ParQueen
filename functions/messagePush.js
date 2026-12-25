'use strict';

// "New parking message" push (WP-54, Messages D-05). The payload never holds a name, an address, message text or a user
// id: only that there is a message, and which conversation to open. Legacy pair ids are built from user ids, so for those
// the push opens the inbox instead.

const { membersOf, isArchive } = require('./conversations');

const MAX_AGE_MS = 10 * 60_000; // a delivery that is retried much later is no longer news.
const CONVERSATION_ID_RE = /^p_[A-Za-z0-9_-]{43}$/;

function createMessagePush({ db, Timestamp, stableId, sendToUser, userRecordDenies, now = () => Date.now() }) {
  return async function notifyNewMessage(event) {
    const { chatId, messageId } = event.params || {};
    const message = event.data && event.data.data && event.data.data();
    if (!chatId || !messageId || !message || typeof message.senderId !== 'string' || typeof event.id !== 'string' || !event.id) return 'ignored';
    if (chatId.startsWith('l_')) return 'archive'; // copied history, not a new message.
    const sentAt = message.timestamp && typeof message.timestamp.toMillis === 'function' ? message.timestamp.toMillis() : 0;
    if (now() - sentAt > MAX_AGE_MS) return 'stale';

    const chatSnap = await db.doc(`chats/${chatId}`).get();
    const chat = chatSnap.exists ? chatSnap.data() : null;
    if (!chat || chat.deleting || chat.restrictedAt || isArchive(chat)) return 'closed';
    const recipientId = membersOf(chat).find(member => member !== message.senderId);
    if (!recipientId || !Array.isArray(chat.participants) || !chat.participants.includes(recipientId) || !chat.participants.includes(message.senderId)) return 'removed';

    const [recipient, sender, social, senderSocial] = await Promise.all([
      db.doc(`users/${recipientId}`).get(), db.doc(`users/${message.senderId}`).get(),
      db.doc(`users/${recipientId}/private/social`).get(), db.doc(`users/${message.senderId}/private/social`).get(),
    ]);
    if (!recipient.exists || userRecordDenies(recipient.data()) || !sender.exists || userRecordDenies(sender.data())) return 'restricted';
    const blocks = snap => (snap.exists && Array.isArray(snap.data().blockedUsers) ? snap.data().blockedUsers : []);
    if (blocks(social).includes(message.senderId) || blocks(senderSocial).includes(recipientId)) return 'blocked';

    // One push per message, however often the event is delivered.
    const deliveryRef = db.doc(`notificationDeliveries/message_${stableId(chatId, messageId, recipientId)}`);
    const reserved = await db.runTransaction(async tx => {
      if ((await tx.get(deliveryRef)).exists) return false;
      tx.set(deliveryRef, {
        functionName: 'notifyNewMessage', eventId: event.id, spotId: null, actorUserId: message.senderId, recipientUserId: recipientId,
        status: 'reserved', reservedAt: Timestamp.now(),
      });
      return true;
    });
    if (!reserved) return 'duplicate';

    let result;
    try {
      result = await sendToUser(recipientId, {
        category: 'messages', titleKey: 'message_new_title', bodyKey: 'message_new_body', fromUid: message.senderId,
        collapseKey: `msg_${stableId(chatId).slice(0, 24)}`,
        data: { navigationVersion: '1', navigationType: 'messages', ...(CONVERSATION_ID_RE.test(chatId) ? { conversationId: chatId } : {}) },
      });
    } catch {
      result = null;
    }
    const sent = !!result && result.sent > 0;
    await deliveryRef.update({ status: result ? (sent ? 'sent' : 'skipped') : 'failed', completedAt: Timestamp.now() });
    return sent ? 'sent' : 'not_sent';
  };
}

module.exports = { createMessagePush };
