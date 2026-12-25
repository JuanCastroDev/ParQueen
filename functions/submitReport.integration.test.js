'use strict';

// BC-05 against the Firestore emulator.
const { randomUUID } = require('node:crypto');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const {
  anonymizeReportEvidence, anonymizeReporter, evidenceHash, minimizeClosedReport, screenClientReport, submitReportHandler,
} = require('./submitReport');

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

// With the Functions emulator running, the deployed trigger screens these same
// documents, so the assertions are about the stored result, not who got there.
describe('PQ447-04: reports an installed client writes directly', () => {
  const HOUR = 3_600_000;
  const windowNow = () => Math.floor(Date.now() / HOUR) * HOUR;
  const file = async (c) => {
    const ref = db.collection('reports').doc();
    await ref.set({
      reporterId: c.me, reportedUserId: c.them, type: 'behavior', reason: 'Spam',
      status: 'pending', conversationId: c.chatId, createdAt: Timestamp.now(),
    });
    return ref;
  };
  const throttle = async (uid) => (await db.doc(`legacyReportThrottle/${uid}`).get()).data();
  const stored = async (refs) => (await Promise.all(refs.map((r) => r.get()))).map((snap) => snap.data());

  it('marks it as without server evidence and seals nothing', async () => {
    const c = await conversation(1);
    const ref = await file(c);
    await screenClientReport(db, ref.id);
    expect((await ref.get()).data()).toMatchObject({ source: 'client_unverified', evidenceCount: 0, status: 'pending' });
    expect((await db.doc(`reportEvidence/${ref.id}`).get()).exists).toBe(false);
  });

  it('counts each report once, blocks at the hourly limit and flags the excess', async () => {
    const c = await conversation(1);
    const refs = [];
    for (let i = 0; i < 9; i += 1) refs.push(await file(c));
    for (const ref of [...refs, ...refs]) await screenClientReport(db, ref.id); // redelivered
    expect((await throttle(c.me)).count).toBe(9);
    expect((await throttle(c.me)).blockedUntil.toMillis()).toBe(0);
    refs.push(await file(c));
    await screenClientReport(db, refs[9].id);
    expect((await throttle(c.me)).blockedUntil.toMillis()).toBe(windowNow() + HOUR);
    // Already in flight before the block took effect: kept, and flagged.
    const late = [await file(c), await file(c)];
    await Promise.all(late.map((ref) => screenClientReport(db, ref.id)));
    expect((await stored(late)).map((r) => r.overLimit)).toEqual([true, true]);
    expect((await stored(refs)).every((r) => r.source === 'client_unverified' && r.overLimit === undefined)).toBe(true);
  });

  it('starts a new count in a new hour', async () => {
    const c = await conversation(1);
    await db.doc(`legacyReportThrottle/${c.me}`).set({
      windowStart: windowNow() - HOUR, count: 10, blockedUntil: Timestamp.fromMillis(windowNow()),
    });
    await screenClientReport(db, (await file(c)).id);
    expect((await throttle(c.me)).count).toBe(1);
  });

  it('leaves the callable reports alone', async () => {
    const c = await conversation();
    const { reportId } = await send(c.me, base(c));
    expect(await screenClientReport(db, reportId)).toBe('skipped');
    expect((await db.doc(`reports/${reportId}`).get()).data().source).toBeUndefined();
    expect(await throttle(c.me)).toBeUndefined();
  });
});

describe('PQ447-08: retention when an account is deleted', () => {
  async function filed() {
    const c = await conversation();
    const spotId = `sr_spot_retained_${++sequence}_${Date.now()}`;
    await db.doc(`spots/${spotId}`).set({
      finderId: c.me, interestedUserId: c.them, address: '1 Own Street', status: 'occupied',
    });
    const pairId = `${c.me}_${c.them}`;
    await db.doc(`chats/${pairId}`).set({ id: pairId, participants: [c.me, c.them] });
    await db.doc(`chats/${pairId}/messages/m0`).set({ senderId: c.them, text: 'rude', timestamp: Timestamp.now() });
    const { reportId } = await send(c.me, base(c, {
      conversationId: pairId, spotId, selectedMessageIds: ['m0'], note: 'at the curb',
    }));
    const report = async () => (await db.doc(`reports/${reportId}`).get()).data();
    return { ...c, pairId, reportId, report };
  }

  it('removes the reporter from the report, its evidence and their own location, and is safe to repeat', async () => {
    const c = await filed();
    await db.doc(`legacyReportThrottle/${c.me}`).set({ count: 1 });
    // An interruption after the evidence: the report still names the reporter.
    await anonymizeReportEvidence(db, c.me);
    expect((await c.report()).reporterId).toBe(c.me);
    await anonymizeReporter(db, c.me);
    await anonymizeReporter(db, c.me);
    const report = await c.report();
    const sealed = await evidence(c.reportId);
    expect(report).toMatchObject({
      reporterId: '[deleted]', reportedUserId: c.them, conversationId: `[deleted]_${c.them}`, note: 'at the curb',
    });
    expect(report.reporterDeletedAt).toBeDefined();
    expect(sealed.spot).toMatchObject({ finderId: '[deleted]', address: null });
    expect(sealed.messages).toEqual([expect.objectContaining({ senderId: c.them, text: 'rude' })]);
    expect(JSON.stringify([report, sealed])).not.toContain(c.me);
    expect((await db.doc(`legacyReportThrottle/${c.me}`).get()).exists).toBe(false);
  });

  it('drops message ids, the Ping and its location, and keeps the words only while a review is open', async () => {
    const c = await filed();
    const audit = db.doc(`adminAuditLog/sr_audit_${c.reportId}`);
    await audit.set({ action: 'report.reopened', metadata: { reporterId: c.me, conversationId: c.pairId } });
    await db.doc(`chats/${c.pairId}/messages/m1`).set({ senderId: c.me, text: 'mine', timestamp: Timestamp.now() });
    const { reportId } = await send(c.me, base(c, { conversationId: c.pairId, selectedMessageIds: ['m1'], note: 'still open' }));

    await anonymizeReporter(db, c.me);
    const open = (await db.doc(`reports/${reportId}`).get()).data();
    const sealed = await evidence(c.reportId);
    expect(open).toMatchObject({ status: 'pending', note: 'still open', requestHash: '[removed]' });
    expect((await evidence(reportId)).messages.map((m) => [m.id, m.senderId, m.text]))
      .toEqual([['m1', c.them, 'rude'], ['m2', '[deleted]', 'mine']]);
    expect((await c.report()).spotId).toBeUndefined();
    expect(sealed.evidenceHash).toBeUndefined();
    expect(sealed.spot).toEqual({ verified: true, finderId: '[deleted]', address: null });
    expect((await audit.get()).data().metadata)
      .toEqual({ reporterId: '[deleted]', conversationId: `[deleted]_${c.them}` });
    // The trigger that screens client-written reports must leave this one alone.
    expect(await screenClientReport(db, reportId)).toBe('skipped');

    expect(await minimizeClosedReport(db, reportId)).toBe(false);
    await db.doc(`reports/${reportId}`).update({ status: 'reviewed' });
    expect(await minimizeClosedReport(db, reportId)).toBe(true);
    expect((await db.doc(`reports/${reportId}`).get()).data().note).toBeUndefined();
    expect((await evidence(reportId)).messages.map((m) => m.text)).toEqual(['rude', '[removed]']);
  });

  it('removes the words at once from a report that was already closed', async () => {
    const c = await filed();
    await db.doc(`reports/${c.reportId}`).update({ status: 'dismissed' });
    await anonymizeReporter(db, c.me);
    expect((await c.report()).note).toBeUndefined();
    // The reported driver's message stays; it is the safety record.
    expect((await evidence(c.reportId)).messages.map((m) => m.text)).toEqual(['rude']);
  });

  it('leaves a closed report alone while its reporter still has an account', async () => {
    const c = await filed();
    await db.doc(`reports/${c.reportId}`).update({ status: 'reviewed' });
    expect(await minimizeClosedReport(db, c.reportId)).toBe(false);
    expect((await c.report()).note).toBe('at the curb');
  });

  it('keeps a report about a deleted account as filed', async () => {
    const c = await filed();
    const before = [await c.report(), await evidence(c.reportId)];
    await anonymizeReporter(db, c.them);
    expect([await c.report(), await evidence(c.reportId)]).toEqual(before);
  });
});
