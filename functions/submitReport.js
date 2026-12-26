'use strict';

// WP-10 / BC-05. A report and its sealed evidence are written together, by the
// server, from the server's own copy of the messages. The client names which
// messages; it never supplies their text.
//
// Approved limits (Messages F-02, F-08): at most 5 selected messages, at most
// one before and one after each, 10 unique in total, selected first; an
// optional description of up to 500 characters. These are not a retention
// policy.
const { createHash } = require('crypto');
const { Timestamp, FieldValue } = require('firebase-admin/firestore');
const { assertProductAccess, throwIfDeleting } = require('./productAccess');
const { checkRateLimit } = require('./rateLimiter');
const { codedError, ERROR_CODES } = require('./errorCodes');

const DELETED = '[deleted]';
const SELECT_MAX = 5;
const TOTAL_MAX = 10;
const NOTE_MAX = 500;
const REPORT_LIMIT = Object.freeze({ limit: 10, windowSec: 3600 });
// The app's existing stored categories.
const REPORT_REASONS = Object.freeze([
  'Harassment or abuse', 'Inappropriate messages', 'Spam', 'Scam or fraud', 'Other',
]);
const INPUT_KEYS = ['opId', 'conversationId', 'spotId', 'targetUid', 'selectedMessageIds', 'reason', 'note', 'previewHash'];

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function invalid() {
  return codedError('invalid-argument', 'This report is not valid.', ERROR_CODES.REPORT_INVALID);
}

function docId(value, max = 200) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && !value.includes('/') && value !== '.' && value !== '..' && !/^__.*__$/.test(value);
}

function parseInput(data, uid) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).some((key) => !INPUT_KEYS.includes(key))) throw invalid();
  const {
    opId, targetUid, reason, note = '',
  } = data;
  const conversationId = data.conversationId ?? null;
  const spotId = data.spotId ?? null;
  const selectedMessageIds = data.selectedMessageIds ?? [];
  const previewHash = data.previewHash ?? null;
  if (typeof opId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(opId)) throw invalid();
  if (!docId(targetUid, 128) || targetUid === uid) throw invalid();
  if (conversationId !== null && !docId(conversationId, 300)) throw invalid();
  if (spotId !== null && !docId(spotId)) throw invalid();
  if (!REPORT_REASONS.includes(reason)) throw invalid();
  if (typeof note !== 'string' || note.length > NOTE_MAX) throw invalid();
  if (previewHash !== null && (typeof previewHash !== 'string' || !/^[0-9a-f]{64}$/.test(previewHash))) throw invalid();
  if (!Array.isArray(selectedMessageIds) || selectedMessageIds.length > SELECT_MAX
    || !selectedMessageIds.every((id) => docId(id))
    || new Set(selectedMessageIds).size !== selectedMessageIds.length
    || (selectedMessageIds.length > 0 && conversationId === null)) throw invalid();
  return {
    opId, targetUid, conversationId, spotId, reason, note: note.trim(), previewHash,
    selectedMessageIds: [...selectedMessageIds],
  };
}

// The evidence rule over messages in conversation order: every selected one,
// then the message after each, then the message before each, up to TOTAL_MAX.
// `neighbours` maps a selected id to { before, after }.
function pickEvidence(selected, neighbours) {
  const kept = new Map(selected.map((m) => [m.id, { ...m, selected: true }]));
  for (const side of ['after', 'before']) {
    for (const m of selected) {
      const next = neighbours.get(m.id)?.[side];
      if (next && kept.size < TOTAL_MAX && !kept.has(next.id)) kept.set(next.id, { ...next, selected: false });
    }
  }
  const at = (m) => (m.timestamp ? m.timestamp.toMillis() : 0);
  return [...kept.values()].sort((a, b) => at(a) - at(b) || (a.id < b.id ? -1 : 1));
}

// What the client hashes to say which evidence the reporter was shown.
function evidenceHash(messages) {
  return sha256(messages.map((m) => (m.selected ? `${m.id}*` : m.id)).join(','));
}

async function collectEvidence(db, chatRef, selectedIds) {
  const messages = chatRef.collection('messages');
  const view = (snap) => {
    const data = snap.data();
    return {
      id: snap.id,
      senderId: data.senderId ?? null,
      text: typeof data.text === 'string' ? data.text : '',
      timestamp: data.timestamp ?? null,
    };
  };
  const snaps = await Promise.all(selectedIds.map((id) => messages.doc(id).get()));
  if (snaps.some((snap) => !snap.exists)) {
    throw codedError('failed-precondition', 'A selected message is no longer available.', ERROR_CODES.REPORT_MESSAGE_MISSING);
  }
  snaps.sort((a, b) => (a.data().timestamp?.toMillis?.() ?? 0) - (b.data().timestamp?.toMillis?.() ?? 0));
  const neighbours = new Map(await Promise.all(snaps.map(async (snap) => {
    const [after, before] = await Promise.all(['asc', 'desc'].map((direction) =>
      messages.orderBy('timestamp', direction).startAfter(snap).limit(1).get()));
    return [snap.id, {
      after: after.empty ? null : view(after.docs[0]),
      before: before.empty ? null : view(before.docs[0]),
    }];
  })));
  return pickEvidence(snaps.map(view), neighbours);
}

// The Ping is recorded only as far as the server can tie both drivers to it.
async function spotContext(db, spotId, uid, targetUid) {
  if (!spotId) return null;
  const snap = await db.doc(`spots/${spotId}`).get();
  const spot = snap.exists ? snap.data() : null;
  const on = (id) => !!spot && [spot.finderId, spot.interestedUserId, spot.claimedBy].includes(id);
  if (!on(uid) || !on(targetUid)) return { spotId, verified: false };
  return {
    spotId,
    verified: true,
    finderId: spot.finderId ?? null,
    address: typeof spot.address === 'string' ? spot.address.slice(0, 500) : null,
    status: spot.status ?? null,
    reportedAt: spot.reportedAt ?? null,
  };
}

function receipt(reportId, report) {
  return { reportId, status: 'received', evidenceCount: report.evidenceCount };
}

async function submitReportHandler(request, deps) {
  const uid = request.auth?.uid;
  if (!uid) throw codedError('unauthenticated', 'Sign in first.', ERROR_CODES.ACCESS_DENIED);
  const { db } = deps;
  await (deps.assertProductAccess ?? assertProductAccess)(uid, db);
  const input = parseInput(request.data, uid);

  const reportId = `rpt_${sha256(`${uid}\u001f${input.opId}`)}`;
  const reportRef = db.doc(`reports/${reportId}`);
  const requestHash = sha256(JSON.stringify([
    input.targetUid, input.conversationId, input.spotId,
    [...input.selectedMessageIds].sort(), input.reason, input.note,
  ]));
  const replay = (snap) => {
    if (snap.data().requestHash !== requestHash) {
      throw codedError('already-exists', 'This report was already sent with different details.', ERROR_CODES.REPORT_OPERATION_MISMATCH);
    }
    return receipt(reportId, snap.data());
  };
  // A retry answers from the stored report, even if the conversation is gone.
  const existing = await reportRef.get();
  if (existing.exists) return replay(existing);

  await (deps.checkRateLimit ?? checkRateLimit)(uid, 'submitReport', REPORT_LIMIT);

  let messages = [];
  if (input.conversationId) {
    const chatRef = db.doc(`chats/${input.conversationId}`);
    const chat = await chatRef.get();
    const participants = chat.exists ? chat.data().participants : null;
    if (!Array.isArray(participants) || !participants.includes(uid) || !participants.includes(input.targetUid)) {
      throw codedError('permission-denied', 'You are not part of this conversation.', ERROR_CODES.REPORT_NOT_PARTICIPANT);
    }
    messages = await collectEvidence(db, chatRef, input.selectedMessageIds);
  } else if (!(await db.doc(`users/${input.targetUid}`).get()).exists) {
    throw invalid();
  }
  if (input.previewHash && input.previewHash !== evidenceHash(messages)) {
    throw codedError('failed-precondition', 'The messages changed. Review them again.', ERROR_CODES.REPORT_EVIDENCE_CHANGED);
  }
  const spot = await spotContext(db, input.spotId, uid, input.targetUid);

  return db.runTransaction(async (tx) => {
    throwIfDeleting(await tx.get(db.doc(`accountLifecycle/${uid}`)));
    const current = await tx.get(reportRef);
    if (current.exists) return replay(current);
    const createdAt = Timestamp.now();
    // The first six fields and conversationId are what installed admin tooling reads.
    const report = {
      reporterId: uid,
      reportedUserId: input.targetUid,
      type: 'behavior',
      reason: input.reason,
      status: 'pending',
      createdAt,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.spotId ? { spotId: input.spotId } : {}),
      note: input.note,
      evidenceCount: messages.length,
      requestHash,
    };
    tx.set(reportRef, report);
    tx.set(db.doc(`reportEvidence/${reportId}`), {
      reporterId: uid,
      reportedUserId: input.targetUid,
      conversationId: input.conversationId,
      spot,
      messages,
      evidenceHash: evidenceHash(messages),
      createdAt,
    });
    return receipt(reportId, report);
  });
}

// PQ447-04. An installed client writes its report straight to `reports`.
// Firestore Rules check that reporter and reported share the conversation it
// names; no message is copied, so it is marked as having no server evidence.
// The same hourly limit as the callable applies, after the fact: once this has
// counted the limit, Rules refuse further direct reports until the hour ends.
// Reports already in flight get through and are marked overLimit.
const HOUR_MS = REPORT_LIMIT.windowSec * 1000;

async function screenClientReport(db, reportId, nowMs = Date.now()) {
  const reportRef = db.doc(`reports/${reportId}`);
  return db.runTransaction(async (tx) => {
    const report = (await tx.get(reportRef)).data();
    // A submitReport report has requestHash; a counted one has source.
    if (!report || report.requestHash || report.source) return 'skipped';
    const mark = { source: 'client_unverified', evidenceCount: 0 };
    const uid = report.reporterId;
    if (!docId(uid, 128) || uid === '[deleted]') {
      tx.update(reportRef, mark);
      return 'marked';
    }
    const throttleRef = db.doc(`legacyReportThrottle/${uid}`);
    const [life, throttle] = await Promise.all([tx.get(db.doc(`accountLifecycle/${uid}`)), tx.get(throttleRef)]);
    const windowStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
    const count = throttle.data()?.windowStart === windowStart ? throttle.data().count + 1 : 1;
    const overLimit = count > REPORT_LIMIT.limit;
    tx.update(reportRef, overLimit ? { ...mark, overLimit } : mark);
    if (!life.exists) {
      tx.set(throttleRef, {
        windowStart,
        count,
        blockedUntil: Timestamp.fromMillis(count >= REPORT_LIMIT.limit ? windowStart + HOUR_MS : 0),
        expiresAt: Timestamp.fromMillis(windowStart + 2 * HOUR_MS),
      });
    }
    return overLimit ? 'over_limit' : 'marked';
  });
}

// PQ447-08. Account deletion keeps a filed report (F-04) and removes who filed
// it: the account id wherever it is a field or part of a chat id, the message
// ids, and where the parking was. While the report still waits for review, the
// reporter's own words (note and quoted messages) stay, because the decision
// depends on them; they go as soon as it is closed. A report *about* the deleted
// account is not touched, as the deletion notice says.
async function anonymizeReportEvidence(db, uid) {
  for (;;) {
    const page = await db.collection('reportEvidence').where('reporterId', '==', uid).limit(200).get();
    if (page.empty) return;
    const batch = db.batch();
    for (const doc of page.docs) {
      // The ids point into a chat that deletion removes; only the order matters.
      const messages = (doc.data().messages || []).map((m, i) => ({
        ...m, id: `m${i + 1}`, ...(m.senderId === uid ? { senderId: DELETED } : {}),
      }));
      const { spot, conversationId } = doc.data();
      batch.update(doc.ref, {
        reporterId: DELETED,
        messages,
        evidenceHash: FieldValue.delete(),
        ...(spot ? {
          spot: {
            verified: spot.verified === true,
            finderId: spot.finderId === uid ? DELETED : spot.finderId ?? null,
            address: null,
          },
        } : {}),
        ...conversationPatch(conversationId, uid),
      });
    }
    await batch.commit();
  }
}

// An older chat id is made of both account ids; a per-Ping one is a hash of
// them that nothing needs once the chat is gone.
function conversationPatch(conversationId, uid) {
  if (typeof conversationId !== 'string') return {};
  if (conversationId.includes(uid)) return { conversationId: conversationId.replace(uid, DELETED) };
  return conversationId.startsWith('p_') ? { conversationId: FieldValue.delete() } : {};
}

// The reporter's own words, removed once nobody has a decision left to make.
function removeReporterWords(batch, report, evidence) {
  batch.update(report.ref, { note: FieldValue.delete() });
  if (!evidence.exists) return;
  batch.update(evidence.ref, {
    messages: (evidence.data().messages || [])
      .map((m) => (m.senderId === DELETED ? { ...m, text: '[removed]' } : m)),
  });
}

/** For a report a moderator has closed: does nothing unless its reporter has deleted their account. */
async function minimizeClosedReport(db, reportId) {
  const [report, evidence] = await Promise.all(
    [db.doc(`reports/${reportId}`).get(), db.doc(`reportEvidence/${reportId}`).get()]);
  if (!report.exists || !report.data().reporterDeletedAt || report.data().status === 'pending') return false;
  const batch = db.batch();
  removeReporterWords(batch, report, evidence);
  await batch.commit();
  return true;
}

// The moderation audit keeps what an administrator did, not who had reported.
async function anonymizeReportAudit(db, uid) {
  for (;;) {
    const page = await db.collection('adminAuditLog').where('metadata.reporterId', '==', uid).limit(200).get();
    if (page.empty) return;
    const batch = db.batch();
    for (const doc of page.docs) {
      const { conversationId } = doc.data().metadata;
      batch.update(doc.ref, {
        'metadata.reporterId': DELETED,
        ...(conversationId?.includes?.(uid) ? { 'metadata.conversationId': conversationId.replace(uid, DELETED) } : {}),
      });
    }
    await batch.commit();
  }
}

// Safe to run again after an interruption: every page is found by the id it
// removes, and the evidence is done first, while its report still names the
// reporter.
async function anonymizeReporter(db, uid) {
  await anonymizeReportEvidence(db, uid);
  for (;;) {
    // Up to three writes a report, under the 500 a batch holds.
    const page = await db.collection('reports').where('reporterId', '==', uid).limit(150).get();
    if (page.empty) break;
    const batch = db.batch();
    for (const doc of page.docs) {
      const { conversationId, requestHash, status } = doc.data();
      batch.update(doc.ref, {
        reporterId: DELETED,
        reporterDeletedAt: Timestamp.now(),
        spotId: FieldValue.delete(),
        // Still truthy, so the report is never taken for one a client wrote itself.
        ...(requestHash ? { requestHash: '[removed]' } : {}),
        ...conversationPatch(conversationId, uid),
      });
      if (status !== 'pending') removeReporterWords(batch, doc, await db.doc(`reportEvidence/${doc.id}`).get());
    }
    await batch.commit();
  }
  await anonymizeReportAudit(db, uid);
  await db.doc(`legacyReportThrottle/${uid}`).delete();
}

module.exports = {
  REPORT_REASONS,
  anonymizeReportEvidence,
  anonymizeReporter,
  evidenceHash,
  minimizeClosedReport,
  pickEvidence,
  screenClientReport,
  submitReportHandler,
};
