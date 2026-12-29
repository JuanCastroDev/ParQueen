// Founder authority for a Functions deployment: verification only.
//
// Two founder-signed documents, both verified against the DEPLOY trust anchor on verified main:
//   - a deployment decision: one operation's GO plus its explicit backend HOLD exception, bound to
//     every identity the runner computed, valid for at most two hours, usable once;
//   - a device proof (Operation A only): physical iPhone TestFlight App Check evidence.
// The deploy key has this one purpose (founder decision FD-G1): it is not the provenance evidence
// key, and an anchor that lists a provenance key is refused. Signatures cover
// `<schema>\n<canonical payload>`, so neither document can be confused with provenance evidence or
// with each other. This module never signs anything (functions-deploy-sign.mjs does, at the
// founder's terminal).
import { createPublicKey, verify } from 'node:crypto';
import { canonicalize, parseStrictJson, REPOSITORY } from './provenance-evidence.mjs';
import { sha256 } from './functions-deploy-artifact.mjs';
import { LIMITS, findOperation, PROJECT, REGION } from './functions-deploy-policy.mjs';

// v2 also binds the digest of the complete accepted evidence set. No v1 decision was ever signed.
export const DECISION_SCHEMA = 'parqueen-founder-deploy-decision/v2';
export const DEVICE_PROOF_SCHEMA = 'parqueen-founder-device-proof/v1';
export const DECISION_PURPOSE = 'functions-deploy-go';
export const DEVICE_PROOF_PURPOSE = 'ios-app-check-physical-proof';
export const DISPOSITION_SCHEMA = 'parqueen-founder-attempt-disposition/v1';
export const DISPOSITION_PURPOSE = 'functions-deploy-abandon-attempt';
export const AUDIENCE = 'parqueen-functions-single-deploy';
export const DEPLOY_ANCHOR_SCHEMA = 'parqueen-deploy-trust-anchor/v1';
export const DEPLOY_ANCHOR_PURPOSE = 'functions-deploy';
const KEY_ID = /^[a-z0-9][a-z0-9-]{3,63}$/;
const MAX_BYTES = 32768;

export class AuthorityError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new AuthorityError(code, detail); };

export const signedBytes = (schema, payload) => Buffer.from(`${schema}\n${canonicalize(payload)}`, 'utf8');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const time = (v, field) => { if (typeof v !== 'string' || !ISO.test(v) || !Number.isFinite(Date.parse(v))) fail('authority-time', field); return Date.parse(v); };
const H40 = /^[0-9a-f]{40}$/; const H64 = /^[0-9a-f]{64}$/;
const exact = (obj, keys, where) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('authority-shape', where);
  const got = Object.keys(obj).sort(); const want = [...keys].sort();
  if (got.length !== want.length || got.some((k, i) => k !== want[i])) fail('authority-shape', `${where}: ${got.join(',')}`);
};

// The deploy trust anchor. `provenance` is the loaded provenance anchor: none of its ids or keys may
// appear here, so one private key never serves both purposes.
export function loadDeployAnchor(text, { provenance }) {
  let a; try { a = parseStrictJson(String(text)); } catch { fail('deploy-anchor', 'json'); }
  exact(a, ['schema', 'repository', 'purpose', 'keys'], 'deploy anchor');
  if (a.schema !== DEPLOY_ANCHOR_SCHEMA || a.repository !== REPOSITORY || a.purpose !== DEPLOY_ANCHOR_PURPOSE || !Array.isArray(a.keys)) fail('deploy-anchor', 'identity');
  const der = (pem) => { let k; try { k = createPublicKey(pem); } catch { fail('deploy-anchor', 'public key'); } if (k.asymmetricKeyType !== 'ed25519') fail('deploy-anchor', 'key type'); return k.export({ type: 'spki', format: 'der' }).toString('base64'); };
  if (!provenance || !Array.isArray(provenance.keys)) fail('deploy-anchor', 'no provenance anchor to compare with');
  const taken = new Set(provenance.keys.flatMap(k => [k.id, der(k.publicKey)]));
  const seen = new Set();
  const keys = a.keys.map((k) => {
    exact(k, ['id', 'publicKey', 'status'], 'deploy anchor key');
    if (typeof k.id !== 'string' || !KEY_ID.test(k.id) || seen.has(k.id)) fail('deploy-anchor', 'key id');
    if (typeof k.publicKey !== 'string' || !k.publicKey.includes('BEGIN PUBLIC KEY') || k.publicKey.includes('PRIVATE KEY')) fail('deploy-anchor', 'public key');
    if (k.status !== 'active' && k.status !== 'revoked') fail('deploy-anchor', 'key status');
    seen.add(k.id);
    if (taken.has(k.id) || taken.has(der(k.publicKey))) fail('authority-key-reused', k.id);
    return Object.freeze({ id: k.id, publicKey: k.publicKey, status: k.status });
  });
  return Object.freeze({ repository: a.repository, purpose: a.purpose, keys: Object.freeze(keys) });
}

// Common envelope: { schema, keyId, payload, signature }, strict JSON, signature by an active key.
function verifyEnvelope(text, { schema, anchor }) {
  const raw = String(text ?? '');
  if (!raw || raw.charCodeAt(0) === 0xfeff || Buffer.byteLength(raw, 'utf8') > MAX_BYTES) fail('authority-malformed');
  let doc; try { doc = parseStrictJson(raw); } catch (e) { fail('authority-malformed', e?.reason || 'json'); }
  exact(doc, ['keyId', 'payload', 'schema', 'signature'], 'envelope');
  if (doc.schema !== schema) fail('authority-schema', String(doc.schema));
  if (!anchor || anchor.repository !== REPOSITORY || anchor.purpose !== DEPLOY_ANCHOR_PURPOSE || !Array.isArray(anchor.keys)) fail('authority-anchor');
  const key = anchor.keys.find(k => k.id === doc.keyId);
  if (!key) fail('authority-unknown-key');
  if (key.status !== 'active') fail('authority-revoked-key');
  const sig = typeof doc.signature === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(doc.signature) ? Buffer.from(doc.signature, 'base64') : null;
  if (!sig || sig.length !== 64 || sig.toString('base64') !== doc.signature) fail('authority-signature-malformed');
  let ok = false;
  try { ok = verify(null, signedBytes(schema, doc.payload), createPublicKey(key.publicKey), sig); } catch { ok = false; }
  if (!ok) fail('authority-bad-signature');
  return { payload: doc.payload, sha256: sha256(Buffer.from(raw, 'utf8')) };
}

const DECISION_FIELDS = ['schema', 'purpose', 'audience', 'environment', 'decisionId', 'issuedAt', 'notBefore', 'expiresAt',
  'repository', 'operation', 'project', 'region', 'function', 'controller', 'main', 'plan', 'sourceEvidence', 'evidence', 'artifact',
  'inventory', 'delta', 'prerequisites', 'resolves', 'holdException'];

// `expected` is what the runner computed in this run; every field must match it exactly.
export function verifyDecision(text, { anchor, environment, now, expected }) {
  const { payload: p, sha256: docSha256 } = verifyEnvelope(text, { schema: DECISION_SCHEMA, anchor });
  exact(p, DECISION_FIELDS, 'decision');
  if (p.schema !== DECISION_SCHEMA || p.purpose !== DECISION_PURPOSE || p.audience !== AUDIENCE) fail('authority-purpose');
  if (p.environment !== environment) fail('authority-environment', `${p.environment} != ${environment}`);
  if (typeof p.decisionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p.decisionId)) fail('authority-decision-id');
  const issued = time(p.issuedAt, 'issuedAt'); const nb = time(p.notBefore, 'notBefore'); const exp = time(p.expiresAt, 'expiresAt');
  if (!(issued <= nb && nb < exp) || exp - issued > LIMITS.decisionLifetimeMs) fail('authority-window');
  if (issued > now + LIMITS.clockSkewMs) fail('authority-future');
  if (now + LIMITS.clockSkewMs < nb) fail('authority-not-yet-valid');
  if (now >= exp) fail('authority-expired');
  if (p.repository !== REPOSITORY) fail('authority-repository');
  const op = findOperation(p.operation);
  if (!op || p.operation !== expected.operation) fail('authority-operation', String(p.operation));
  if (p.function !== op.function) fail('authority-function');
  exact(p.project, ['id', 'number'], 'project');
  if (p.project.id !== PROJECT.id || p.project.number !== PROJECT.number || p.region !== REGION) fail('authority-scope');
  const bound = {
    controller: [['sha256', H64]], main: [['commit', H40], ['tree', H40]], plan: [['path', null], ['blob', H40], ['pr', 'int']],
    sourceEvidence: [['pr', 'int'], ['head', H40]], evidence: [['sha256', H64]], artifact: [['manifestSha256', H64], ['dependenciesSha256', H64]], inventory: [['beforeSha256', H64]], delta: [['sha256', H64]],
  };
  for (const [field, keys] of Object.entries(bound)) {
    exact(p[field], keys.map(k => k[0]), field);
    for (const [k, re] of keys) {
      const v = p[field][k];
      if (re === 'int' ? !Number.isSafeInteger(v) || v < 1 : re ? typeof v !== 'string' || !re.test(v) : typeof v !== 'string') fail('authority-field', `${field}.${k}`);
      if (v !== expected[field][k]) fail('authority-binding', `${field}.${k}`);
    }
  }
  exact(p.prerequisites, ['deviceProofSha256', 'predecessorReceiptSha256'], 'prerequisites');
  for (const k of ['deviceProofSha256', 'predecessorReceiptSha256']) {
    const v = p.prerequisites[k];
    if (v !== null && (typeof v !== 'string' || !H64.test(v))) fail('authority-field', `prerequisites.${k}`);
  }
  if ((p.prerequisites.deviceProofSha256 !== null) !== op.requiresDeviceProof) fail('authority-prerequisite', 'device proof');
  if ((p.prerequisites.predecessorReceiptSha256 !== null) !== Boolean(op.predecessor)) fail('authority-prerequisite', 'predecessor receipt');
  // Well formed is not enough: the founder signs over the exact proof and receipt this run uses.
  for (const k of ['deviceProofSha256', 'predecessorReceiptSha256']) {
    if (p.prerequisites[k] !== expected.prerequisites[k]) fail('authority-binding', `prerequisites.${k}`);
  }
  if (!Array.isArray(p.resolves) || p.resolves.some(r => typeof r !== 'string') || new Set(p.resolves).size !== p.resolves.length) fail('authority-field', 'resolves');
  // The backend HOLD exception is its own clause: one operation, its own id and expiry, a real statement.
  exact(p.holdException, ['id', 'operation', 'function', 'statement', 'expiresAt'], 'holdException');
  const h = p.holdException;
  if (typeof h.id !== 'string' || !/^HOLD-EX-[A-Z0-9][A-Z0-9-]{3,40}$/.test(h.id)) fail('authority-hold', 'id');
  if (h.operation !== p.operation || h.function !== op.function) fail('authority-hold', 'scope');
  const stmt = typeof h.statement === 'string' ? h.statement.trim() : '';
  if (stmt.length < 40 || stmt !== h.statement || !stmt.includes(op.function) || !/\bHOLD\b/.test(stmt)) fail('authority-hold', 'statement');
  const hExp = time(h.expiresAt, 'holdException.expiresAt');
  if (now >= hExp || hExp > exp) fail('authority-hold', 'expiry');
  return Object.freeze({ ...p, sha256: docSha256 });
}

const PROOF_FIELDS = ['schema', 'purpose', 'environment', 'proofId', 'issuedAt', 'observedAt', 'expiresAt', 'repository', 'project', 'app', 'device', 'appCheck', 'observationSha256'];

export function verifyDeviceProof(text, { anchor, environment, now }) {
  const { payload: p, sha256: docSha256 } = verifyEnvelope(text, { schema: DEVICE_PROOF_SCHEMA, anchor });
  exact(p, PROOF_FIELDS, 'device proof');
  if (p.purpose !== DEVICE_PROOF_PURPOSE) fail('proof-purpose');
  if (p.environment !== environment) fail('proof-environment');
  if (typeof p.proofId !== 'string' || !/^[0-9a-f-]{36}$/.test(p.proofId)) fail('proof-field', 'proofId');
  const issued = time(p.issuedAt, 'issuedAt'); const observed = time(p.observedAt, 'observedAt'); const exp = time(p.expiresAt, 'expiresAt');
  if (!(observed <= issued && issued < exp) || issued > now + LIMITS.clockSkewMs) fail('proof-window');
  if (now >= exp || now - observed > LIMITS.deviceProofMaxAgeMs) fail('proof-stale');
  if (p.repository !== REPOSITORY) fail('proof-repository');
  exact(p.project, ['id', 'number'], 'proof project');
  if (p.project.id !== PROJECT.id || p.project.number !== PROJECT.number) fail('proof-project');
  exact(p.app, ['bundleId', 'platform', 'distribution', 'build'], 'proof app');
  if (p.app.bundleId !== 'app.parqueen' || p.app.platform !== 'ios' || p.app.distribution !== 'testflight') fail('proof-app');
  if (typeof p.app.build !== 'string' || !/^[0-9]+(\.[0-9]+)*$/.test(p.app.build)) fail('proof-app', 'build');
  exact(p.device, ['class', 'model'], 'proof device');
  if (p.device.class !== 'physical' || typeof p.device.model !== 'string' || !/^iPhone/.test(p.device.model)) fail('proof-device');
  exact(p.appCheck, ['provider', 'result', 'callable'], 'proof appCheck');
  if (p.appCheck.provider !== 'app-attest' || p.appCheck.result !== 'valid-token-accepted' || p.appCheck.callable !== 'sendMessage') fail('proof-app-check');
  if (typeof p.observationSha256 !== 'string' || !H64.test(p.observationSha256)) fail('proof-field', 'observationSha256');
  return Object.freeze({ ...p, sha256: docSha256 });
}

// FD-G2: the founder closes one attempt whose outcome can never be established. It authorizes no
// deployment. `expected` is what the runner observed in this run: the exact journal history and the
// exact production state, so a signature over an older picture is refused.
const DISPOSITION_FIELDS = ['schema', 'purpose', 'audience', 'environment', 'dispositionId', 'issuedAt', 'notBefore', 'expiresAt',
  'repository', 'project', 'region', 'attempt', 'observed', 'statement'];
export function verifyDisposition(text, { anchor, environment, now, expected }) {
  const { payload: p, sha256: docSha256 } = verifyEnvelope(text, { schema: DISPOSITION_SCHEMA, anchor });
  exact(p, DISPOSITION_FIELDS, 'disposition');
  if (p.schema !== DISPOSITION_SCHEMA || p.purpose !== DISPOSITION_PURPOSE || p.audience !== AUDIENCE) fail('authority-purpose');
  if (p.environment !== environment) fail('authority-environment', `${p.environment} != ${environment}`);
  if (typeof p.dispositionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p.dispositionId)) fail('authority-decision-id');
  const issued = time(p.issuedAt, 'issuedAt'); const nb = time(p.notBefore, 'notBefore'); const exp = time(p.expiresAt, 'expiresAt');
  if (!(issued <= nb && nb < exp) || exp - issued > LIMITS.decisionLifetimeMs) fail('authority-window');
  if (issued > now + LIMITS.clockSkewMs) fail('authority-future');
  if (now + LIMITS.clockSkewMs < nb) fail('authority-not-yet-valid');
  if (now >= exp) fail('authority-expired');
  if (p.repository !== REPOSITORY) fail('authority-repository');
  exact(p.project, ['id', 'number'], 'project');
  if (p.project.id !== PROJECT.id || p.project.number !== PROJECT.number || p.region !== REGION) fail('authority-scope');
  for (const field of ['attempt', 'observed']) {
    if (!p[field] || canonicalize(p[field]) !== canonicalize(expected[field])) fail('authority-binding', field);
  }
  const stmt = typeof p.statement === 'string' ? p.statement : '';
  if (stmt.length < 40 || stmt !== stmt.trim() || !stmt.startsWith('ABANDON ') || !stmt.includes(expected.attempt.id)) fail('authority-statement');
  return Object.freeze({ ...p, sha256: docSha256 });
}

export function dispositionTemplate({ attempt, observed }, { environment, dispositionId, issuedAt, expiresAt }) {
  return {
    schema: DISPOSITION_SCHEMA, purpose: DISPOSITION_PURPOSE, audience: AUDIENCE, environment, dispositionId,
    issuedAt, notBefore: issuedAt, expiresAt, repository: REPOSITORY, project: { ...PROJECT }, region: REGION, attempt, observed,
    statement: `ABANDON attempt ${attempt.id} with an unknown outcome. I attest that its runner and every firebase process have ended. This deploys nothing.`,
  };
}

// The unsigned decision payload the founder reviews and signs (functions-deploy-sign.mjs).
export function decisionTemplate(expected, { environment, decisionId, issuedAt, expiresAt, holdException, resolves = [] }) {
  return {
    schema: DECISION_SCHEMA, purpose: DECISION_PURPOSE, audience: AUDIENCE, environment, decisionId,
    issuedAt, notBefore: issuedAt, expiresAt, repository: REPOSITORY, operation: expected.operation,
    project: { ...PROJECT }, region: REGION, function: findOperation(expected.operation).function,
    controller: expected.controller, main: expected.main, plan: expected.plan, sourceEvidence: expected.sourceEvidence, evidence: expected.evidence,
    artifact: expected.artifact, inventory: expected.inventory, delta: expected.delta,
    prerequisites: expected.prerequisites, resolves, holdException,
  };
}
