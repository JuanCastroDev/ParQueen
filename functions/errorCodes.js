'use strict';

const { HttpsError } = require('firebase-functions/v2/https');

// BC-09. A stable, machine-readable `details.code` next to the HttpsError code
// and message. Only the codes a callable actually sends are listed here.
// A code never says which side of a pair blocked, or why access is denied.
const ERROR_CODES = Object.freeze({
  ACCESS_DENIED: 'access-denied',
  REPORT_INVALID: 'report-invalid',
  REPORT_NOT_PARTICIPANT: 'report-not-participant',
  REPORT_MESSAGE_MISSING: 'report-message-missing',
  REPORT_EVIDENCE_CHANGED: 'evidence-changed',
  REPORT_OPERATION_MISMATCH: 'operation-mismatch',
});

function codedError(httpsCode, message, code, extra) {
  return new HttpsError(httpsCode, message, { ...(extra || {}), code });
}

module.exports = { ERROR_CODES, codedError };
