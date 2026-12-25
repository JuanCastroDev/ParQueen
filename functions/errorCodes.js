'use strict';

const { HttpsError } = require('firebase-functions/v2/https');

// WP-12b / BC-09. A stable, machine-readable `details.code` next to the
// existing HttpsError code and message. Additive: an installed client that
// only reads `code` or `message` sees no change. The client maps these codes
// to localized copy (utils/serverErrorCodes.ts); a test keeps both lists equal.
// A code never says which side of a pair blocked, or whether a denied account
// is suspended or being deleted.
const ERROR_CODES = Object.freeze({
  ACCESS_DENIED: 'access-denied',
  RATE_LIMITED: 'rate-limited',
  USERNAME_REQUIRED: 'username-required',
  USERNAME_TOO_SHORT: 'username-too-short',
  USERNAME_TOO_LONG: 'username-too-long',
  USERNAME_FORMAT: 'username-format',
  USERNAME_NOT_ALLOWED: 'username-not-allowed',
  USERNAME_TAKEN: 'username-taken',
  USERNAME_COOLDOWN: 'username-cooldown',
  NAME_REQUIRED: 'name-required',
  NAME_TOO_LONG: 'name-too-long',
  NAME_NOT_ALLOWED: 'name-not-allowed',
  PROFILE_MISSING: 'profile-missing',
  EMAIL_CODE_COOLDOWN: 'email-code-cooldown',
  EMAIL_SEND_FAILED: 'email-send-failed',
  EMAIL_CODE_MISSING: 'email-code-missing',
  EMAIL_CODE_INVALID: 'email-code-invalid',
  EMAIL_CODE_EXPIRED: 'email-code-expired',
  REAUTH_REQUIRED: 'reauth-required',
  DELETION_IN_PROGRESS: 'deletion-in-progress',
  DELETION_BUSY: 'deletion-busy',
  DELETION_LAST_ADMIN: 'deletion-last-admin',
  DELETION_PAUSED: 'deletion-paused',
  DELETION_AUTH_PENDING: 'deletion-auth-pending',
  CLAIM_BUSY: 'claim-busy',
  CLAIM_INVALID: 'claim-invalid',
  CLAIM_FAILED: 'claim-failed',
  CLAIM_UNCONFIRMED: 'claim-unconfirmed',
  CANCEL_INVALID: 'cancel-invalid',
  CANCEL_FAILED: 'cancel-failed',
  CANCEL_UNCONFIRMED: 'cancel-unconfirmed',
  REPORT_INVALID: 'report-invalid',
  REPORT_NOT_PARTICIPANT: 'report-not-participant',
  REPORT_MESSAGE_MISSING: 'report-message-missing',
  REPORT_EVIDENCE_CHANGED: 'evidence-changed',
  REPORT_OPERATION_MISMATCH: 'operation-mismatch',
  REPORT_FAILED: 'report-failed',
});

function codedError(httpsCode, message, code, extra) {
  return new HttpsError(httpsCode, message, { ...(extra || {}), code });
}

module.exports = { ERROR_CODES, codedError };
