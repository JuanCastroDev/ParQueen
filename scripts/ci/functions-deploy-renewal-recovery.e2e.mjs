// Renewing after expiry, interruptions between signing and publishing, and recovery (IR-A6): the founder's
// controller and the runner's verifier, end to end. Disposable repositories and ephemeral keys only.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as P from './functions-deploy-policy.mjs';
import * as V from './provenance-renewal.mjs';
import * as K from './provenance-key-recovery.mjs';
import { SUITE_PATH, TRUST_ANCHOR_SCHEMA, REPOSITORY } from './provenance-evidence.mjs';
import { RENEWAL, createWorkflow, physical } from './founder-workflow-core.mjs';
import { POLICY, preparePublication, renewalPorts } from './founder-renewal.mjs';
import { addRenewal, buildCanonical, g, makeKey, mergePr, readRepo, tmp, writeFiles } from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 240000, hookTimeout: 240000 });
const DAY = 86400000;
const key = makeKey('sim-primary-01'); const standby = makeKey('sim-standby-01');
const iso = ms => new Date(ms).toISOString();
const reasonOfAsync = async (p) => { try { await p; } catch (e) { return e.reason || e.message; } return 'accepted'; };
const git = dir => V.gitReader(dir);

// A trusted checkout of a canonical repository, whose main holds this branch's own modules.
function checkout(age) {
  const canonical = buildCanonical({ key, now: Date.now() - age, extra: { ...Object.fromEntries([...POLICY, 'scripts/ci/private-provenance-report.mjs', 'package.json', 'package-lock.json'].map(f => [f, readRepo(f)])), [P.TRUST_ANCHOR_PATH]: K.enrollKey(anchorText(key), { id: standby.id, publicKey: standby.pem }) } });
  const root = join(tmp('pqrn-trusted-'), 'trusted'); g(tmp(), ['clone', '-q', '-c', 'core.autocrlf=false', canonical.canonical, root]);
  fetchHistory(root);
  const keyFile = join(tmp('pqrn-key-'), 'key.pem'); writeFileSync(keyFile, key.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { ...canonical, root, keyFile, out: join(tmp('pqrn-out-'), 'signed.json') };
}
const anchorText = k => JSON.stringify({ schema: TRUST_ANCHOR_SCHEMA, repository: REPOSITORY, founderIdentity: 'parqueen-founder', keys: [{ id: k.id, publicKey: k.pem, status: 'active' }] });
const fetchHistory = root => g(root, ['fetch', '-q', '--no-tags', 'origin', '+refs/parqueen-provenance/*:refs/parqueen-provenance/*', '+refs/tags/provenance/*:refs/tags/provenance/*', '+refs/pull/*:refs/pull/*']);
// ── Expiry, interruption and recovery (IR-A6) ──
// The founder's workstation and "GitHub" (a bare repository). Everything is real except the private suite.
const local = async (task) => { // The signer refuses in CI (tested in functions-deploy-renewal.e2e.mjs); this is the founder's own computer.
  const ci = Object.fromEntries(['CI', 'GITHUB_ACTIONS'].map(k => [k, process.env[k]]));
  try { for (const k of Object.keys(ci)) delete process.env[k]; return await task(); } finally { for (const [k, v] of Object.entries(ci)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
function workstation(age, before = () => {}) {
  const p = checkout(age); const { root, canonical: origin } = p; before(p); fetchHistory(root);
  const { head } = p.prs[10]; const parent = physical(tmp('pqrn-sessions-'));
  const candidate = join(tmp('pqrn-candidate-'), 'candidate'); g(root, ['worktree', 'add', '-q', '--detach', candidate, head]);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'node_modules/\n');
  writeFiles(candidate, { 'node_modules/vitest/package.json': '{}', 'node_modules/vitest/vitest.mjs': '//\n' });
  const successor = join(tmp('pqrn-artifact-'), 'successor.bin'); writeFileSync(successor, 'synthetic');
  const refs = () => Object.fromEntries(g(origin, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/parqueen-provenance', 'refs/tags']).split('\n').filter(l => l.includes(head)).map(l => l.split(' ')));
  const mainNow = () => g(origin, ['rev-parse', 'refs/heads/main']).trim();
  const github = (e) => {
    if (e.endsWith('/git/ref/heads/main')) return { object: { sha: mainNow() } };
    if (e.includes('/git/matching-refs/')) return Object.entries(refs()).filter(([n]) => n.startsWith(`refs/${e.split('/git/matching-refs/')[1]}`)).map(([ref, sha]) => ({ ref, object: { sha } }));
    return { merged: true, state: 'closed', base: { ref: 'main', sha: p.prs[10].base, repo: { full_name: REPOSITORY } }, head: { sha: head }, merge_commit_sha: p.prs[10].merge };
  };
  const answers = []; const ports = renewalPorts({ root, github, assertSuccessor: () => {} });
  const workflow = createWorkflow({ ...ports, prompt: async () => answers.shift(),
    run: (kind, inputs, dir, options) => {
      if (kind !== 'validate') return ports.run(kind, inputs, dir, options);
      mkdirSync(join(dir, 'report')); writeFileSync(join(dir, 'output.log'), 'synthetic private run\n');
      writeFileSync(join(dir, 'report', 'vitest.json'), JSON.stringify({ success: true, numTotalTests: 11, numPassedTests: 11, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
        testResults: [{ name: join(inputs.candidate, SUITE_PATH), status: 'passed', assertionResults: Array.from({ length: 11 }, () => ({ status: 'passed' })) }] }));
      const time = iso(Date.now()); return { exitCode: 0, signal: null, error: null, startedAt: time, completedAt: time, elapsedMs: 0 };
    } }, RENEWAL);
  const prepare = () => workflow.prepare({ pr: 10, head, main: mainNow(), candidate: physical(candidate), successor: physical(successor), keyId: key.id, reason: 'Rollout window moved past the first expiry.' }, parent);
  const sign = (keyFile = p.keyFile) => local(async () => {
    const { session } = await prepare(); const v = await workflow.validate(session);
    answers.length = 0; answers.push('RENEW PR10', keyFile);
    const error = await workflow.sign(session, v.attempt).then(() => null, e => e.message);
    return { session, error, signing: join(session, readdirSync(session).find(f => f.startsWith('signing-'))) };
  });
  const [link, mirror] = [n => `${V.RENEWAL_REF_PREFIX}${head}/${n}`, n => `${V.MIRROR_TAG_PREFIX}${head}/${n}`];
  let nextPr = 30; const follow = () => { g(root, ['fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main']); g(root, ['reset', '-q', '--hard', 'origin/main']); };
  return { p, root, origin, head, workflow, refs, prepare, sign, link, mirror,
    publish: session => preparePublication({ ports, workflow, session }),
    push: args => spawnSync('git', args, { cwd: root, encoding: 'utf8' }),
    set: (ref, oid) => g(origin, oid ? ['update-ref', ref, oid] : ['update-ref', '-d', ref]),
    // Main moves on GitHub, and the founder updates the trusted checkout.
    merge: (files, k = key) => { mergePr(p, nextPr += 1, files, { key: k, now: Date.now() }); follow(); },
    main: mainNow, backTo: (sha) => { g(p.work, ['reset', '-q', '--hard', sha]); g(origin, ['update-ref', 'refs/heads/main', sha]); follow(); },
    unfetch: () => { for (const r of [link(1), mirror(1)]) g(root, ['update-ref', '-d', r]); },
    accepted: async () => {
      const guard = await import('./provenance-change-guard.mjs'); const { base, merge } = p.prs[10];
      const now = V.renewalFacts(origin, { pr: 10, head, base, merge, main: mainNow(), guard, now: Date.now() });
      return V.verifyHistory(V.readHistory(git(origin), head), now);
    } };
}
const readRepoOf = (w, file) => g(w.origin, ['cat-file', 'blob', `refs/heads/main:${file}`]);

const successorKey = () => { const f = join(tmp('pqrn-key-'), 'other.pem'); writeFileSync(f, standby.privateKey.export({ type: 'pkcs8', format: 'pem' })); return f; };

describe('renewal: expiry, interruption and recovery (IR-A6)', () => {
  // Signed, not published: where every publication test starts. The original expired 13 days ago.
  let w, s, before;
  beforeAll(async () => { w = workstation(20 * DAY); s = await w.sign(); before = w.refs(); });
  afterEach(() => { for (const r of Object.keys(w.refs())) if (!before[r]) w.set(r); for (const [r, oid] of Object.entries(before)) w.set(r, oid); w.unfetch(); });

  it('renews an original that has expired', async () => {
    expect(await reasonOfAsync(w.accepted())).toBe('founder-evidence'); // expired: nothing may rely on it
    expect(s.error).toBe(null);
    const pub = await w.publish(s.session); expect(pub.status).toBe('READY_TO_PUBLISH'); expect(w.push(pub.args).status).toBe(0);
    expect(await w.accepted()).toMatchObject({ ok: true, sequence: 1, commit: pub.commit });
  });
  it('renews after an expired renewal, and the last one ends exactly on day 60', async () => {
    const late = workstation(59.5 * DAY, p => addRenewal(p, 10, { key, now: Date.now() - 40 * DAY }));
    const start = Date.parse(JSON.parse(V.readHistory(git(late.origin), late.head).links[0].text).payload.executedAt);
    expect(await reasonOfAsync(late.accepted())).toBe('evidence-expired');
    const last = await late.sign(); expect(last.error).toBe(null);
    const ending = await late.publish(last.session); expect(late.push(ending.args).status).toBe(0);
    expect(await late.accepted()).toMatchObject({ sequence: 2, expiresAt: start + 60 * DAY });
  });
  it('refuses to sign after day 60, whatever is still unexpired', async () => {
    const over = workstation(60 * DAY); const none = await over.sign();
    expect(none.error).toBe('SIGNER_PROCESS_FAILED'); expect(existsSync(join(none.signing, 'signed.json'))).toBe(false);
    expect(readFileSync(join(none.signing, 'output.log'), 'utf8')).toMatch(/renewal-too-old/);
    expect(await reasonOfAsync(over.publish(none.session))).toBe('NO_VERIFIED_RENEWAL');
  });

  it('interrupted after signing: verify recovers the same document, also once main has moved, and never signs twice', async () => {
    const bytes = readFileSync(join(s.signing, 'signed.json')); const artifact = join(s.session, `renewal-1-${w.head}.json`);
    for (const f of [artifact, join(s.signing, 'verified.json')]) rmSync(f); // the crash came before verification
    expect(await reasonOfAsync(w.publish(s.session))).toBe('NO_VERIFIED_RENEWAL');
    const validation = join(s.session, readdirSync(s.session).find(f => f.startsWith('validation-')));
    expect(await reasonOfAsync(w.workflow.sign(s.session, validation))).toBe('SIGNING_ATTEMPT_EXISTS_USE_VERIFY_OR_REVIEW');
    expect(await w.workflow.verify(s.session, s.signing)).toMatchObject({ status: 'VERIFIED' }); expect(readFileSync(artifact).equals(bytes)).toBe(true);
    expect(w.refs()).toEqual(before);
    const back = w.main(); w.merge({ 'README.md': 'main moved\n', 'scripts/ci/unrelated.mjs': '// later work\n' });
    const pub = await w.publish(s.session); expect(w.push(pub.args).status).toBe(0);
    expect(await w.accepted()).toMatchObject({ sequence: 1, commit: pub.commit, documentSha256: createHash('sha256').update(bytes).digest('hex') });
    w.backTo(back);
  });

  it('interrupted after signing: publication is judged by main and the clock of today, not of the signing', async () => {
    const entry = head => `${JSON.stringify({ schema: V.WITHDRAWALS_SCHEMA, repository: REPOSITORY, entries: [{ kind: 'head', value: head, reason: 'Defect found after the signing.', withdrawnAt: iso(Date.now()) }] })}\n`;
    const changes = [[w => ({ [P.TRUST_ANCHOR_PATH]: K.revokeKey(readRepoOf(w, P.TRUST_ANCHOR_PATH), { id: key.id }) }), 'RENEWAL_REVOKED_KEY|FOUNDER_EVIDENCE'],
      [w => ({ [V.WITHDRAWALS_PATH]: entry(w.head) }), 'EVIDENCE_WITHDRAWN'], [() => ({ 'functions/index.js': '// newer source\n' }), 'RENEWAL_SUPERSEDED']];
    for (const [files, want] of changes) {
      const back = w.main(); w.merge(files(w), standby);
      expect(await reasonOfAsync(w.publish(s.session))).toMatch(new RegExp(`^(${want})$`)); expect(Object.keys(w.refs()).some(r => r.endsWith('/1'))).toBe(false); w.backTo(back);
    }
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 15 * DAY });
    try { expect(await reasonOfAsync(w.publish(s.session))).toBe('NO_VERIFIED_RENEWAL'); } finally { vi.useRealTimers(); }
  });

  it('interrupted between the local commit and the push: nothing is published, and the same commit is made again', async () => {
    const localRefs = g(w.root, ['for-each-ref']);
    const first = await w.publish(s.session);
    expect(w.refs()).toEqual(before); expect(g(w.root, ['for-each-ref'])).toBe(localRefs);
    expect(await reasonOfAsync(w.accepted())).toBe('founder-evidence');
    g(w.root, ['prune', '--expire=now']); expect(spawnSync('git', ['cat-file', '-e', first.commit], { cwd: w.root }).status).not.toBe(0);
    const second = await w.publish(s.session); expect(second).toEqual(first);
    expect(w.push(second.args).status).toBe(0); expect(await w.accepted()).toMatchObject({ commit: first.commit });
  });

  it('a failed push leaves neither ref, whichever ref the server refuses, and succeeds unchanged later', async () => {
    const pub = await w.publish(s.session);
    const hook = join(w.origin, 'hooks', 'update'); mkdirSync(dirname(hook), { recursive: true });
    for (const refused of ['refs/tags/*', 'refs/parqueen-provenance/*']) {
      writeFileSync(hook, `#!/bin/sh\ncase "$1" in ${refused}) exit 1;; esac\nexit 0\n`); chmodSync(hook, 0o755);
      const r = w.push(pub.args); expect(r.status).not.toBe(0); expect(r.stderr).toMatch(/hook declined/); expect(w.refs()).toEqual(before);
    }
    rmSync(hook);
    g(w.origin, ['config', 'receive.advertiseAtomic', 'false']); // a server that cannot promise both or neither
    expect(w.push(pub.args).status).not.toBe(0); expect(w.refs()).toEqual(before); g(w.origin, ['config', '--unset', 'receive.advertiseAtomic']);
    expect(await reasonOfAsync(w.accepted())).toBe('founder-evidence');
    expect(await w.publish(s.session)).toEqual(pub); expect(w.push(pub.args).status).toBe(0);
    expect(await w.accepted()).toMatchObject({ commit: pub.commit });
  });

  it('only one ref, or two that disagree: nothing accepts it, nothing is overwritten, and only the exact missing half can be added', async () => {
    const pub = await w.publish(s.session); const { link, mirror } = w;
    g(w.origin, ['fetch', '-q', w.root, pub.commit]);
    const other = V.commitDocument(w.origin, { text: 'other', file: V.RENEWAL_FILE, parent: w.p.prs[10].evidence, at: iso(Date.now()) });
    const clear = () => { w.set(link(1)); w.set(mirror(1)); };
    for (const [a, b, reads] of [[other, null, 'mirror-missing'], [null, other, 'mirror-missing'], [pub.commit, other, 'mirror-mismatch'], [other, pub.commit, 'mirror-mismatch'], [other, other, 'renewal-malformed']]) {
      if (a) w.set(link(1), a); if (b) w.set(mirror(1), b); const state = w.refs();
      expect(await reasonOfAsync(w.accepted())).toBe(reads);
      expect(w.push(pub.args).status).not.toBe(0); expect(w.refs()).toEqual(state);
      expect(await reasonOfAsync(w.publish(s.session))).toBe('PUBLISHED_HISTORY_DIFFERS'); expect(w.refs()).toEqual(state);
      clear();
    }
    for (const [present, missing] of [[link(1), mirror(1)], [mirror(1), link(1)]]) {
      w.set(present, pub.commit); const state = w.refs();
      expect(await reasonOfAsync(w.accepted())).toBe('mirror-missing');
      const half = await w.publish(s.session); expect(half).toEqual({ status: 'HALF_PUBLISHED', commit: pub.commit, args: pub.args }); expect(w.refs()).toEqual(state);
      w.set(present, other); const changed = w.refs(); // it changed after the command was printed
      expect(w.push(half.args).status).not.toBe(0); expect(w.refs()).toEqual(changed);
      w.set(present, pub.commit); expect(w.push(half.args).status).toBe(0);
      expect(w.refs()).toMatchObject({ [present]: pub.commit, [missing]: pub.commit }); expect(await w.accepted()).toMatchObject({ commit: pub.commit });
      clear();
    }
    // The links before it must be whole as well, and nothing may stand after an unpublished one.
    const zero = w.refs()[mirror(0)];
    w.set(mirror(0)); expect(await reasonOfAsync(w.publish(s.session))).toBe('PUBLISHED_HISTORY_DIFFERS'); w.set(mirror(0), zero);
    w.set(mirror(2), other); expect(await reasonOfAsync(w.publish(s.session))).toBe('PUBLISHED_HISTORY_DIFFERS'); w.set(mirror(2));
    expect((await w.publish(s.session)).status).toBe('READY_TO_PUBLISH');
  });

  it('a completed publication retried changes nothing and is reported as done, before and after fetching it', async () => {
    const pub = await w.publish(s.session);
    expect(w.push(pub.args).status).toBe(0); const done = w.refs();
    for (let i = 0; i < 2; i += 1) {
      w.push(pub.args); expect(w.refs()).toEqual(done);
      expect(await w.publish(s.session)).toEqual({ status: 'ALREADY_PUBLISHED', commit: pub.commit });
      fetchHistory(w.root);
    }
    const validation = join(s.session, readdirSync(s.session).find(f => f.startsWith('validation-')));
    expect(await reasonOfAsync(w.workflow.sign(s.session, validation))).toBe('STALE_INPUTS');
    expect(w.refs()).toEqual(done); expect(await w.accepted()).toMatchObject({ sequence: 1, commit: pub.commit });
  });

  // Last: it retires the shared session.
  it('a signing that cannot be recovered is replaced only after its session was retired, and the retired one never publishes', async () => {
    for (const f of [join(s.session, `renewal-1-${w.head}.json`), join(s.signing, 'verified.json'), join(s.signing, 'native.json')]) rmSync(f); // killed while signing
    expect(await reasonOfAsync(w.workflow.verify(s.session, s.signing))).not.toBe('accepted');
    expect((await w.prepare()).status).toBe('EXISTING_SESSION'); // same history, still one signing
    w.merge({ 'README.md': 'main moved\n' });
    expect(await reasonOfAsync(w.prepare())).toBe('RENEWAL_ALREADY_REACHED_SIGNING');
    await w.workflow.retire(s.session);
    // The replacement itself fails (a wrong key file), and is replaced in turn on the same main.
    const wrong = await w.sign(successorKey()); expect(wrong.error).toBe('SIGNER_PROCESS_FAILED'); expect(wrong.session).not.toBe(s.session);
    expect((await w.prepare()).session).toBe(wrong.session);
    await w.workflow.retire(wrong.session);
    const good = await w.sign(); expect(good.error).toBe(null); expect(good.session).toBe(`${wrong.session}-r2`);
    for (const old of [s, wrong]) { expect(existsSync(join(old.signing, 'started.json'))).toBe(true); expect(await reasonOfAsync(w.publish(old.session))).toBe('NO_VERIFIED_RENEWAL'); }
    const pub = await w.publish(good.session); expect(w.push(pub.args).status).toBe(0);
    expect(await w.accepted()).toMatchObject({ sequence: 1, commit: pub.commit });
  });
});
