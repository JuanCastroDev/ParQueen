'use strict';

// The activation document and the control record, without emulators. Synthetic keys only.
const { sign } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const C = require('./operatorDeletionControl');
const { makeAuthenticator, makeActivationKey, trustOf, activationText } = require('./test-fixtures/syntheticOperator');
const { ownerAuthorized } = require('./accountErasureOperator');

const key = makeActivationKey(); const authenticators = [makeAuthenticator('one'), makeAuthenticator('two')];
const now = Date.parse('2027-03-01T12:00:00.000Z'); const project = 'demo-synthetic'; const founderUid = 'founder-1';
const text = (change, o = {}) => activationText({ key, founderUid, authenticators, project, now, change, ...o });
const judge = (t, o = {}) => C.verifyActivation({ text: t, trust: trustOf(key), now, project, founderUid, sourceSha256: C.deployedSource(), ...o });
const reason = (t, o) => { const v = judge(t, o); return v.ok ? 'ok' : v.reason; };
const stamp = (ms) => ({ toMillis: () => ms });
const snap = (data) => ({ exists: data !== null, data: () => data });

describe('activation', () => {
  it('ships switched off: no enrolled key, no activation, no binding on any function', () => {
    const trust = JSON.parse(readFileSync(path.join(__dirname, 'operatorDeletionTrust.json'), 'utf8'));
    expect(trust.keys).toEqual([]);
    expect(reason(text(), { trust })).toBe('activation-unknown-key');
    expect(reason(undefined)).toBe('activation-missing');
    const index = readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    expect(index).not.toMatch(/defineSecret\(\s*['"]OPERATOR_DELETION|secrets:.*OPERATOR_DELETION/);
  });
  it('accepts an exact, current, signed activation', () => {
    expect(judge(text())).toMatchObject({ ok: true, activation: { founderUid, dataEpoch: 1 }, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
  it('refuses another source, project, function, founder or time', () => {
    expect(reason(text(), { sourceSha256: 'a'.repeat(64) })).toBe('activation-wrong-source');
    expect(reason(text(), { project: 'other' })).toBe('activation-wrong-target');
    expect(reason(text((p) => { p.function = 'deleteAccount'; }))).toBe('activation-wrong-target');
    expect(reason(text(), { founderUid: 'someone-else' })).toBe('activation-wrong-founder');
    expect(reason(text(), { founderUid: '' })).toBe('activation-wrong-founder');
    expect(reason(text(), { now: now + 30 * C.DAY_MS })).toBe('activation-expired');
    expect(reason(text(), { now: now + 30 * C.DAY_MS - 1 })).toBe('ok');
    expect(reason(text(), { now: now - 60001 })).toBe('activation-not-yet-valid');
    expect(reason(text((p) => { p.expiresAt = new Date(Date.parse(p.issuedAt) + C.MAX_ACTIVATION_MS + 1).toISOString(); }))).toBe('activation-lifetime');
    expect(reason(text((p) => { p.expiresAt = 'soon'; }))).toBe('activation-lifetime');
  });
  it('refuses an unknown, revoked or different key, an edited document and a signature over another type', () => {
    expect(reason(text(), { trust: trustOf(makeActivationKey('other-key-01')) })).toBe('activation-unknown-key');
    expect(reason(text(), { trust: trustOf({ ...key, status: 'revoked' }) })).toBe('activation-revoked-key');
    expect(reason(text(), { trust: trustOf({ ...makeActivationKey(), id: key.id }) })).toBe('activation-bad-signature');
    const doc = JSON.parse(text()); doc.payload.founderUid = 'someone-else';
    expect(reason(JSON.stringify(doc), { founderUid: 'someone-else' })).toBe('activation-bad-signature');
    const bare = JSON.parse(text()); bare.signature = sign(null, Buffer.from(C.canonical(bare.payload)), key.privateKey).toString('base64');
    expect(reason(JSON.stringify(bare))).toBe('activation-bad-signature');
    for (const bad of ['{', '[]', '{}', JSON.stringify({ ...JSON.parse(text()), note: 'x' })]) expect(reason(bad)).toBe('activation-malformed');
    for (const trust of [null, {}, { ...trustOf(key), extra: 1 }, trustOf(key, key)]) expect(reason(text(), { trust })).toBe('trust-malformed');
  });
  it('needs two different security keys, a matching https origin and an approved procedure', () => {
    const cases = [
      [(p) => { p.credentials = p.credentials.slice(0, 1); }, 'activation-credentials'],
      [(p) => { p.credentials[1] = { ...p.credentials[0], label: 'copy' }; }, 'activation-credentials'],
      [(p) => { p.credentials[1].publicKey = p.credentials[0].publicKey; }, 'activation-credentials'],
      [(p) => { p.allowSyncedCredentials = 'no'; }, 'activation-credentials'],
      [(p) => { p.origins = []; }, 'activation-origin'], [(p) => { p.rpId = 'example.com'; }, 'activation-origin'],
      [(p) => { p.rpId = 'example.com'; p.origins = ['http://example.com']; }, 'activation-origin'], [(p) => { p.rpId = 'example.com'; p.origins = ['https://notexample.com']; }, 'activation-origin'],
      [(p) => { p.procedure.holdDays = 13; }, 'activation-procedure'], [(p) => { p.procedure.noticeDays = 0; }, 'activation-procedure'], [(p) => { p.procedure.noticeDays = 15; }, 'activation-procedure'],
      [(p) => { p.procedure.channels = []; }, 'activation-procedure'], [(p) => { p.procedure.channels = ['carrier_pigeon']; }, 'activation-procedure'], [(p) => { p.procedure.sha256 = ''; }, 'activation-procedure'],
      [(p) => { delete p.dataEpoch; }, 'activation-shape'], [(p) => { p.dataEpoch = 0; }, 'activation-shape'], [(p) => { p.extra = 1; }, 'activation-shape'],
    ];
    for (const [change, want] of cases) expect(reason(text(change))).toBe(want);
    expect(reason(text((p) => { p.rpId = 'example.com'; p.origins = ['https://app.example.com']; }))).toBe('ok');
  });
});

describe('deployed source identity', () => {
  const files = { 'index.js': 'a', 'lib/x.js': 'b', 'package-lock.json': '{}' };
  const of = (f) => C.sourceDigest(Object.keys(f), (n) => Buffer.from(f[n]));
  it('changes with any deployed source file and with nothing else', () => {
    const base = of(files);
    for (const changed of [{ ...files, 'index.js': 'z' }, { ...files, 'lib/new.js': '' }, { 'index.js': 'a', 'lib/y.js': 'b', 'package-lock.json': '{}' }, { ...files, 'package-lock.json': '{ }' }]) expect(of(changed)).not.toBe(base);
    expect(of({ ...files, 'index.test.js': 'x', 'node_modules/a/index.js': 'x', '.env.local': 'x', '.runtimeconfig.json': 'x', 'test-fixtures/a.js': 'x', 'README.md': 'x' })).toBe(base);
    expect(of({ ...files, 'index.js': 'a\r\n' })).toBe(of({ ...files, 'index.js': 'a\n' }));
  });
  it('covers every module the function can load', () => {
    const names = []; const walk = (dir) => { for (const e of readdirSync(path.join(__dirname, dir), { withFileTypes: true })) { const n = dir ? `${dir}/${e.name}` : e.name; if (e.isDirectory()) { if (e.name !== 'node_modules') walk(n); } else names.push(n); } }; walk('');
    const seen = new Set(); const without = (gone) => C.sourceDigest(names.filter((n) => n !== gone), (n) => { seen.add(n); return readFileSync(path.join(__dirname, n)); });
    expect(without(null)).toBe(C.deployedSource());
    // Every local module index.js reaches, by following its require calls.
    const reached = new Set(); const follow = (n) => { if (reached.has(n)) return; reached.add(n);
      for (const [, r] of readFileSync(path.join(__dirname, n), 'utf8').matchAll(/(?:require|import)\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        const base = path.posix.join(path.posix.dirname(n), r); const hit = [base, `${base}.js`, `${base}.json`, `${base}/index.js`].find((x) => names.includes(x)); if (hit) follow(hit); } }; follow('index.js');
    expect(reached.size).toBeGreaterThan(30);
    for (const n of reached) expect(seen, n).toContain(n);
  });
});

describe('control record', () => {
  const active = { sha256: 'a'.repeat(64), activation: { dataEpoch: 3 } };
  const open = (o = {}) => { const { changedAt, expiresAt, ...rest } = { changedAt: now - 1000, expiresAt: now + 1000, ...o };
    return { schema: 'parqueen-operator-deletion-control/v1', state: 'open', changeId: 'c', changedAt: stamp(changedAt), changedBy: 'f', expiresAt: expiresAt === null ? null : stamp(expiresAt), activationSha256: active.sha256, dataEpoch: 3, ...rest }; };
  const state = (data, a = active) => C.readControl(snap(data), a, now).state;
  it('is open only for the current activation, inside an hour', () => {
    expect(state(open())).toBe('open');
    expect(state(open({ expiresAt: now }))).toBe('closed');
    expect(state(open({ activationSha256: 'b'.repeat(64) }))).toBe('closed'); expect(state(open({ dataEpoch: 2 }))).toBe('closed'); expect(state(open(), null)).toBe('closed');
  });
  it('is unverifiable when missing, malformed, from the future or open for too long', () => {
    expect(state(null)).toBe('unverifiable'); expect(C.readControl(undefined, active, now).state).toBe('unverifiable');
    for (const bad of [{}, { state: 'open' }, open({ schema: 'x' }), open({ state: 'enabled' }), open({ extra: 1 }), open({ expiresAt: null }), open({ changedAt: now + 120000, expiresAt: now + 180000 }),
      open({ changedAt: now - 1000, expiresAt: now + C.WINDOW_MS }), { ...open(), changedAt: 'today' }, { ...open(), state: 'closed' }]) expect(state(bad)).toBe('unverifiable');
  });
  it('is halted by hand with one field, whatever else it says', () => {
    expect(state({ state: 'halted' })).toBe('halted'); expect(state({ halt: true })).toBe('halted'); expect(state({ ...open(), halt: true })).toBe('halted');
  });
});

describe('who started a deletion', () => {
  const fence = (o = {}, f = {}) => ({ decision: 'delete', ownerAuthorization: { uid: 'u1', authTime: now / 1000 - 60, acceptedAt: stamp(now), ...o }, ...f });
  const job = { startedAt: stamp(now) };
  it('is the owner only with the owner’s own, fresh, complete authorization', () => {
    expect(ownerAuthorized('u1', fence(), job)).toBe(true);
    for (const [f, j] of [[null, job], [fence(), null], [{ decision: 'delete' }, job], [{ decision: 'delete', source: 'deleteAccount' }, job], [{ ...fence(), decision: 'keep' }, job], [fence({ uid: 'u2' }), job],
      [fence({ authTime: now / 1000 - 661 }), job], [fence({ authTime: now / 1000 + 61 }), job], [fence({ authTime: undefined }), job], [fence({ authTime: String(now / 1000) }), job], [fence({ acceptedAt: null }), job],
      [fence(), { startedAt: stamp(now + 1) }], [fence(), {}], [{ decision: 'delete', operatorAuthorization: { requestId: 'r', acceptedAt: stamp(now) } }, job]]) {
      expect(ownerAuthorized('u1', f, j)).toBe(false);
    }
  });
});
