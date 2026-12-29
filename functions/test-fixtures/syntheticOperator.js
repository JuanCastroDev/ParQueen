'use strict';

// Synthetic founder for the operator-deletion tests: keys made during the run, and an authenticator that
// answers like a real security key. Test code only; never loaded by index.js.

const { createHash, generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const control = require('../operatorDeletionControl');

const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';
const digest = (v) => createHash('sha256').update(v).digest();

function makeAuthenticator(label = 'Synthetic key') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  // COSE key: kty EC2, alg ES256, crv P-256, x, y.
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url')]);
  const id = randomBytes(24).toString('base64url');
  const authData = ({ rpId = RP_ID, userVerified = true, synced = false, extra = Buffer.alloc(0), attested = false }) => Buffer.concat([
    digest(rpId), Buffer.from([1 | (userVerified ? 4 : 0) | (synced ? 24 : 0) | (attested ? 64 : 0)]), Buffer.alloc(4), extra]);
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
  return {
    id, label, credential: { id, publicKey: cose.toString('base64url'), label },
    // What navigator.credentials.get() returns for these options.
    confirm(options, { origin = ORIGIN, as = id, ...flags } = {}) {
      const authenticatorData = authData({ rpId: options.rpId, ...flags });
      const clientDataJSON = clientData('webauthn.get', options.challenge, origin);
      return { id: as, rawId: as, type: 'public-key', clientExtensionResults: {}, response: { authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientDataJSON.toString('base64url'),
        signature: sign('sha256', Buffer.concat([authenticatorData, digest(clientDataJSON)]), privateKey).toString('base64url') } };
    },
    // What navigator.credentials.create() returns, without attestation.
    register(challenge, { origin = ORIGIN, rpId = RP_ID, ...flags } = {}) {
      const raw = Buffer.from(id, 'base64url');
      const data = authData({ rpId, ...flags, attested: true, extra: Buffer.concat([Buffer.alloc(16), Buffer.from([0, raw.length]), raw, cose]) });
      // {fmt: "none", attStmt: {}, authData: bytes}
      const attestationObject = Buffer.concat([Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'), Buffer.from([data.length]), data]);
      return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { attestationObject: attestationObject.toString('base64url'),
        clientDataJSON: clientData('webauthn.create', challenge, origin).toString('base64url'), transports: ['usb'] } };
    },
  };
}

function makeActivationKey(id = 'synthetic-activation-01') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { id, privateKey, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
}
const trustOf = (...keys) => ({ schema: control.TRUST_SCHEMA, keys: keys.map(({ id, publicKey, status = 'active' }) => ({ id, publicKey, status })) });

// A valid activation for this checkout; `change` edits the payload before signing.
function activationText({ key, founderUid, authenticators, project = process.env.GCLOUD_PROJECT, now = Date.now(), change = () => {} }) {
  const payload = {
    activationId: 'synthetic-rehearsal-01', project, function: control.FUNCTION_NAME, sourceSha256: control.deployedSource(), founderUid, rpId: RP_ID, origins: [ORIGIN],
    credentials: authenticators.map((a) => ({ ...a.credential })), allowSyncedCredentials: false,
    procedure: { sha256: control.sha256('synthetic procedure'), holdDays: 14, noticeDays: 7, channels: ['account_email', 'account_phone', 'support_conversation'], exceptions: ['no_contact_route'] },
    dataEpoch: 1, issuedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 30 * control.DAY_MS).toISOString() };
  change(payload);
  return JSON.stringify({ schema: control.ACTIVATION_SCHEMA, keyId: key.id, payload, signature: sign(null, control.signedActivationBytes(payload), key.privateKey).toString('base64') });
}

module.exports = { ORIGIN, RP_ID, makeAuthenticator, makeActivationKey, trustOf, activationText };
