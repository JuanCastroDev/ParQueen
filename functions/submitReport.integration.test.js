'use strict';

// BC-05 against the Firestore emulator.
const { randomUUID } = require('node:crypto');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { anonymizeReportEvidence, evidenceHash, submitReportHandler } = require('./submitReport');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();
const deps = { db, checkRateLimit: async () => {} };

let sequence = 0;
async function conversation(count = 14) {
  sequence += 1;
  const s = `${Date.now()}_${sequence}`;
  const me = `sr_me_${s}`;
  const them = `sr_them_${s}`;
  const chatId = `sr_chat_${s}`;
  await db.doc(`users/${me}`).set({ username: me, status: 'Active' });
  await db.doc(`users/${them}`).set({ username: them, status: 'Active' });
  await db.doc(`chats/${chatId}`).set({ id: chatId, participants: [me, them] });
  await Promise.all(Array.from({ length: count }, (_, i) => db.doc(`chats/${chatId}/messages/m${i}`).set({
    senderId: i % 2 ? me : them, text: `text ${i}`, timestamp: Timestamp.fromMillis(1_700_000_000_000 + i * 1000),
  })));
  return { me, them, chatId };
}

const send = (uid, data) => submitReportHandler({ auth: { uid }, data }, deps);
const base = (c, extra = {}) => ({
  opId: randomUUID(), conversationId: c.chatId, targetUid: c.them, selectedMessageIds: ['m5'],
  reason: 'Spam', note: '', ...extra,
});
const evidence = async (id) => (await db.doc(`reportEvidence/${id}`).get()).data();
const detail = (code) => expect.objectContaining({ details: expect.objectContaining({ code }) });

describe('submitReport', () => {
  it('seals the selected messages with one neighbour on each side, from the server copy', async () => {
    const c = await conversation();
    const result = await send(c.me, base(c));
    expect(result).toEqual({ reportId: expect.any(String), status: 'received', evidenceCount: 3 });
    const sealed = await evidence(result.reportId);
    expect(sealed.messages.map((m) => [m.id, m.selected, m.text])).toEqual([
      ['m4', false, 'text 4'], ['m5', true, 'text 5'], ['m6', false, 'text 6'],
    ]);
    const report = (await db.doc(`reports/${result.reportId}`).get()).data();
    expect(report).toMatchObject({ reporterId: c.me, reportedUserId: c.them, status: 'pending', reason: 'Spam' });
  });

  it('keeps every selected message first and never exceeds ten', async () => {
    const c = await conversation();
    const picked = ['m1', 'm4', 'm7', 'm10', 'm13'];
    const result = await send(c.me, base(c, { selectedMessageIds: picked }));
    const ids = (await evidence(result.reportId)).messages.map((m) => m.id);
    expect(result.evidenceCount).toBe(10);
    // all five, the message after m1 m4 m7 m10 (none after m13), then before m1.
    expect(ids).toEqual(['m0', 'm1', 'm2', 'm4', 'm5', 'm7', 'm8', 'm10', 'm11', 'm13']);
  });

  it('answers a retry with the same result and refuses a reused opId', async () => {
    const c = await conversation();
    const data = base(c);
    const first = await send(c.me, data);
    await db.doc(`chats/${c.chatId}`).delete();
    expect(await send(c.me, data)).toEqual(first);
    await expect(send(c.me, { ...data, reason: 'Other' })).rejects.toEqual(detail('operation-mismatch'));
  });

  it('requires a new preview when the evidence is not what was shown', async () => {
    const c = await conversation();
    await expect(send(c.me, base(c, { previewHash: '0'.repeat(64) }))).rejects.toEqual(detail('evidence-changed'));
    const shown = evidenceHash([{ id: 'm4' }, { id: 'm5', selected: true }, { id: 'm6' }]);
    await expect(send(c.me, base(c, { previewHash: shown }))).resolves.toMatchObject({ evidenceCount: 3 });
  });

  it('refuses outsiders, missing messages and invalid input, writing nothing', async () => {
    const c = await conversation(3);
    const outsider = await conversation(1);
    await expect(send(outsider.me, base(c))).rejects.toEqual(detail('report-not-participant'));
    await expect(send(c.me, base(c, { selectedMessageIds: ['gone'] }))).rejects.toEqual(detail('report-message-missing'));
    for (const extra of [
      { targetUid: c.me }, { reason: 'x' }, { note: 'n'.repeat(501) }, { selectedMessageIds: ['a', 'b', 'c', 'd', 'e', 'f'] },
      { conversationId: undefined }, { text: 'forged' },
    ]) {
      await expect(send(c.me, base(c, extra))).rejects.toEqual(detail('report-invalid'));
    }
    expect((await db.collection('reports').where('reporterId', '==', c.me).get()).size).toBe(0);
  });

  it('accepts a report about conduct outside a conversation and survives reporter deletion anonymously', async () => {
    const c = await conversation();
    const outside = await send(c.me, {
      opId: randomUUID(), targetUid: c.them, selectedMessageIds: [], reason: 'Other', note: 'At the curb',
    });
    expect(outside.evidenceCount).toBe(0);
    const inside = await send(c.me, base(c));
    await anonymizeReportEvidence(db, c.me);
    const sealed = await evidence(inside.reportId);
    expect(sealed.reporterId).toBe('[deleted]');
    expect(sealed.messages.map((m) => m.senderId)).toEqual([c.them, '[deleted]', c.them]);
  });
});
