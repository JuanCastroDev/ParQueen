'use strict';

// What must be true before an operator may erase an account, apart from the request itself:
//   1. a signed activation, bound to this exact deployed source, the founder's account, the enrolled
//      security keys and the approved procedure (verifyActivation);
//   2. a control record that is present, readable, not halted, and opened within the last hour;
//   3. a fresh security-key confirmation of this exact action (issueChallenge, consumeAssertion).
// Anything missing, expired, malformed, inconsistent or unreadable refuses. Self-service deletion uses
// none of this. See docs/OPERATOR_ACCOUNT_DELETION.md.

const { createHash, createPublicKey, randomUUID, verify } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { HttpsError } = require('firebase-functions/v2/https');
const { Timestamp } = require('firebase-admin/firestore');

const ACTIVATION_SCHEMA = 'parqueen-operator-deletion-activation/v1';
const TRUST_SCHEMA = 'parqueen-operator-deletion-trust/v1';
const CONTROL_SCHEMA = 'parqueen-operator-deletion-control/v1';
const CHALLENGE_SCHEMA = 'parqueen-operator-deletion-challenge/v1';
const FUNCTION_NAME = 'adminEraseAccount';
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_HOLD_DAYS = 14; // provisional, pending legal review; an activation may only lengthen it
const MAX_ACTIVATION_MS = 180 * DAY_MS;
const WINDOW_MS = 60 * 60 * 1000;
const CHALLENGE_MS = 5 * 60 * 1000;
// Fixed vocabularies. The approved procedure, through the signed activation, says which may be used.
const NOTICE_CHANNELS = ['account_email', 'account_phone', 'support_conversation'];
const NOTICE_EXCEPTIONS = ['no_contact_route', 'contact_unsafe'];

const refuse = (code, message) => new HttpsError(code, message);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasExactly = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
// Printable ASCII: these values are shown to the founder before signing, and a line break could fake a line.
const isText = (v, max) => typeof v === 'string' && v.length <= max && /^[!-~]([ -~]*[!-~])?$/.test(v);
const isSubset = (v, allowed) => Array.isArray(v) && v.every((x) => allowed.includes(x)) && new Set(v).size === v.length;

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  throw new Error('not canonical');
}

// ── Deployed source identity ─────────────────────────────────────────────────────────────────────
// The digest of the files this function was deployed with, computed from the files themselves. `names` and
// `read` let the founder's tool compute the same value from a commit.
//
// Every file counts, not only those that look like code: for require('./x') Node loads a file named exactly x
// before x.js. Left out are tests, names that begin with a dot, and the installed packages, which
// package-lock.json pins. One such name does count: npm obeys .npmrc while it installs those packages, and one line
// in it can run a file that rewrites them. The street index (44 MB, never read by this function) counts by name;
// admission.json, which does count, holds its digest.
const STREET_INDEX = 'curbIntelligence/cross-street-authority/lion-26b-relationship-index.bin';
const isCounted = (name) => name === '.npmrc'
  || (!/^node_modules(\/|$)/.test(name) && !/\.test\.[cm]?js$/.test(name) && !name.split('/').some((p) => p.startsWith('.')));
const withoutCr = (bytes) => Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
function sourceDigest(names, read) {
  const lines = names.filter(isCounted).sort().map((name) => `${name === STREET_INDEX ? 'by name' : sha256(withoutCr(read(name)))}  ${name}\n`);
  return sha256(lines.join(''));
}
function filesUnder(root, prefix = '') {
  return readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = `${prefix}${entry.name}`;
    if (!isCounted(entry.isDirectory() ? `${name}/` : name)) return [];
    // A link counts by what it points to. One that cannot be read throws, and then nothing is activated.
    return entry.isDirectory() ? filesUnder(root, `${name}/`) : [name];
  });
}
let ownSource = null;
function deployedSource() {
  ownSource ??= sourceDigest(filesUnder(__dirname), (name) => readFileSync(path.join(__dirname, name)));
  return ownSource;
}

// ── Activation ───────────────────────────────────────────────────────────────────────────────────
// The document is the value of a secret pinned to one version by the reviewed deployment, so no
// database record can turn the feature on, and restoring a database cannot bring an activation back.
const signedActivationBytes = (payload) => Buffer.from(`${ACTIVATION_SCHEMA}\n${canonical(payload)}`, 'utf8');
const PAYLOAD_KEYS = ['activationId', 'project', 'function', 'sourceSha256', 'founderUid', 'rpId', 'origins', 'credentials', 'allowSyncedCredentials', 'procedure', 'dataEpoch', 'issuedAt', 'expiresAt'];
const PROCEDURE_KEYS = ['sha256', 'holdDays', 'noticeDays', 'channels', 'exceptions'];
const SHA256 = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]{16,2048}$/;
const instant = (v) => { const at = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(at) && new Date(at).toISOString() === v ? at : NaN; };

function payloadProblem(p) {
  if (!hasExactly(p, PAYLOAD_KEYS)) return 'activation-shape';
  if (!/^[a-z0-9][a-z0-9-]{7,63}$/.test(p.activationId) || !Number.isSafeInteger(p.dataEpoch) || p.dataEpoch < 1) return 'activation-shape';
  if (!isText(p.project, 64) || !isText(p.founderUid, 128) || !SHA256.test(p.sourceSha256)) return 'activation-shape';
  if (!/^[a-z0-9.-]{1,253}$/.test(p.rpId) || !Array.isArray(p.origins) || !p.origins.length || p.origins.length > 4) return 'activation-origin';
  for (const origin of p.origins) {
    let url; try { url = new URL(origin); } catch { return 'activation-origin'; }
    const host = url.hostname;
    if (url.origin !== origin || (url.protocol !== 'https:' && host !== 'localhost') || (host !== p.rpId && !host.endsWith(`.${p.rpId}`))) return 'activation-origin';
  }
  // Two keys, so that losing one leaves a way to halt, finish and re-enrol.
  if (typeof p.allowSyncedCredentials !== 'boolean' || !Array.isArray(p.credentials) || p.credentials.length < 2 || p.credentials.length > 5) return 'activation-credentials';
  for (const c of p.credentials) if (!hasExactly(c, ['id', 'publicKey', 'label']) || !BASE64URL.test(c.id) || !BASE64URL.test(c.publicKey) || !isText(c.label, 60)) return 'activation-credentials';
  for (const k of ['id', 'publicKey']) if (new Set(p.credentials.map((c) => c[k])).size !== p.credentials.length) return 'activation-credentials';
  const q = p.procedure;
  if (!hasExactly(q, PROCEDURE_KEYS) || !SHA256.test(q.sha256) || !Number.isSafeInteger(q.holdDays) || q.holdDays < MIN_HOLD_DAYS || q.holdDays > 90) return 'activation-procedure';
  if (!Number.isSafeInteger(q.noticeDays) || q.noticeDays < 1 || q.noticeDays > q.holdDays) return 'activation-procedure';
  if (!isSubset(q.channels, NOTICE_CHANNELS) || !q.channels.length || !isSubset(q.exceptions, NOTICE_EXCEPTIONS)) return 'activation-procedure';
  // Both in the one form that toISOString writes: Date.parse also accepts comments and line breaks.
  if (!(instant(p.issuedAt) < instant(p.expiresAt))) return 'activation-lifetime';
  return null;
}

function trustedKeys(trust) {
  if (!hasExactly(trust, ['schema', 'keys']) || trust.schema !== TRUST_SCHEMA || !Array.isArray(trust.keys)) throw new Error('trust');
  const ids = new Set();
  return trust.keys.map((k) => {
    if (!hasExactly(k, ['id', 'publicKey', 'status']) || !/^[a-z0-9][a-z0-9-]{3,63}$/.test(k.id) || ids.has(k.id) || !['active', 'revoked'].includes(k.status)) throw new Error('trust');
    ids.add(k.id);
    const publicKey = createPublicKey(k.publicKey);
    if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('trust');
    return { ...k, publicKey };
  });
}

// Returns { ok: true, activation, sha256 } or { ok: false, reason }. Never throws.
function verifyActivation({ text, trust, now, project, founderUid, sourceSha256 }) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof text !== 'string' || !text.trim()) return no('activation-missing');
  let doc; let keys;
  try { doc = JSON.parse(text); } catch { return no('activation-malformed'); }
  try { keys = trustedKeys(trust); } catch { return no('trust-malformed'); }
  if (!hasExactly(doc, ['schema', 'keyId', 'payload', 'signature']) || doc.schema !== ACTIVATION_SCHEMA || typeof doc.signature !== 'string') return no('activation-malformed');
  const key = keys.find((k) => k.id === doc.keyId);
  if (!key) return no('activation-unknown-key');
  if (key.status !== 'active') return no('activation-revoked-key');
  let signed = false;
  try { signed = verify(null, signedActivationBytes(doc.payload), key.publicKey, Buffer.from(doc.signature, 'base64')); } catch { signed = false; }
  if (!signed) return no('activation-bad-signature');
  const p = doc.payload; const problem = payloadProblem(p);
  if (problem) return no(problem);
  if (p.project !== project || p.function !== FUNCTION_NAME) return no('activation-wrong-target');
  if (p.founderUid !== founderUid) return no('activation-wrong-founder');
  if (p.sourceSha256 !== sourceSha256) return no('activation-wrong-source');
  const from = instant(p.issuedAt); const until = instant(p.expiresAt);
  if (until - from > MAX_ACTIVATION_MS) return no('activation-lifetime');
  if (from > now) return no('activation-not-yet-valid');
  if (now >= until) return no('activation-expired');
  return { ok: true, activation: p, sha256: sha256(canonical(doc)) };
}

// ── Control record ───────────────────────────────────────────────────────────────────────────────
const controlRef = (db) => db.doc('serverControls/operatorDeletion');
const challenges = (db) => db.collection('operatorDeletionChallenges');
const CONTROL_KEYS = ['schema', 'state', 'changeId', 'changedAt', 'changedBy', 'expiresAt', 'activationSha256', 'dataEpoch'];
const at = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : NaN);

// { state } is 'open', 'closed', 'halted' or 'unverifiable'. An open window that ran out is 'closed'. changeId
// names the last change, so that a running erasure notices one that has already been undone.
function readControl(snap, active, now) {
  if (!snap || !snap.exists) return { state: 'unverifiable', reason: 'control-missing' };
  const c = snap.data();
  // Halting must work by hand too, whatever else the record says.
  if (c.state === 'halted' || c.halt === true) return { state: 'halted' };
  const changed = at(c.changedAt);
  if (!hasExactly(c, CONTROL_KEYS) || c.schema !== CONTROL_SCHEMA || !['open', 'closed'].includes(c.state) || !isText(c.changeId, 64) || !(changed <= now + 60000)) return { state: 'unverifiable', reason: 'control-malformed' };
  const { changeId } = c;
  if (c.state === 'closed') return c.expiresAt === null ? { state: 'closed', changeId } : { state: 'unverifiable', reason: 'control-malformed' };
  const until = at(c.expiresAt);
  if (!(until > changed) || until - changed > WINDOW_MS) return { state: 'unverifiable', reason: 'control-malformed' };
  if (now >= until) return { state: 'closed', reason: 'window-ended', changeId };
  if (!active || c.activationSha256 !== active.sha256 || c.dataEpoch !== active.activation.dataEpoch) return { state: 'closed', reason: 'control-other-activation', changeId };
  return { state: 'open', until, changeId };
}
const controlRecord = (state, { by, active, now }) => ({
  schema: CONTROL_SCHEMA, state, changeId: randomUUID(), changedAt: Timestamp.fromMillis(now), changedBy: by,
  expiresAt: state === 'open' ? Timestamp.fromMillis(now + WINDOW_MS) : null,
  activationSha256: active ? active.sha256 : null, dataEpoch: active ? active.activation.dataEpoch : null });

const CONTROL_TEXT = {
  halted: 'Operator deletion is halted. Recover it first.',
  unverifiable: 'The control record is missing or unreadable, so nothing can be erased. Recover it first.',
  closed: 'The erasing window is closed. Open it first; it lasts one hour.',
};
// Erasing, first time or resumed, needs an open window. Preparing a request needs only no halt.
function requireControl(control, needed) {
  if (control.state === 'open' || (needed === 'not-halted' && control.state === 'closed')) return;
  throw refuse('failed-precondition', CONTROL_TEXT[control.state]);
}

// ── Security-key confirmation ────────────────────────────────────────────────────────────────────
// The challenge is a digest over the exact action, so the signature covers what is being confirmed and
// cannot be moved to another account or request. Its record is named after it and is used once.
const challengeOf = (c) => createHash('sha256').update(`${CHALLENGE_SCHEMA}\n${canonical(c)}`, 'utf8').digest('base64url');
async function issueChallenge(db, { uid, input, active, now }) {
  const record = { nonce: `${randomUUID()}${randomUUID()}`, inputSha256: sha256(canonical(input)), activationSha256: active.sha256, issuedTo: uid, expiresAt: now + CHALLENGE_MS };
  const challenge = challengeOf(record);
  const old = await challenges(db).where('expiresAt', '<', now).limit(50).get();
  await Promise.all([challenges(db).doc(challenge).set({ schema: CHALLENGE_SCHEMA, ...record }), ...old.docs.map((d) => d.ref.delete())]);
  return { authorization: { challenge, rpId: active.activation.rpId, userVerification: 'required', timeout: CHALLENGE_MS,
    allowCredentials: active.activation.credentials.map((c) => ({ id: c.id, type: 'public-key' })) } };
}

// Which challenge this answers. Only a name to look up: the signature is checked against the record.
function claimedChallenge(assertion) {
  try {
    const { challenge } = JSON.parse(Buffer.from(assertion.response.clientDataJSON, 'base64url').toString('utf8'));
    return typeof challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(challenge) ? challenge : null;
  } catch { return null; }
}

const denied = (reason) => Object.assign(refuse('permission-denied', 'The security key confirmation was not accepted. Try again.'), { reason });
async function consumeAssertion(db, { uid, input, assertion, active, now, verifyAssertion }) {
  const claimed = claimedChallenge(assertion);
  if (!claimed) throw denied('assertion-invalid');
  // Used up by any attempt, good or bad, before it is judged.
  const record = await db.runTransaction(async (tx) => {
    const snap = await tx.get(challenges(db).doc(claimed));
    if (snap.exists) tx.delete(snap.ref);
    return snap.exists ? snap.data() : null;
  });
  if (!record) throw denied('challenge-missing');
  const { schema, ...signed } = record;
  if (schema !== CHALLENGE_SCHEMA || challengeOf(signed) !== claimed) throw denied('challenge-altered');
  if (record.issuedTo !== uid || !(record.expiresAt > now) || record.expiresAt - now > CHALLENGE_MS) throw denied('challenge-expired');
  if (record.activationSha256 !== active.sha256 || record.inputSha256 !== sha256(canonical(input))) throw denied('challenge-other-action');
  const credential = isObject(assertion) && active.activation.credentials.find((c) => c.id === assertion.id);
  if (!credential) throw denied('credential-unknown');
  let result;
  try {
    result = await (verifyAssertion || require('@simplewebauthn/server').verifyAuthenticationResponse)({
      response: assertion, expectedChallenge: claimed, expectedOrigin: active.activation.origins, expectedRPID: active.activation.rpId, requireUserVerification: true,
      // The deployed credential list is read-only, so there is no counter to compare with. The
      // single-use challenge is what stops a replay.
      credential: { id: credential.id, publicKey: new Uint8Array(Buffer.from(credential.publicKey, 'base64url')), counter: 0 } });
  } catch { throw denied('assertion-invalid'); }
  if (!result.verified || result.authenticationInfo.userVerified !== true) throw denied('assertion-invalid');
  if (!active.activation.allowSyncedCredentials && result.authenticationInfo.credentialDeviceType !== 'singleDevice') throw denied('credential-synced');
  return { credentialId: credential.id, label: credential.label, challenge: claimed, inputSha256: signed.inputSha256 };
}

module.exports = {
  ACTIVATION_SCHEMA, TRUST_SCHEMA, FUNCTION_NAME, DAY_MS, MIN_HOLD_DAYS, MAX_ACTIVATION_MS, WINDOW_MS, CHALLENGE_MS, NOTICE_CHANNELS, NOTICE_EXCEPTIONS,
  canonical, sha256, sourceDigest, deployedSource, signedActivationBytes, payloadProblem, verifyActivation,
  controlRef, challenges, readControl, controlRecord, requireControl, issueChallenge, consumeAssertion,
};
