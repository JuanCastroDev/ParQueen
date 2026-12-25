'use strict';

// A client-created pair chat (installed apps; legacyClientChatCreateAllowed)
// carries one free-text field the recipient sees in their inbox:
// relatedSpotTitle. It is not moderated and nothing limits how many drivers one
// account can open a chat with, so it would be a message channel outside
// sendMessage. It is cleared as soon as the chat appears.
const { FieldValue } = require('firebase-admin/firestore');

// The app's own placeholder says nothing and stays.
const NEUTRAL_TITLE = 'Street Spot';

async function screenClientChat(db, chatId) {
  const ref = db.doc(`chats/${chatId}`);
  return db.runTransaction(async (tx) => {
    const chat = (await tx.get(ref)).data();
    // A per-Ping conversation is written by the server, from the Ping.
    if (!chat || chat.kind === 'ping' || chat.deleting) return 'skipped';
    if (chat.relatedSpotTitle === undefined || chat.relatedSpotTitle === NEUTRAL_TITLE) return 'skipped';
    tx.update(ref, { relatedSpotTitle: FieldValue.delete() });
    return 'cleared';
  });
}

module.exports = { screenClientChat };
