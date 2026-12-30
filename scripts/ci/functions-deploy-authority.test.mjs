// T05/T06: founder deployment decisions and device proofs. Verification only; ephemeral keys.
import { describe, it, expect } from 'vitest';
import { verifyDecision, verifyDeviceProof, loadDeployAnchor, DECISION_SCHEMA, DEVICE_PROOF_SCHEMA, signedBytes } from './functions-deploy-authority.mjs';
import { makeKey, makeAnchor, makeDeployAnchor, signDecision, signDeviceProof, envelope } from './functions-deploy-fixtures.mjs';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';

const key = makeKey('sim-founder-01');
const now = Date.parse('2026-12-21T12:00:00.000Z');
const h = c => c.repeat(64);
const expected = {
  operation: 'A', controller: { sha256: h('1') }, main: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
  plan: { path: 'scripts/ci/functions-deploy-plans/operation-a.json', blob: 'c'.repeat(40), pr: 451 }, sourceEvidence: { pr: 444, head: 'd'.repeat(40) }, evidence: { sha256: 'e'.repeat(64) },
  artifact: { manifestSha256: h('2'), dependenciesSha256: h('5') }, inventory: { beforeSha256: h('3') }, delta: { sha256: h('4') },
  prerequisites: { deviceProofSha256: h('5'), predecessorReceiptSha256: null },
};
const ctx = (o = {}) => ({ anchor: makeDeployAnchor(key), environment: 'simulation', now, expected, ...o });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'accepted'; };

describe('T05 deployment decision', () => {
  it('accepts a fresh decision bound to every identity', () => {
    const d = verifyDecision(signDecision(expected, key, { now }).text, ctx());
    expect(d.operation).toBe('A');
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it('refuses forged, unknown-key, revoked-key and re-labelled documents', () => {
    const other = makeKey('sim-founder-01');
    expect(code(() => verifyDecision(signDecision(expected, other, { now }).text, ctx()))).toBe('authority-bad-signature');
    expect(code(() => verifyDecision(signDecision(expected, makeKey('unknown-key'), { now }).text, ctx()))).toBe('authority-unknown-key');
    expect(code(() => verifyDecision(signDecision(expected, key, { now }).text, ctx({ anchor: makeDeployAnchor({ ...key, status: 'revoked' }) })))).toBe('authority-revoked-key');
    const { payload } = signDecision(expected, key, { now });
    // A signature over the device-proof domain never verifies as a decision, even with the schema field swapped.
    const crossDomain = JSON.stringify({ schema: DECISION_SCHEMA, keyId: key.deploy.id, payload, signature: sign(null, signedBytes(DEVICE_PROOF_SCHEMA, payload), key.deploy.privateKey).toString('base64') });
    expect(code(() => verifyDecision(crossDomain, ctx()))).toBe('authority-bad-signature');
    expect(code(() => verifyDecision(envelope(DEVICE_PROOF_SCHEMA, payload, key.deploy), ctx()))).toBe('authority-schema');
  });
  it('refuses expired, future, over-long, wrong purpose, audience or environment', () => {
    expect(code(() => verifyDecision(signDecision(expected, key, { now: now - 2 * 3600_000 }).text, ctx()))).toBe('authority-expired');
    expect(code(() => verifyDecision(signDecision(expected, key, { now: now + 10 * 60_000 }).text, ctx()))).toBe('authority-future');
    expect(code(() => verifyDecision(signDecision(expected, key, { now, lifetimeMs: 3 * 3600_000 }).text, ctx()))).toBe('authority-window');
    expect(code(() => verifyDecision(signDecision(expected, key, { now, override: { purpose: 'other' } }).text, ctx()))).toBe('authority-purpose');
    expect(code(() => verifyDecision(signDecision(expected, key, { now, override: { audience: 'other' } }).text, ctx()))).toBe('authority-purpose');
    expect(code(() => verifyDecision(signDecision(expected, key, { now, environment: 'production' }).text, ctx()))).toBe('authority-environment');
  });
  it('refuses a decision for another operation or any different bound identity', () => {
    expect(code(() => verifyDecision(signDecision({ ...expected, operation: 'B', prerequisites: { deviceProofSha256: null, predecessorReceiptSha256: h('6') } }, key, { now }).text, ctx()))).toBe('authority-operation');
    for (const [field, value] of Object.entries({
      controller: { sha256: h('9') }, main: { commit: 'e'.repeat(40), tree: 'b'.repeat(40) }, plan: { ...expected.plan, pr: 452 },
      sourceEvidence: { pr: 1, head: 'd'.repeat(40) }, evidence: { sha256: h('9') }, artifact: { manifestSha256: h('9'), dependenciesSha256: h('9') }, inventory: { beforeSha256: h('9') }, delta: { sha256: h('9') },
    })) {
      expect(code(() => verifyDecision(signDecision({ ...expected, [field]: value }, key, { now }).text, ctx()))).toBe('authority-binding');
    }
    expect(code(() => verifyDecision(signDecision({ ...expected, prerequisites: { deviceProofSha256: null, predecessorReceiptSha256: null } }, key, { now }).text, ctx()))).toBe('authority-prerequisite');
  });
  // Signed over one value, computed another: each prerequisite, in each direction.
  const signedOver = prerequisites => signDecision({ ...expected, prerequisites }, key, { now }).text;
  const refusal = (text, o) => { try { verifyDecision(text, ctx(o)); } catch (e) { return e.message; } return 'accepted'; };
  const forB = { ...expected, operation: 'B', prerequisites: { deviceProofSha256: null, predecessorReceiptSha256: h('6') } };
  it('refuses a signed device proof hash that is not the proof this run holds', () => {
    expect(refusal(signedOver({ deviceProofSha256: h('9'), predecessorReceiptSha256: null }))).toBe('authority-binding: prerequisites.deviceProofSha256');
  });
  it('refuses a signed device proof hash when this run holds no proof', () => {
    const none = { ...expected, prerequisites: { deviceProofSha256: null, predecessorReceiptSha256: null } };
    expect(refusal(signDecision(expected, key, { now }).text, { expected: none })).toBe('authority-binding: prerequisites.deviceProofSha256');
  });
  it('refuses a signed predecessor receipt hash that is not the receipt in the journal', () => {
    const text = signDecision({ ...forB, prerequisites: { deviceProofSha256: null, predecessorReceiptSha256: h('9') } }, key, { now }).text;
    expect(refusal(text, { expected: forB })).toBe('authority-binding: prerequisites.predecessorReceiptSha256');
  });
  it('refuses a signed predecessor receipt hash when this run has no receipt', () => {
    const none = { ...forB, prerequisites: { deviceProofSha256: null, predecessorReceiptSha256: null } };
    expect(refusal(signDecision(forB, key, { now }).text, { expected: none })).toBe('authority-binding: prerequisites.predecessorReceiptSha256');
  });
  it('accepts the exact predecessor receipt hash', () => {
    expect(refusal(signDecision(forB, key, { now }).text, { expected: forB })).toBe('accepted');
  });
  it('requires a real, operation-bound HOLD exception with its own expiry', () => {
    const hold = o => code(() => verifyDecision(signDecision(expected, key, { now, hold: o }).text, ctx()));
    expect(hold({ statement: '        ' })).toBe('authority-hold');
    expect(hold({ statement: ' Founder lifts backend HOLD for sendMessage only, for this one operation.' })).toBe('authority-hold');
    expect(hold({ statement: 'Founder lifts backend HOLD for generateSmartReplies only, this once.' })).toBe('authority-hold');
    expect(hold({ operation: 'B' })).toBe('authority-hold');
    expect(hold({ id: 'x' })).toBe('authority-hold');
    expect(hold({ expiresAt: new Date(now + 5 * 3600_000).toISOString() })).toBe('authority-hold');
    const { payload: withHold } = signDecision(expected, key, { now });
    const { holdException: _omitted, ...noHold } = withHold;
    expect(code(() => verifyDecision(envelope(DECISION_SCHEMA, noHold, key.deploy), ctx()))).toBe('authority-shape');
  });
  it('refuses duplicate keys, extra fields and the unsigned template', () => {
    const { text, payload } = signDecision(expected, key, { now });
    expect(code(() => verifyDecision(text.replace('"schema":', '"schema":"x","schema":'), ctx()))).toBe('authority-malformed');
    expect(code(() => verifyDecision(signDecision(expected, key, { now, override: { note: 'x' } }).text, ctx()))).toBe('authority-shape');
    expect(code(() => verifyDecision(JSON.stringify(payload), ctx()))).toBe('authority-shape');
  });
});

describe('T06 physical device proof', () => {
  const pctx = { anchor: makeDeployAnchor(key), environment: 'simulation', now };
  it('accepts a fresh physical TestFlight App Attest proof', () => {
    expect(verifyDeviceProof(signDeviceProof(key, { now }).text, pctx).app.bundleId).toBe('app.parqueen');
  });
  it('refuses stale, simulator, wrong app, build, project, provider or callable', () => {
    const old = new Date(now - 8 * 86400_000).toISOString();
    const cases = [
      [{ override: { observedAt: old, issuedAt: new Date(now - 8 * 86400_000 + 1000).toISOString() } }, 'proof-stale'],
      [{ device: { class: 'simulator' } }, 'proof-device'], [{ device: { model: 'Pixel 8' } }, 'proof-device'],
      [{ app: { bundleId: 'app.parqueen.qa' } }, 'proof-app'], [{ app: { distribution: 'development' } }, 'proof-app'], [{ app: { build: 'latest' } }, 'proof-app'],
      [{ override: { project: { id: 'demo-x', number: '1' } } }, 'proof-project'],
      [{ appCheck: { provider: 'debug' } }, 'proof-app-check'], [{ appCheck: { callable: 'generateSmartReplies' } }, 'proof-app-check'],
      [{ environment: 'production' }, 'proof-environment'],
    ];
    for (const [variant, want] of cases) expect(code(() => verifyDeviceProof(signDeviceProof(key, { now, ...variant }).text, pctx))).toBe(want);
  });
});

describe('separate deployment key (FD-G1)', () => {
  const provenance = makeAnchor(key);
  const file = (keys, over = {}) => JSON.stringify({ schema: 'parqueen-deploy-trust-anchor/v1', repository: 'JuanCastroDev/ParQueen', purpose: 'functions-deploy', keys, ...over });
  const entry = (k, over = {}) => ({ id: k.id, publicKey: k.pem, status: k.status, ...over });
  const load = text => loadDeployAnchor(text, { provenance });
  it('does not accept a decision or device proof signed with the provenance key', () => {
    const { payload } = signDecision(expected, key, { now });
    expect(code(() => verifyDecision(envelope(DECISION_SCHEMA, payload, key), ctx()))).toBe('authority-unknown-key');
    expect(code(() => verifyDecision(envelope(DECISION_SCHEMA, payload, { ...key, id: key.deploy.id }), ctx()))).toBe('authority-bad-signature');
    expect(code(() => verifyDeviceProof(envelope(DEVICE_PROOF_SCHEMA, signDeviceProof(key, { now }).payload, key), { anchor: makeDeployAnchor(key), environment: 'simulation', now }))).toBe('authority-unknown-key');
  });
  it('does not accept the provenance anchor in place of the deploy anchor', () => {
    expect(code(() => verifyDecision(signDecision(expected, key, { now }).text, ctx({ anchor: provenance })))).toBe('authority-anchor');
  });
  it('refuses a deploy anchor that reuses a provenance key or key id', () => {
    expect(code(() => load(file([entry(key, { id: 'another-id' })])))).toBe('authority-key-reused');
    expect(code(() => load(file([entry(key.deploy, { id: key.id })])))).toBe('authority-key-reused');
    expect(load(file([entry(key.deploy)])).keys.map(k => k.id)).toEqual([key.deploy.id]);
  });
  it('refuses a malformed, private or foreign deploy anchor', () => {
    for (const bad of ['x', file([entry(key.deploy)], { purpose: 'other' }), file([entry(key.deploy)], { repository: 'a/b' }),
      file([entry(key.deploy, { status: 'retired' })]), file([entry(key.deploy), entry(key.deploy)]),
      file([entry(key.deploy, { publicKey: '-----BEGIN PRIVATE KEY-----' })]), file([entry(key.deploy)], { extra: 1 })]) {
      expect(['deploy-anchor', 'authority-shape']).toContain(code(() => load(bad)));
    }
  });
  it('ships exactly the one enrolled deploy key; a decision signed by any other key is refused', () => {
    const shipped = load(readFileSync(new URL('./functions-deploy-trust-anchor.json', import.meta.url), 'utf8'));
    expect(shipped.keys.map(k => [k.id, k.status])).toEqual([['parqueen-deploy-20261230', 'active']]);
    expect(code(() => verifyDecision(signDecision(expected, key, { now }).text, ctx({ anchor: shipped })))).toBe('authority-unknown-key');
  });
});
