// Founder evidence renewals: the document, the append-only history and its mirrors, the maker and signer,
// the founder's controller, and key recovery. Disposable repositories and ephemeral keys only.
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as P from './functions-deploy-policy.mjs';
import * as V from './provenance-renewal.mjs';
import * as K from './provenance-key-recovery.mjs';
import { ARTIFACT_SIZE, EVIDENCE_REF_PREFIX, SUITE_PATH, RUNNER_PATH, TRUST_ANCHOR_SCHEMA, REPOSITORY, canonicalize, verifyFounderEvidence, loadTrustAnchor } from './provenance-evidence.mjs';
import { RENEWAL, createWorkflow, physical } from './founder-workflow-core.mjs';
import { POLICY, parse, publication, renewalPorts } from './founder-renewal.mjs';
import { addRenewal, buildCanonical, g, makeAnchor, makeKey, mergePr, readRepo, tmp, initRepo, commit, writeFiles, addEvidence } from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 });
const DAY = 86400000;
const key = makeKey('sim-primary-01'); const standby = makeKey('sim-standby-01');
const both = makeAnchor(key, standby);
const revoked = makeAnchor({ ...key, status: 'revoked' }, standby);
const t0 = Date.now() - 40 * DAY;
const iso = ms => new Date(ms).toISOString();
const reasonOf = (fn) => { try { fn(); } catch (e) { return e.reason || e.message; } return 'accepted'; };
const reasonOfAsync = async (p) => { try { await p; } catch (e) { return e.reason || e.message; } return 'accepted'; };
const git = dir => V.gitReader(dir);
const headOf = (repo, n = 10) => repo.prs[n].head;
const build = () => buildCanonical({ key, now: t0 });
const signRaw = (payload, k) => JSON.stringify({ schema: V.RENEWAL_SCHEMA, keyId: payload.signingKeyId, payload, signature: sign(null, V.signedRenewalBytes(payload), k.privateKey).toString('base64') });

// One repository with two good renewals of the source PR; tests work on copies of what was read from it.
let repo, one, two, good, facts;
beforeAll(() => {
  repo = build();
  one = addRenewal(repo, 10, { key, now: t0 + 6 * DAY, anchor: both });
  two = addRenewal(repo, 10, { key: standby, now: t0 + 18 * DAY, anchor: both });
  good = V.readHistory(git(repo.canonical), headOf(repo));
  facts = { ...two.facts, trustAnchor: both };
}, 120000);
const at = (now, over = {}) => ({ ...facts, now, ...over });
const copy = () => structuredClone(good);
// Replaces link n by a re-signed, altered payload. The commit ids stay: only the content is wrong.
function altered(n, mutate, k = n === 1 ? key : standby) {
  const h = copy(); const payload = JSON.parse(h.links[n].text).payload;
  mutate(payload); h.links[n].text = signRaw(payload, k);
  return h;
}

describe('renewal: accepted history', () => {
  it('accepts the original alone, then each newest link, and reports exactly what was accepted', () => {
    const only = { ...copy(), links: copy().links.slice(0, 1), mirrors: good.mirrors.slice(0, 1) };
    expect(V.verifyHistory(only, at(t0 + DAY))).toMatchObject({ ok: true, sequence: 0, commit: good.links[0].commit, keyId: key.id });
    const verdict = V.verifyHistory(copy(), at(t0 + 20 * DAY));
    expect(verdict).toMatchObject({ ok: true, sequence: 2, commit: two.commit, keyId: standby.id, evidenceClass: V.RENEWAL_CLASS,
      documentSha256: createHash('sha256').update(two.text).digest('hex'), originalCommit: good.links[0].commit, expiresAt: Date.parse(two.payload.expiresAt) });
  });
  it('past validity never authorizes: with every signature good, an expired newest link refuses', () => {
    expect(reasonOf(() => V.verifyHistory(copy(), at(Date.parse(two.payload.expiresAt) - 1)))).toBe('accepted');
    expect(reasonOf(() => V.verifyHistory(copy(), at(Date.parse(two.payload.expiresAt))))).toBe('evidence-expired');
    const only = { ...copy(), links: copy().links.slice(0, 1), mirrors: good.mirrors.slice(0, 1) };
    expect(reasonOf(() => V.verifyHistory(only, at(t0 + 20 * DAY)))).toBe('founder-evidence');
    expect(Object.keys(V).filter(k => /histor/i.test(k)).sort()).toEqual(['readHistory', 'trustHistoryProblems', 'verifyHistory']);
  });
  it('the merge verifier refuses a renewal, and a renewal slot refuses original evidence', () => {
    const v1 = { head: facts.head, tree: facts.tree, base: facts.base, criticalPaths: facts.criticalPaths, runnerSha256: facts.runnerSha256, suiteSha256: facts.suiteSha256, trustAnchor: both, now: new Date(t0 + 20 * DAY) };
    expect(verifyFounderEvidence(two.text, v1).ok).toBe(false);
    const h = copy(); h.links[1].text = h.links[0].text;
    expect(reasonOf(() => V.verifyHistory(h, at(t0 + 20 * DAY)))).toBe('renewal-malformed');
    // The signed bytes differ too: a renewal signature never verifies as original evidence.
    expect(V.signedRenewalBytes(two.payload).toString('utf8').startsWith(`${V.RENEWAL_SCHEMA}\n`)).toBe(true);
    expect(V.signedRenewalBytes(two.payload).equals(Buffer.from(canonicalize(two.payload)))).toBe(false);
  });
});

describe('renewal: mirrors and history are mandatory (IR-A1)', () => {
  const now = t0 + 20 * DAY;
  it('refuses a missing, extra, reordered or different mirror', () => {
    for (const [mirrors, want] of [[[], 'mirror-missing'], [good.mirrors.slice(0, 2), 'mirror-missing'], [[...good.mirrors, good.mirrors[0]], 'mirror-missing'],
      [[good.mirrors[0], good.mirrors[2], good.mirrors[1]], 'mirror-mismatch'], [[good.mirrors[0], good.mirrors[1], 'f'.repeat(40)], 'mirror-mismatch']]) {
      expect(reasonOf(() => V.verifyHistory({ ...copy(), mirrors }, at(now)))).toBe(want);
    }
  });
  it('refuses a deleted newest link while its mirror remains, and any gap in either namespace', () => {
    const work = build(); const h = headOf(work);
    addRenewal(work, 10, { key, now: t0 + 6 * DAY }); addRenewal(work, 10, { key, now: t0 + 8 * DAY });
    const refs = n => [`${V.RENEWAL_REF_PREFIX}${h}/${n}`, `${V.MIRROR_TAG_PREFIX}${h}/${n}`];
    const read = () => V.verifyHistory(V.readHistory(git(work.canonical), h), { ...facts, trustAnchor: makeAnchor(key), head: h, tree: work.prs[10].tree });
    const oid = ref => g(work.canonical, ['rev-parse', ref]).trim();
    const saved = [1, 2].flatMap(refs).map(r => [r, oid(r)]);
    const restore = () => { for (const [r, o] of saved) g(work.canonical, ['update-ref', r, o]); };
    g(work.canonical, ['update-ref', '-d', refs(2)[0]]); expect(reasonOf(read)).toBe('mirror-missing'); restore();
    g(work.canonical, ['update-ref', '-d', refs(1)[0]]); expect(reasonOf(read)).toBe('renewal-gap'); restore();
    g(work.canonical, ['update-ref', '-d', refs(1)[1]]); expect(reasonOf(read)).toBe('mirror-gap'); restore();
    g(work.canonical, ['update-ref', `${V.MIRROR_TAG_PREFIX}${h}/latest`, oid(refs(1)[0])]); expect(reasonOf(read)).toBe('history-ref-name');
    g(work.canonical, ['update-ref', '-d', `${V.MIRROR_TAG_PREFIX}${h}/latest`]);
    g(work.canonical, ['update-ref', `${V.RENEWAL_REF_PREFIX}${h}/03`, oid(refs(1)[0])]); expect(reasonOf(read)).toBe('history-ref-name');
    g(work.canonical, ['update-ref', '-d', `${V.RENEWAL_REF_PREFIX}${h}/03`]);
    // An annotated tag or a blob is not a mirror, and the original must exist.
    g(work.canonical, ['tag', '-f', '-a', '-m', 'x', `provenance/${h}/2`, refs(2)[0]]); expect(reasonOf(read)).toBe('history-object-type'); restore();
    g(work.canonical, ['update-ref', '-d', `${EVIDENCE_REF_PREFIX}${h}`]); expect(reasonOf(read)).toBe('evidence-missing');
  }, 60000);
  it('refuses a link whose commit holds anything but the one document', () => {
    const work = build(); const h = headOf(work); const r = addRenewal(work, 10, { key, now: t0 + 6 * DAY });
    const blob = g(work.canonical, ['hash-object', '-w', '--stdin'], { input: 'x' }).trim(); const listing = g(work.canonical, ['ls-tree', r.commit]).trim();
    const tree = g(work.canonical, ['mktree'], { input: `${listing}\n100644 blob ${blob}\tnotes.txt\n` }).trim();
    g(work.canonical, ['update-ref', `${V.RENEWAL_REF_PREFIX}${h}/1`, g(work.canonical, ['commit-tree', tree, '-m', 'x']).trim()]);
    expect(reasonOf(() => V.readHistory(git(work.canonical), h))).toBe('renewal-unexpected-tree');
  }, 60000);
});

describe('renewal: every link is bound to the one before it', () => {
  const now = t0 + 20 * DAY;
  const refused = (h, n = now) => reasonOf(() => V.verifyHistory(h, at(n)));
  it('refuses a missing, extra or altered field, unsigned changes and duplicate keys', () => {
    for (const field of Object.keys(two.payload)) {
      expect(refused(altered(2, (p) => { delete p[field]; }))).toMatch(/^renewal-(malformed)$/);
      const h = copy(); const doc = JSON.parse(h.links[2].text);
      doc.payload[field] = typeof doc.payload[field] === 'number' ? doc.payload[field] + 1 : typeof doc.payload[field] === 'string' ? `${doc.payload[field]}x` : { ...doc.payload[field], x: 1 };
      h.links[2].text = JSON.stringify(doc); expect(refused(h)).not.toBe('accepted');
    }
    expect(refused(altered(2, (p) => { p.extra = 1; }))).toBe('renewal-malformed');
    const h = copy(); h.links[2].text = h.links[2].text.replace('{"schema"', '{"schema":"x","schema"'); expect(refused(h)).toBe('renewal-malformed');
  });
  it('refuses the wrong sequence, parent, previous document, original or identity', () => {
    expect(refused(altered(2, (p) => { p.sequence = 3; }))).toBe('renewal-sequence');
    const h = copy(); h.links[2].parents = [good.links[0].commit]; expect(refused(h)).toBe('renewal-parent');
    const two2 = copy(); two2.links[2].parents = [good.links[1].commit, good.links[0].commit]; expect(refused(two2)).toBe('renewal-parent');
    expect(refused(altered(2, (p) => { p.previous.documentSha256 = 'a'.repeat(64); }))).toBe('renewal-previous');
    expect(refused(altered(2, (p) => { p.previous = { commit: p.original.commit, documentSha256: p.original.documentSha256 }; }))).toBe('renewal-previous');
    expect(refused(altered(2, (p) => { p.original.attestationId = 'sim-other-attestation'; }))).toBe('renewal-original');
    for (const [f, v] of [['pr', 11], ['head', 'a'.repeat(40)], ['base', 'a'.repeat(40)], ['tree', 'a'.repeat(40)], ['mergeCommit', 'a'.repeat(40)], ['criticalPaths', ['functions/other.js']]]) {
      expect(refused(altered(2, (p) => { p[f] = v; }))).toBe('renewal-identity');
    }
    expect(refused(altered(2, (p) => { p.runner.sha256 = 'a'.repeat(64); }))).toBe('renewal-identity');
    expect(refused(altered(2, (p) => { p.mainAtRenewal = 'a'.repeat(40); }))).toBe('renewal-main');
    expect(refused(altered(2, (p) => { p.attestationId = one.payload.attestationId; }))).toBe('renewal-attestation-reused');
    expect(refused(altered(2, (p) => { p.tests.passed = 10; }))).toBe('renewal-tests');
    expect(refused(altered(2, (p) => { p.artifact.size = ARTIFACT_SIZE + 1; }))).toBe('renewal-artifact');
  });
  it('refuses an unknown or revoked key, a key id the payload does not sign, and another key\'s signature', () => {
    const other = makeKey('sim-unknown-01');
    expect(refused(altered(2, (p) => { p.signingKeyId = other.id; }, other))).toBe('renewal-unknown-key');
    expect(refused(altered(2, p => p, other))).toBe('renewal-bad-signature');
    const h = copy(); const doc = JSON.parse(h.links[2].text); doc.keyId = key.id; h.links[2].text = JSON.stringify(doc); expect(refused(h)).toBe('renewal-key-mismatch');
    // Revocation is judged today, whatever the document's own date: it ends every history the key signed.
    expect(reasonOf(() => V.verifyHistory(copy(), at(now, { trustAnchor: revoked })))).toBe('founder-evidence');
    expect(reasonOf(() => V.verifyHistory(copy(), at(now, { trustAnchor: makeAnchor(key, { ...standby, status: 'revoked' }) })))).toBe('renewal-revoked-key');
  });
  it('enforces chronology, the 30-day link limit, non-decreasing expiry and the 60-day total (IR-A5)', () => {
    const e1 = Date.parse(one.payload.executedAt); const origin = Date.parse(one.payload.original.executedAt);
    expect(refused(altered(2, (p) => { p.executedAt = iso(e1); }))).toBe('renewal-chronology');
    expect(refused(copy(), Date.parse(two.payload.executedAt) - DAY)).toBe('renewal-chronology');
    expect(refused(altered(2, (p) => { p.expiresAt = iso(Date.parse(p.executedAt) + 30 * DAY + 1); }))).toBe('renewal-lifetime');
    expect(refused(altered(2, (p) => { p.expiresAt = p.executedAt; }))).toBe('renewal-lifetime');
    expect(refused(altered(2, (p) => { p.expiresAt = iso(Date.parse(one.payload.expiresAt) - 1); }))).toBe('renewal-expiry-decreases');
    const late = x => altered(2, (p) => { p.executedAt = iso(origin + 45 * DAY); p.expiresAt = iso(origin + 60 * DAY + x); });
    expect(refused(late(0), origin + 46 * DAY)).toBe('accepted');
    expect(refused(late(1), origin + 46 * DAY)).toBe('renewal-too-old');
    expect(refused(late(0), origin + 60 * DAY)).toBe('evidence-expired');
    expect(V.MAX_RENEWAL_AGE_MS).toBe(60 * DAY);
  });
  it('needs a written reason of one plain line, without an address', () => {
    for (const bad of ['', 'too short', 'x'.repeat(301), 'Two lines are not\na single written reason.', 'Contact someone@example.invalid about it', ' leading space is not a clean reason']) {
      expect(V.validReason(bad)).toBe(false); expect(refused(altered(2, (p) => { p.reason = bad; }))).toBe('renewal-reason');
    }
  });
  it('refuses a withdrawn head or attestation, the original included, and a missing withdrawal list', () => {
    const list = (...entries) => V.loadWithdrawals(JSON.stringify({ schema: V.WITHDRAWALS_SCHEMA, repository: REPOSITORY,
      entries: entries.map(([kind, value]) => ({ kind, value, reason: 'Defect found after review in rehearsal.', withdrawnAt: iso(t0) })) }));
    const first = { ...copy(), links: copy().links.slice(0, 1), mirrors: good.mirrors.slice(0, 1) };
    expect(reasonOf(() => V.verifyHistory(first, at(t0 + DAY, { withdrawals: list(['head', facts.head]) })))).toBe('evidence-withdrawn');
    for (const id of [two.payload.original.attestationId, one.payload.attestationId, two.payload.attestationId]) {
      expect(reasonOf(() => V.verifyHistory(copy(), at(now, { withdrawals: list(['attestation', id]) })))).toBe('evidence-withdrawn');
    }
    expect(reasonOf(() => V.verifyHistory(copy(), at(now, { withdrawals: undefined })))).toBe('withdrawals-missing');
    for (const bad of ['', '{}', JSON.stringify({ schema: V.WITHDRAWALS_SCHEMA, repository: REPOSITORY, entries: [{ kind: 'head', value: 'x', reason: 'Defect found after review here.', withdrawnAt: iso(t0) }] })]) {
      expect(reasonOf(() => V.loadWithdrawals(bad))).toBe('withdrawals-malformed');
    }
    expect(V.loadWithdrawals(readRepo(V.WITHDRAWALS_PATH).toString('utf8')).entries).toEqual([]);
  });
});

describe('renewal: what may be renewed', () => {
  const make = (r, n, o = {}) => reasonOf(() => addRenewal(r, n, { key, now: t0 + 6 * DAY, publish: false, ...o }));
  it('renews source and plan pull requests; refuses superseded source, superseded plans and a changed private suite', () => {
    const r = build(); expect(make(r, 10)).toBe('accepted'); expect(make(r, 11)).toBe('accepted');
    mergePr(r, 20, { 'functions/productAccess.js': 'module.exports = { newer: true };\n' }, { key, now: t0 });
    expect(make(r, 10)).toBe('renewal-superseded'); expect(make(r, 11)).toBe('accepted'); expect(make(r, 20)).toBe('accepted');
    mergePr(r, 21, { [`${P.PLAN_DIR}operation-a.json`]: '{}\n' }, { key, now: t0 }); expect(make(r, 11)).toBe('renewal-superseded');
    mergePr(r, 22, { [SUITE_PATH]: '// another suite\n' }, { key, now: t0 }); expect(make(r, 12)).toBe('renewal-runner-superseded');
    for (const p of V.SUPERSEDABLE_PREFIXES) expect([`${P.FUNCTIONS_SOURCE}/`, P.PLAN_DIR]).toContain(p);
  }, 60000);
  it('refuses a squash merge, an unmerged head, a change with no critical path and a merge that hides edits', () => {
    const r = build();
    mergePr(r, 20, { 'scripts/ci/x.json': '1\n' }, { key, now: t0, how: 'squash' }); expect(make(r, 20)).toBe('renewal-merge-identity');
    r.prs[21] = { ...r.prs[10], merge: r.prs[20].head }; expect(make(r, 21)).toBe('renewal-not-merged');
    r.prs[22] = { ...r.prs[10], merge: r.prs[11].merge }; expect(make(r, 22)).toBe('renewal-merge-identity');
    mergePr(r, 23, { 'docs/only.md': 'text\n' }, { key, now: t0 }); expect(make(r, 23)).toBe('renewal-not-critical');
  }, 60000);
  it('the maker caps the lifetime at 60 days from the original run, then refuses', () => {
    const r = build(); const origin = t0 - 3600000; let last;
    for (const d of [10, 20, 30, 40, 50]) last = addRenewal(r, 10, { key, now: t0 + d * DAY });
    expect(last.payload.expiresAt).toBe(iso(origin + 60 * DAY));
    expect(make(r, 10, { now: origin + 60 * DAY })).toBe('renewal-too-old');
    expect(reasonOf(() => V.verifyHistory(V.readHistory(git(r.canonical), headOf(r)), { ...last.facts, now: t0 + 55 * DAY }))).toBe('accepted');
  }, 60000);
});

describe('renewal: one-way trust files', () => {
  const anchor = keys => JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY, founderIdentity: 'parqueen-founder', keys: keys.map(k => ({ id: k.id, publicKey: k.pem, status: k.status })) });
  const empty = readRepo(V.WITHDRAWALS_PATH).toString('utf8');
  const entry = JSON.stringify({ ...JSON.parse(empty), entries: [{ kind: 'head', value: 'a'.repeat(40), reason: 'Defect found after review in rehearsal.', withdrawnAt: iso(t0) }] });
  const off = { ...key, status: 'revoked' };
  it('accepts enrolment, revocation and withdrawal; refuses taking any of them back', () => {
    const p = (anchors, withdrawals = [empty]) => V.trustHistoryProblems({ anchors, withdrawals }).join('; ');
    expect(p([anchor([key]), anchor([key, standby]), anchor([off, standby])], [empty, entry])).toBe('');
    expect(p([anchor([off, standby]), anchor([key, standby])])).toMatch(/made active again/);
    expect(p([anchor([key, standby]), anchor([standby])])).toMatch(/removed instead of revoked/);
    expect(p([anchor([key]), anchor([{ ...standby, id: key.id }])])).toMatch(/changed its public key/);
    expect(p([anchor([key, { ...key, id: 'sim-second-id' }])])).toMatch(/two ids/);
    expect(p([anchor([key])], [entry, empty])).toMatch(/was removed/);
    expect(p([], [])).toMatch(/no history/); expect(p([anchor([key]), null])).toMatch(/unreadable/); expect(p([anchor([key])], [entry, null])).toMatch(/unreadable/);
  });
  it('holds for this repository\'s own trust anchor', () => {
    const now = readRepo(P.TRUST_ANCHOR_PATH).toString('utf8');
    expect(V.trustHistoryProblems({ anchors: [now], withdrawals: [empty] })).toEqual([]);
  });
});

describe('renewal: the signer', () => {
  // A trusted checkout of a canonical repository, whose main holds this branch's own modules.
  function checkout() {
    const canonical = buildCanonical({ key, now: Date.now() - 6 * DAY, extra: { ...Object.fromEntries([...POLICY, 'scripts/ci/private-provenance-report.mjs', 'package.json', 'package-lock.json'].map(f => [f, readRepo(f)])), [P.TRUST_ANCHOR_PATH]: K.enrollKey(anchorText(key), { id: standby.id, publicKey: standby.pem }) } });
    const root = join(tmp('pqrn-trusted-'), 'trusted'); g(tmp(), ['clone', '-q', '-c', 'core.autocrlf=false', canonical.canonical, root]);
    fetchHistory(root);
    const keyFile = join(tmp('pqrn-key-'), 'key.pem'); writeFileSync(keyFile, key.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    return { ...canonical, root, keyFile, out: join(tmp('pqrn-out-'), 'signed.json') };
  }
  const anchorText = k => JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY, founderIdentity: 'parqueen-founder', keys: [{ id: k.id, publicKey: k.pem, status: 'active' }] });
  const fetchHistory = root => g(root, ['fetch', '-q', '--no-tags', 'origin', '+refs/parqueen-provenance/*:refs/parqueen-provenance/*', '+refs/tags/provenance/*:refs/tags/provenance/*', '+refs/pull/*:refs/pull/*']);
  const flags = (c, over = {}) => Object.entries({ pr: 10, head: c.prs[10].head, base: c.prs[10].base, merge: c.prs[10].merge, main: c.main, out: c.out, 'key-id': key.id,
    reason: 'Rollout window moved past the first expiry.', 'executed-at': iso(Date.now() - 1000), ...V.testFlags, ...over }).flatMap(([k, v]) => [`--${k}`, String(v)]);
  let c; beforeAll(() => { c = checkout(); }, 60000);
  const run = (over, env = {}, cwd = c.root) => V.signCommand(flags(c, over), { cwd, env: { PARQUEEN_PROVENANCE_SIGNING_KEY: c.keyFile, ...env }, log: () => {} });

  it('refuses CI, invented results, foreign paths, a key inside the checkout, a wrong key and a wrong main, writing nothing', async () => {
    const seen = {};
    seen.ci = await reasonOfAsync(run({}, { GITHUB_ACTIONS: 'true' }));
    seen.tests = await reasonOfAsync(run({ passed: 10 }));
    seen.out = await reasonOfAsync(run({ out: join(c.root, 'signed.json') }));
    writeFileSync(join(c.root, 'k.pem'), readFileSync(c.keyFile)); seen.inside = await reasonOfAsync(run({}, { PARQUEEN_PROVENANCE_SIGNING_KEY: join(c.root, 'k.pem') }));
    seen.none = await reasonOfAsync(run({}, { PARQUEEN_PROVENANCE_SIGNING_KEY: '' }));
    seen.main = await reasonOfAsync(run({ main: c.prs[10].merge }));
    seen.wrongKey = await reasonOfAsync(run({ 'key-id': standby.id }));
    seen.revokedId = await reasonOfAsync(run({ 'key-id': 'sim-nobody-01' }));
    seen.reason = await reasonOfAsync(run({ reason: 'short' }));
    expect(seen).toEqual({ ci: 'sign-local-only', tests: 'sign-tests', out: 'sign-path', inside: 'sign-key', none: 'sign-key', main: 'sign-main', wrongKey: 'renewal-bad-signature', revokedId: 'sign-key', reason: 'renewal-reason' });
    expect(existsSync(c.out)).toBe(false);
  }, 60000);
  it('refuses to run when its own bytes are not main\'s, and clears the key variable first', async () => {
    const other = checkout(); g(other.root, ['config', 'user.email', 'fixture@example.invalid']);
    writeFiles(other.root, { 'scripts/ci/provenance-renewal.mjs': '// not this module\n' }); const sha = commit(other.root, 'changed module'); g(other.root, ['update-ref', 'refs/remotes/origin/main', sha]);
    const env = { PARQUEEN_PROVENANCE_SIGNING_KEY: other.keyFile };
    expect(await reasonOfAsync(V.signCommand(flags(other, { main: sha }), { cwd: other.root, env, log: () => {} }))).toBe('sign-untrusted');
    expect(env.PARQUEEN_PROVENANCE_SIGNING_KEY).toBeUndefined();
  }, 60000);

  it('runs the whole founder procedure on synthetic inputs: prepare, validate, confirm, sign, verify, create-only publication', async () => {
    const p = checkout(); const { root } = p; const parent = physical(tmp('pqrn-sessions-'));
    const candidate = join(tmp('pqrn-candidate-'), 'candidate'); g(root, ['worktree', 'add', '-q', '--detach', candidate, p.prs[10].head]);
    // Locked dependencies stand-in, ignored exactly as in the real repository.
    writeFileSync(join(g(root, ['rev-parse', '--git-common-dir']).trim() === '.git' ? join(root, '.git') : root, 'info', 'exclude'), 'node_modules/\n');
    writeFiles(candidate, { 'node_modules/vitest/package.json': '{}', 'node_modules/vitest/vitest.mjs': '//\n' });
    const successor = join(tmp('pqrn-artifact-'), 'successor.bin'); writeFileSync(successor, 'synthetic');
    const origin = p.canonical;
    const matching = (prefix) => g(origin, ['for-each-ref', '--format=%(objectname) %(refname)']).split('\n').filter(l => l.split(' ')[1]?.startsWith(`refs/${prefix}`)).map(l => ({ ref: l.split(' ')[1], object: { sha: l.split(' ')[0] } }));
    let merged = true;
    const github = (e) => {
      if (e.endsWith('/git/ref/heads/main')) return { object: { sha: g(origin, ['rev-parse', 'refs/heads/main']).trim() } };
      if (e.includes('/git/matching-refs/')) return matching(e.split('/git/matching-refs/')[1]);
      return { merged, state: merged ? 'closed' : 'open', base: { ref: 'main', sha: p.prs[10].base, repo: { full_name: REPOSITORY } }, head: { sha: p.prs[10].head }, merge_commit_sha: p.prs[10].merge };
    };
    const prompts = []; const answers = [];
    const real = renewalPorts({ root, github, assertSuccessor: () => {} });
    const workflow = createWorkflow({ ...real, prompt: async (text) => { prompts.push(text); return answers.shift(); },
      // Only the private suite is replaced: its genuine input is the founder's. Signing runs for real.
      run: (kind, inputs, dir, options) => {
        if (kind !== 'validate') return real.run(kind, inputs, dir, options);
        mkdirSync(join(dir, 'report')); writeFileSync(join(dir, 'output.log'), 'synthetic private run\n');
        writeFileSync(join(dir, 'report', 'vitest.json'), JSON.stringify({ success: true, numTotalTests: 11, numPassedTests: 11, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
          testResults: [{ name: join(inputs.candidate, SUITE_PATH), status: 'passed', assertionResults: Array.from({ length: 11 }, () => ({ status: 'passed' })) }] }));
        const time = iso(Date.now()); return { exitCode: 0, signal: null, error: null, startedAt: time, completedAt: time, elapsedMs: 0 };
      } }, RENEWAL);
    const request = { pr: 10, head: p.prs[10].head, main: p.main, candidate: physical(candidate), successor: physical(successor), keyId: key.id, reason: 'Rollout window moved past the first expiry.' };

    merged = false; expect(await reasonOfAsync(workflow.prepare(request, parent))).toBe('MERGED_PULL_REQUEST_REQUIRED'); merged = true;
    const { session } = await workflow.prepare(request, parent);
    const v = await workflow.validate(session); expect(v.status).toBe('VALIDATED'); expect(prompts).toEqual([]);
    answers.push('SIGN PR10'); expect(await reasonOfAsync(workflow.sign(session, v.attempt))).toBe('SIGNING_NOT_AUTHORIZED_NO_KEY_REQUESTED');
    expect(prompts).toHaveLength(1); expect(prompts[0]).toContain('type RENEW PR10');
    // The signer refuses in CI (tested above); this is the founder's own computer.
    const ci = Object.fromEntries(['CI', 'GITHUB_ACTIONS'].map(k => [k, process.env[k]]));
    let signed;
    try {
      for (const k of Object.keys(ci)) delete process.env[k];
      answers.push('RENEW PR10', p.keyFile);
      signed = await workflow.sign(session, v.attempt);
    } finally { for (const [k, value] of Object.entries(ci)) if (value === undefined) delete process.env[k]; else process.env[k] = value; }
    expect(signed).toMatchObject({ status: 'VERIFIED', verdict: { sequence: 1, evidenceClass: V.RENEWAL_CLASS } });
    for (const f of readdirSync(session, { recursive: true, withFileTypes: true }).filter(x => x.isFile())) expect(readFileSync(join(f.parentPath, f.name), 'utf8')).not.toContain('PRIVATE KEY');
    expect(matching('parqueen-provenance/renewals')).toEqual([]);

    // Nothing is published until the founder runs the printed push. It creates, and can never move, a ref.
    const { inputs } = JSON.parse(readFileSync(join(session, 'manifest.json'), 'utf8'));
    const pub = publication(root, inputs, readFileSync(signed.artifact));
    expect(publication(root, inputs, readFileSync(signed.artifact)).commit).toBe(pub.commit);
    const push = args => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    const originalBefore = matching('parqueen-provenance/evidence');
    expect(push(pub.args).status).toBe(0);
    const accepted = V.verifyHistory(V.readHistory(git(origin), p.prs[10].head), { ...(await factsFor(root, p)), now: Date.now() });
    expect(accepted).toMatchObject({ sequence: 1, commit: pub.commit });
    const forged = V.commitDocument(root, { text: 'other', file: V.RENEWAL_FILE, parent: inputs.previous, at: iso(t0) });
    const second = push(V.publicationArgs('origin', { head: inputs.head, sequence: 1, commit: forged }));
    expect(second.status).not.toBe(0); expect(second.stderr).toMatch(/stale info|rejected/);
    expect(matching('parqueen-provenance/renewals')).toEqual([{ ref: `${V.RENEWAL_REF_PREFIX}${inputs.head}/1`, object: { sha: pub.commit } }]);
    expect(matching('parqueen-provenance/evidence')).toEqual(originalBefore);
    // The history on GitHub moved on: the finished session cannot sign again, and a new one must fetch first.
    expect(await reasonOfAsync(workflow.prepare({ ...request, reason: 'A second renewal of the same head.' }, parent))).toBe('FETCH_THE_PUBLISHED_HISTORY_FIRST');
  }, 120000);
  async function factsFor(root, p) {
    const guard = await import('./provenance-change-guard.mjs');
    return V.renewalFacts(root, { pr: 10, head: p.prs[10].head, base: p.prs[10].base, merge: p.prs[10].merge, main: p.main, guard, now: Date.now() });
  }
  it('takes only the exact arguments of each phase', () => {
    expect(parse(['status', '--session', 'x'])).toEqual({ command: 'status', flags: { session: 'x' } });
    for (const bad of [[], ['publish', '--session', 'x'], ['status'], ['status', '--session', 'x', '--force', 'y'], ['sign', '--session', 'x'], ['constructor']]) expect(() => parse(bad)).toThrow('INVALID_ARGUMENTS');
  });
});

describe('key recovery without the affected key (IR-A4): the unchanged merge guard, isolated repositories', () => {
  const guard = fileURLToPath(new URL('./provenance-change-guard.mjs', import.meta.url));
  const anchorOf = (...ks) => `${JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY, founderIdentity: 'parqueen-founder', keys: ks.map(k => ({ id: k.id, publicKey: k.pem, status: k.status })) }, null, 2)}\n`;
  // The guard runs from the base checkout, as pull_request_target runs it.
  function repository(anchorText) {
    const dir = initRepo(join(tmp('pqrn-guard-'), 'r')); mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
    for (const f of ['provenance-change-guard.mjs', 'provenance-evidence.mjs', 'private-provenance-suite.mjs']) cpSync(join(guard, '..', f), join(dir, 'scripts/ci', f));
    writeFiles(dir, { [P.TRUST_ANCHOR_PATH]: anchorText, [SUITE_PATH]: '// suite\n', 'functions/a.js': '1\n' }); commit(dir, 'base'); return dir;
  }
  function pull(dir, n, files, signer) {
    const base = g(dir, ['rev-parse', 'main']).trim(); g(dir, ['checkout', '-q', '-b', `p${n}`]); writeFiles(dir, files); const head = commit(dir, `p${n}`); g(dir, ['checkout', '-q', 'main']);
    const sha = f => createHash('sha256').update(g(dir, ['cat-file', 'blob', `${head}:${f}`], { encoding: 'buffer' })).digest('hex');
    if (signer) addEvidence(dir, { head, base, tree: g(dir, ['rev-parse', `${head}^{tree}`]).trim(), critical: Object.keys(files), runnerSha256: sha(RUNNER_PATH), suiteSha256: sha(SUITE_PATH), key: signer, now: Date.now() });
    const env = { ...process.env, PR_BASE_SHA: base, PR_HEAD_SHA: head, GITHUB_EVENT_NAME: 'pull_request_target' };
    for (const k of ['PR_NUMBER', 'GITHUB_TOKEN', 'GH_TOKEN', 'PARQUEEN_PROVENANCE_SIGNING_KEY']) delete env[k];
    const r = spawnSync(process.execPath, [join(dir, 'scripts/ci/provenance-change-guard.mjs')], { cwd: dir, encoding: 'utf8', env });
    return { ok: r.status === 0, text: `${r.stdout}${r.stderr}`, merge: () => g(dir, ['merge', '-q', '--no-ff', '-m', `Merge ${n}`, `p${n}`]) };
  }
  it('without a standby key, a lost only key cannot be revoked or replaced: the gap this closes', () => {
    const dir = repository(anchorOf(key));
    expect(pull(dir, 1, { [P.TRUST_ANCHOR_PATH]: anchorOf({ ...key, status: 'revoked' }, standby) }, standby).ok).toBe(false);
    expect(() => K.revokeKey(anchorOf(key), { id: key.id })).toThrow('LAST_ACTIVE_KEY');
    expect(V.recoveryProblems(makeAnchor(key))).toHaveLength(1); expect(V.recoveryProblems(both)).toEqual([]);
  }, 60000);
  it('enrols a standby, then revokes the stolen key with the standby alone; the stolen key is dead everywhere', () => {
    const start = anchorOf(key); const dir = repository(start);
    const enrolled = K.enrollKey(start, { id: standby.id, publicKey: standby.pem });
    const enrol = pull(dir, 1, { [P.TRUST_ANCHOR_PATH]: enrolled }, key); expect(enrol.text).not.toMatch(/PRIVATE KEY/); expect(enrol.ok).toBe(true); enrol.merge();
    expect(K.anchorChangeProblems(start, enrolled, key.id)).toEqual([]);

    const after = K.revokeKey(enrolled, { id: key.id });
    const revoke = pull(dir, 2, { [P.TRUST_ANCHOR_PATH]: after }, standby); expect(revoke.ok).toBe(true); revoke.merge();
    expect(K.anchorChangeProblems(enrolled, after, standby.id)).toEqual([expect.stringMatching(/^follow-up needed/)]);
    expect(K.anchorChangeProblems(enrolled, after, key.id).join()).toMatch(/signs its own revocation/);

    expect(pull(dir, 3, { 'functions/a.js': '2\n' }, key).ok).toBe(false);
    expect(pull(dir, 4, { 'functions/a.js': '3\n' }, standby).ok).toBe(true);
    // Reactivating it would need a signature by an active key, and still ends every deployment.
    expect(V.trustHistoryProblems({ anchors: V.fileVersions(git(dir), 'main', P.TRUST_ANCHOR_PATH), withdrawals: [readRepo(V.WITHDRAWALS_PATH).toString('utf8')] })).toEqual([]);
    // Evidence and renewals the stolen key signed stop working, even where another key renewed them.
    expect(reasonOf(() => V.verifyHistory(copy(), at(t0 + 20 * DAY, { trustAnchor: loadTrustAnchor(after) })))).toBe('founder-evidence');
    // A new standby restores recoverability.
    const next = makeKey('sim-standby-02'); const again = K.enrollKey(after, { id: next.id, publicKey: next.pem });
    expect(pull(dir, 5, { [P.TRUST_ANCHOR_PATH]: again }, standby).ok).toBe(true); expect(K.anchorChangeProblems(after, again, standby.id)).toEqual([]);
  }, 60000);
  it('a lost but not stolen key: the standby renews what the lost key signed, without revoking it first', () => {
    const r = buildCanonical({ key, now: t0 });
    const n = addRenewal(r, 10, { key: standby, anchor: both, now: t0 + 20 * DAY });
    expect(V.verifyHistory(V.readHistory(git(r.canonical), headOf(r)), { ...n.facts, trustAnchor: both, now: t0 + 21 * DAY })).toMatchObject({ sequence: 1, keyId: standby.id });
  }, 60000);
  it('refuses a private key, another key type, a reused key or id, and a key that already deploys', () => {
    const deployAnchor = JSON.stringify({ keys: [{ id: key.deploy.id, publicKey: key.deploy.pem }] });
    const enrol = o => () => K.enrollKey(anchorOf(key), { id: 'sim-standby-09', publicKey: standby.pem, otherAnchorTexts: [deployAnchor], ...o });
    expect(enrol({})).not.toThrow();
    expect(enrol({ publicKey: standby.privateKey.export({ type: 'pkcs8', format: 'pem' }) })).toThrow('PRIVATE_KEY_GIVEN');
    expect(enrol({ publicKey: 'nonsense' })).toThrow('PUBLIC_KEY');
    for (const o of [{ id: key.id }, { publicKey: key.pem }, { publicKey: key.deploy.pem }]) expect(enrol(o)).toThrow('KEY_ALREADY_USED');
    expect(() => K.revokeKey(anchorOf(key, standby), { id: 'nobody' })).toThrow('NOT_AN_ACTIVE_KEY');
  });
});

describe('what this change must not touch', () => {
  it('the merge guard, the gate and the original verifier know nothing of renewals', () => {
    for (const f of ['scripts/ci/provenance-change-guard.mjs', 'scripts/ci/provenance-evidence.mjs', '.github/workflows/provenance-change-guard.yml', '.github/workflows/pr-gate.yml']) {
      expect(readRepo(f).toString('utf8')).not.toMatch(/renewal|refs\/tags\/provenance|withdrawal/i);
    }
  });
  it('the runner verifies the bytes of every module that decides evidence', () => {
    for (const f of ['provenance-renewal.mjs', 'provenance-withdrawals.json', 'functions-deploy-evidence.mjs', 'provenance-evidence.mjs']) expect(P.CONTROLLER_FILES).toContain(`scripts/ci/${f}`);
  });
});
