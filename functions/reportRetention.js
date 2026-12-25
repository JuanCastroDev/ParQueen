'use strict';

// DRAFT report retention (docs/release/DRAFT-report-retention.md). Off unless
// REPORT_RETENTION_DAYS is set: nothing is read and nothing is deleted.
//
// A report is purged, with its sealed evidence, only when a moderator closed it
// at least that many days ago. It is kept while any of these holds:
//   - it has legalHold set (any value but false);
//   - another report about the same driver is still waiting for review;
//   - that driver is currently suspended or blocked (their appeal needs it).
const { userRecordDenies } = require('./productAccess');

const DAY_MS = 86_400_000;
const MIN_DAYS = 30;
const PAGE = 200;
const DEFAULT_LIMIT = 500;
const CLOSED = new Set(['reviewed', 'dismissed']);

/** The configured period, or null (off). Anything but a whole number of 30 days or more is off. */
function retentionDays(env = process.env) {
  const value = env.REPORT_RETENTION_DAYS;
  if (value === undefined || value === '') return null;
  const days = /^\d{1,4}$/.test(value) ? Number(value) : NaN;
  if (days >= MIN_DAYS) return days;
  console.warn(`[reportRetention] REPORT_RETENTION_DAYS ignored: a whole number of ${MIN_DAYS} or more is required.`);
  return null;
}

async function heldFor(db, reportedUserId, cache) {
  if (typeof reportedUserId !== 'string' || !reportedUserId || reportedUserId.includes('/')) return null;
  if (!cache.has(reportedUserId)) {
    const [pending, user] = await Promise.all([
      db.collection('reports').where('reportedUserId', '==', reportedUserId).where('status', '==', 'pending').limit(1).get(),
      db.doc(`users/${reportedUserId}`).get(),
    ]);
    cache.set(reportedUserId,
      !pending.empty ? 'pendingAbout' : userRecordDenies(user.exists ? user.data() : null) ? 'suspended' : null);
  }
  return cache.get(reportedUserId);
}

// The audit entries stay (who decided what, and when) without who reported.
async function scrubAudit(db, reportId) {
  const entries = await db.collection('adminAuditLog').where('targetId', '==', reportId).limit(50).get();
  await Promise.all(entries.docs.filter((doc) => doc.data().metadata).map((doc) =>
    doc.ref.update({ 'metadata.reporterId': null, 'metadata.conversationId': null })));
}

/**
 * One bounded pass. Safe to repeat and to interrupt: the audit is scrubbed
 * first, and the report and its evidence are deleted in one batch.
 */
async function purgeExpiredReports(db, {
  days, now, Timestamp, limit = DEFAULT_LIMIT,
}) {
  const result = { deleted: 0, heldLegal: 0, heldPendingAbout: 0, heldSuspended: 0 };
  if (!days) return result;
  const cutoff = Timestamp.fromMillis(now - days * DAY_MS);
  const cache = new Map();
  let cursor = null;
  while (result.deleted < limit) {
    // A reopened report has reviewedAt null, which a time range never matches.
    let query = db.collection('reports').where('reviewedAt', '<', cutoff).orderBy('reviewedAt').limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      const report = doc.data();
      if (!CLOSED.has(report.status)) continue;
      if (report.legalHold !== undefined && report.legalHold !== false) {
        result.heldLegal += 1;
        continue;
      }
      const held = await heldFor(db, report.reportedUserId, cache);
      if (held) {
        result[held === 'suspended' ? 'heldSuspended' : 'heldPendingAbout'] += 1;
        continue;
      }
      await scrubAudit(db, doc.id);
      const batch = db.batch();
      // Refused if a moderator touched the report since it was read.
      batch.delete(doc.ref, { lastUpdateTime: doc.updateTime });
      batch.delete(db.doc(`reportEvidence/${doc.id}`));
      try {
        await batch.commit();
        result.deleted += 1;
      } catch (error) {
        console.warn(`[reportRetention] a report changed during the pass and was kept (${error.code})`);
      }
      if (result.deleted >= limit) break;
    }
    if (page.size < PAGE) break;
    cursor = page.docs[page.docs.length - 1];
  }
  return result;
}

module.exports = { purgeExpiredReports, retentionDays, MIN_DAYS };
