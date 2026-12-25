'use strict';

// What a pair chat an installed client creates (Rules allow it during the transition) is worth
// to someone misusing it, against the Firestore emulator. The launch Rules refuse the create
// (firestore.rules.launch.test.ts).
const { randomUUID } = require('node:crypto');
const { getApps, initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { screenClientChat } = require('./chatShellScreen');
const { submitReportHandler } = require('./submitReport');

// index.js initializes the default app itself, so it is loaded first.
const indexModule = require('./index.js');
const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

let sequence = 0;
/** Exactly what the client-side create may write (firestore.rules, chats create). */
async function shell(title = 'call me on 555-0100 or else') {
  sequence += 1;
  const s = `${Date.now()}_${sequence}`;
  const me = `lc_a_${s}`;
  const them = `lc_b_${s}`;
  const chatId = [me, them].sort().join('_');
  await db.doc(`users/${me}`).set({ fullName: 'A', status: 'Active' });
  await db.doc(`users/${them}`).set({ fullName: 'B', status: 'Active' });
  await db.doc(`chats/${chatId}`).set({ id: chatId, participants: [me, them], relatedSpotTitle: title });
  return { me, them, chatId, ref: db.doc(`chats/${chatId}`) };
}
const send = (uid, chatId, text = 'hello') => indexModule._sendMessageHandler(
  { auth: { uid }, data: { chatId, text, clientRequestId: randomUUID().replace(/-/g, '') } });

describe('legacy pair chat creation is not a way around messaging or reporting limits', () => {
  it('carries no message until a live Ping connects the two drivers', async () => {
    const c = await shell();
    await expect(send(c.me, c.chatId)).rejects.toMatchObject({ details: { code: 'conversation-ended' } });
    await expect(send(c.them, c.chatId)).rejects.toMatchObject({ details: { code: 'conversation-ended' } });
    expect((await c.ref.collection('messages').get()).empty).toBe(true);

    await db.doc(`spots/lc_${c.chatId}`).set({
      finderId: c.them, status: 'available', type: 'free', pingMode: 'now',
      reportedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 600_000),
    });
    await expect(send(c.me, c.chatId)).resolves.toMatchObject({ success: true });
    await db.doc(`spots/lc_${c.chatId}`).delete();
  });

  it('cannot deliver its own free text: the title is cleared', async () => {
    const c = await shell();
    await screenClientChat(db, c.chatId);
    expect((await c.ref.get()).data()).toEqual({ id: c.chatId, participants: [c.me, c.them] });
    expect(await screenClientChat(db, c.chatId)).toBe('skipped');
    const neutral = await shell('Street Spot');
    expect(await screenClientChat(db, neutral.chatId)).toBe('skipped');
  });

  it('leaves a per-Ping conversation the server wrote alone', async () => {
    const ref = db.doc(`chats/p_lc_${Date.now()}`);
    await ref.set({ kind: 'ping', relatedSpotTitle: '12 Main St', participants: ['x', 'y'] });
    expect(await screenClientChat(db, ref.id)).toBe('skipped');
    expect((await ref.get()).data().relatedSpotTitle).toBe('12 Main St');
    await ref.delete();
  });

  it('seals no evidence in a report and does not raise the report limit', async () => {
    const c = await shell();
    const file = () => submitReportHandler({
      auth: { uid: c.me },
      data: { opId: randomUUID(), conversationId: c.chatId, targetUid: c.them, selectedMessageIds: [], reason: 'Spam', note: '' },
    }, { db });
    for (let i = 0; i < 10; i += 1) await expect(file()).resolves.toMatchObject({ evidenceCount: 0 });
    await expect(file()).rejects.toMatchObject({ code: 'resource-exhausted' });
  });
});
