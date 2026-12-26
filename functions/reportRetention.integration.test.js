'use strict';

// DRAFT report retention against the Firestore emulator.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { purgeExpiredReports, retentionDays } = require('./reportRetention');

const PROJECT_ID = requireEmulatorProjectId();
if (getApps().length === 0) initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();

const NOW = Date.UTC(2027, 5, 1);
const DAY = 86_400_000;
const run = `rr_${Date.now()}`;
const made = [];

async function report(name, overrides = {}, closedDaysAgo = 100) {
  const id = `${run}_${name}`;
  made.push(id);
  await db.doc(`reports/${id}`).set({
    // As filed through submitReport. Without it screenClientReport rewrites the
    // new report, and a purge running at that moment rightly keeps it.
    requestHash: 'seeded',
    reporterId: `${run}_reporter`,
    reportedUserId: `${run}_about_${name}`,
    status: 'reviewed',
    reviewedAt: closedDaysAgo === null ? null : Timestamp.fromMillis(NOW - closedDaysAgo * DAY),
    ...overrides,
  });
  await db.doc(`reportEvidence/${id}`).set({ messages: [] });
  return id;
}
const exists = async (path) => (await db.doc(path).get()).exists;
const purge = (extra = {}) => purgeExpiredReports(db, { days: 90, now: NOW, Timestamp, ...extra });

describe('DRAFT report retention', () => {
  afterAll(async () => {
    await Promise.all(made.flatMap((id) => [db.doc(`reports/${id}`).delete(), db.doc(`reportEvidence/${id}`).delete()]));
  });

  it('is off unless a whole number of at least 30 days is configured', async () => {
    expect(retentionDays({})).toBeNull();
    expect(retentionDays({ REPORT_RETENTION_DAYS: '' })).toBeNull();
    for (const bad of ['0', '29', '-90', '90d', '9.5', 'off']) expect(retentionDays({ REPORT_RETENTION_DAYS: bad })).toBeNull();
    expect(retentionDays({ REPORT_RETENTION_DAYS: '90' })).toBe(90);
    const id = await report('off');
    expect(await purge({ days: null })).toMatchObject({ deleted: 0 });
    expect(await exists(`reports/${id}`)).toBe(true);
  });

  it('purges only reports closed long enough ago, with their evidence, and keeps the decision audit', async () => {
    const old = await report('old');
    const dismissed = await report('dismissed', { status: 'dismissed' });
    const recent = await report('recent', {}, 89);
    const pending = await report('pending', { status: 'pending' }, null);
    const reopened = await report('reopened', { status: 'pending' }, null);
    const audit = db.doc(`adminAuditLog/${run}_audit`);
    await audit.set({
      action: 'report.reviewed', targetId: old, adminId: 'admin',
      metadata: { reporterId: `${run}_reporter`, conversationId: 'c', reportedUserId: 'r' },
    });

    await purge();
    await purge();

    for (const id of [old, dismissed]) {
      expect(await exists(`reports/${id}`)).toBe(false);
      expect(await exists(`reportEvidence/${id}`)).toBe(false);
    }
    for (const id of [recent, pending, reopened]) {
      expect(await exists(`reports/${id}`)).toBe(true);
      expect(await exists(`reportEvidence/${id}`)).toBe(true);
    }
    expect((await audit.get()).data()).toMatchObject({
      action: 'report.reviewed', adminId: 'admin',
      metadata: { reporterId: null, conversationId: null, reportedUserId: 'r' },
    });
    await audit.delete();
  });

  it('keeps a report under legal hold, one about a driver with an open report, and one about a suspended driver', async () => {
    const held = await report('held', { legalHold: true });
    const heldAsText = await report('heldText', { legalHold: 'case 7' });
    const repeat = await report('repeat');
    await report('repeatOpen', { reportedUserId: `${run}_about_repeat`, status: 'pending' }, null);
    const suspended = await report('suspended');
    await db.doc(`users/${run}_about_suspended`).set({ status: 'Suspended' });
    const released = await report('released', { legalHold: false });

    const result = await purge();

    for (const id of [held, heldAsText, repeat, suspended]) expect(await exists(`reports/${id}`)).toBe(true);
    expect(await exists(`reports/${released}`)).toBe(false);
    expect(result.heldLegal).toBeGreaterThanOrEqual(2);
    expect(result.heldPendingAbout).toBeGreaterThanOrEqual(1);
    expect(result.heldSuspended).toBeGreaterThanOrEqual(1);
    await db.doc(`users/${run}_about_suspended`).delete();
  });

  it('stops at its limit and finishes on the next pass', async () => {
    await purge();
    const ids = await Promise.all([1, 2, 3].map((n) => report(`batch${n}`)));
    expect(await purge({ limit: 2 })).toMatchObject({ deleted: 2 });
    expect(await purge({ limit: 2 })).toMatchObject({ deleted: 1 });
    for (const id of ids) expect(await exists(`reports/${id}`)).toBe(false);
  });
});
