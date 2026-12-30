// The shared journal (FD-G2) against a disposable private store, and the runner using it. Every
// "machine" is a separate directory that starts from what the store holds. No network.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as R from './functions-single-deploy.mjs';
import * as P from './functions-deploy-policy.mjs';
import { openSharedJournal, initializeSharedJournal, commitName, genesisRecord } from './functions-deploy-journal-remote.mjs';
import { mailbox } from './functions-deploy-journal-gcs.mjs';
import { federatedGet } from './functions-deploy-live.mjs';
import { decisionFromInspect, signDocument } from './functions-deploy-sign.mjs';
import { parseStrictJson } from './provenance-evidence.mjs';
import {
  makeKey, makeDeployAnchor, buildCanonical, fakeCloud, fakeCli, federatedTools, simDeps, signDecision, signDeviceProof, tmp,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000 });
const key = makeKey();
const t0 = Date.now();
const clock = () => t0;
let repo;
beforeAll(() => { repo = buildCanonical({ key, now: t0 }); }, 120000);

// The bucket's contract on a directory: objects are created once and never overwritten by anyone
// using this interface. `refuse` makes creates of one stage fail, as a lost connection would.
function bucket() {
  const root = tmp('pqj-bucket-');
  const at = name => join(root, ...name.split('/'));
  const names = (dir = '') => (existsSync(join(root, dir)) ? readdirSync(join(root, dir), { withFileTypes: true }) : [])
    .flatMap(e => (e.isDirectory() ? names(`${dir}${e.name}/`) : [`${dir}${e.name}`]));
  const store = {
    root, at, refuse: null,
    list: prefix => names().filter(n => n.startsWith(prefix)),
    read: name => readFileSync(at(name), 'utf8'),
    create(name, text) {
      if (store.refuse && name.startsWith('journal/') && JSON.parse(text).message.startsWith(`${store.refuse} `)) throw new Error('store-unreachable');
      mkdirSync(dirname(at(name)), { recursive: true });
      try { writeFileSync(at(name), text, { flag: 'wx' }); } catch { return false; }
      return true;
    },
  };
  return store;
}
function remote() {
  const store = bucket();
  initializeSharedJournal({ store, environment: 'simulation' });
  return store;
}
const machine = store => openSharedJournal(join(tmp('pqj-machine-'), 'journal'), { environment: 'simulation', store });
const intent = { decisionSha256: 'a'.repeat(64), beforeSha256: 'b'.repeat(64) };
const reserve = (j, decisionId = 'decision-0001') => j.reserve({ decisionId, operation: 'A', intent });
const head = store => store.list('journal/').sort().at(-1);
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };
const edit = (store, n, change) => {
  const c = JSON.parse(store.read(commitName(n))); change(c);
  writeFileSync(store.at(commitName(n)), JSON.stringify(c));
};

describe('shared journal', () => {
  it('is never created implicitly, and a journal without its first commit is refused', () => {
    const store = bucket();
    expect(code(() => machine(store))).toBe('journal-remote-missing');
    initializeSharedJournal({ store, environment: 'simulation' });
    expect(machine(store).attempts()).toEqual([]);
    expect(code(() => initializeSharedJournal({ store, environment: 'simulation' }))).toBe('journal-remote-exists');
    unlinkSync(store.at(commitName(0)));
    expect(code(() => machine(store))).toBe('journal-remote-missing');
  });
  it('never mixes environments, and the founder genesis file is the first commit', () => {
    const store = bucket();
    expect(store.create(commitName(0), genesisRecord('production'))).toBe(true);
    expect(code(() => machine(store))).toBe('journal-remote-rewritten');
    expect(openSharedJournal(join(tmp(), 'journal'), { environment: 'production', store }).attempts()).toEqual([]);
  });
  it('lets exactly one of two runs that start from the same state reserve', () => {
    const url = remote(); const first = machine(url); const second = machine(url);
    const won = reserve(first, 'decision-0001');
    expect(code(() => reserve(second, 'decision-0002'))).toBe('journal-push');
    // The loser holds nothing: it now reads the winner's attempt and cannot reserve past it.
    expect(second.attempts().map(a => a.id)).toEqual([won.attemptId]);
    expect(second.currentLock().attemptId).toBe(won.attemptId);
    expect(code(() => reserve(second, 'decision-0002'))).toBe('journal-locked');
  });
  it('carries attempts, consumed decisions and the lock to the next machine', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    j.finish(attemptId, 'not-applied', { reason: 'test', launched: false }, token);
    const next = machine(url);
    expect(next.status(attemptId).status).toBe('not-applied');
    expect(next.currentLock()).toBeNull();
    expect(code(() => reserve(next, 'decision-0001'))).toBe('journal-decision-consumed');
    next.revoke('decision-0009');
    expect(code(() => reserve(machine(url), 'decision-0009'))).toBe('journal-decision-consumed');
  });
  it('leaves a run that died mid-launch unresolved on every other machine', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    j.append(attemptId, 'launch', { argsSha256: 'c'.repeat(64) }, token);
    const before = head(url);
    j.append(attemptId, 'session-consumed', { argsSha256: 'c'.repeat(64) }, token);
    expect(head(url)).toBe(before); // stays local: the predeploy hook does not wait for a push
    const next = machine(url);
    expect(next.status(attemptId).status).toBe('unresolved');
    expect(next.records(attemptId).map(r => r.stage)).toEqual(['intent', 'launch']);
    expect(code(() => reserve(next, 'decision-0002'))).toBe('journal-locked');
    j.append(attemptId, 'exit', { code: 0, hookConsumed: true, admissions: 1, consumeAttempts: 1, gateClosed: true, exited: true }, token);
    expect(machine(url).records(attemptId).map(r => r.stage)).toEqual(['intent', 'launch', 'session-consumed', 'exit']);
  });
  it('closes the attempt as not applied when the launch record cannot be published', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    url.refuse = 'launch';
    expect(code(() => j.append(attemptId, 'launch', { argsSha256: 'c'.repeat(64) }, token))).toBe('journal-push');
    const next = machine(url);
    expect(next.status(attemptId).status).toBe('not-applied');
    expect(next.records(attemptId).map(r => r.stage)).toEqual(['intent', 'terminal']);
  });
  it('says so when a finished attempt cannot be published, and others still see it unfinished', () => {
    const url = remote(); const j = machine(url);
    const { attemptId, token } = reserve(j);
    url.refuse = 'not-applied';
    expect(code(() => j.finish(attemptId, 'not-applied', { reason: 'test', launched: false }, token))).toBe('journal-publish');
    expect(machine(url).status(attemptId).status).toBe('unresolved');
  });
  it('keeps a create that reached the store although it reported failure', () => {
    const store = remote(); const create = store.create;
    store.create = (name, text) => { create(name, text); throw new Error('store-unreachable'); };
    const j = machine(store);
    const { attemptId } = reserve(j);
    expect(machine(store).status(attemptId).status).toBe('unresolved');
  });
  it('refuses a chain that rewrote, removed or lost a record', () => {
    const fresh = () => { const store = remote(); const j = machine(store); const { attemptId, token } = reserve(j);
      j.append(attemptId, 'launch', { argsSha256: 'c'.repeat(64) }, token); return { store, attemptId }; };
    let { store, attemptId } = fresh();
    // An edited commit no longer matches the digest its successor carries.
    edit(store, 1, (c) => { c.message = 'edited'; });
    expect(code(() => machine(store))).toBe('journal-remote-rewritten');
    ({ store, attemptId } = fresh());
    edit(store, 2, (c) => { c.files[`attempts/${attemptId}/000-intent.json`] = '{}'; });
    expect(code(() => machine(store))).toBe('journal-remote-rewritten');
    for (const change of [(c) => { c.removed = [`attempts/${attemptId}/000-intent.json`]; }, (c) => { c.files['../outside'] = 'x'; }, (c) => { c.n = 7; }]) {
      ({ store, attemptId } = fresh()); edit(store, 2, change);
      expect(code(() => machine(store))).toBe('journal-remote-rewritten');
    }
    ({ store } = fresh()); unlinkSync(store.at(commitName(1)));
    expect(code(() => machine(store))).toBe('journal-remote-rewritten');
    // The stated limit: the newest commit can be deleted unnoticed. Retention is what prevents it.
    ({ store } = fresh()); unlinkSync(store.at(commitName(2)));
    expect(code(() => machine(store))).toBeNull();
  });
  it('refuses a store that cannot be listed', () => {
    const store = remote();
    store.list = () => { throw new Error('store-list'); };
    expect(code(() => machine(store))).toBe('journal-remote-unreadable');
  });
});

describe('the runner on the shared journal', () => {
  const proof = () => signDeviceProof(key, { now: t0 }).text;
  const input = () => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: proof() });
  function run(url, { launch, cloud = fakeCloud(), environment } = {}) {
    let shared = null;
    const stateDir = tmp('pqj-state-');
    const cli = launch || fakeCli(cloud);
    const deps = simDeps({ repo, cloud, key, clock, launch: cli, stateDir,
      overrides: { openJournal: (dir, o) => (shared ||= openSharedJournal(dir, { ...o, store: url })), ...(environment ? { environment } : {}) } });
    return { cloud, deps, cli };
  }
  async function execute(s) {
    const one = input();
    const { expected } = await R.inspect(one, s.deps);
    return R.execute({ ...one, decision: signDecision(expected, key, { now: t0 }).text }, s.deps);
  }
  it('publishes the whole attempt, with the build tied to the serving image', async () => {
    const url = remote(); const s = run(url);
    const out = await execute(s);
    expect(out.status).toBe('verified');
    expect(out.receipt.linkage).toMatchObject({ buildImage: 'not-reported', uploadMatchesManifest: true });
    expect(out.receipt.linkage.buildId).toBeTruthy();
    expect(out.receipt.linkage.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const other = machine(url);
    expect(other.records(out.attemptId).map(r => r.stage)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'observation', 'terminal']);
  });
  it('fails an attempt whose serving image is not one its build produced', async () => {
    const cloud = fakeCloud(); const get = cloud.get;
    cloud.get = async (url, ...rest) => {
      const body = await get(url, ...rest);
      return String(url).startsWith('https://cloudbuild.googleapis.com/') ? { ...body, results: { images: [{ digest: `sha256:${'0'.repeat(64)}` }] } } : body;
    };
    const out = await execute(run(remote(), { cloud }));
    expect(out.status).toBe('failed');
    expect(out.problems.join(' ')).toMatch(/is not one the build produced/);
    expect(out.linkage.buildImage).toBe('mismatch');
  });
  it('does not launch when the launch record cannot be published', async () => {
    const url = remote(); const s = run(url);
    const one = input();
    const { expected } = await R.inspect(one, s.deps);
    url.refuse = 'launch';
    await expect(R.execute({ ...one, decision: signDecision(expected, key, { now: t0 }).text }, s.deps)).rejects.toThrow('journal-push');
    expect(s.cli.calls).toEqual([]);
    expect(s.cloud.state.mutations).toBe(0);
    expect(machine(url).attempts().map(a => a.status)).toEqual(['not-applied']);
  });
  it('abandons an attempt in one commit, and leaves it unresolved if the store does not accept it', () => {
    const store = remote(); const first = machine(store);
    const { attemptId, token } = reserve(first);
    const doc = { dispositionId: 'disposition-0001', documentSha256: 'c'.repeat(64), document: '{}', observed: {} };
    store.refuse = 'abandoned';
    expect(code(() => first.abandon(attemptId, doc, token))).toBe('journal-publish');
    expect(first.status(attemptId).status).toBe('unresolved');
    expect(machine(store).status(attemptId).status).toBe('unresolved');
    store.refuse = null;
    const commits = store.list('journal/').length;
    first.abandon(attemptId, doc, token);
    expect(store.list('journal/').length).toBe(commits + 1);
    const other = machine(store);
    expect(other.status(attemptId).status).toBe('abandoned');
    expect(other.currentLock()).toBeNull();
    expect(other.blocking().map(a => a.id)).toEqual([attemptId]);
  });
  it('refuses a production execute on a machine-local journal even if execution were enabled', () => {
    const src = readFileSync(join(R.REPO_ROOT, 'scripts/ci/functions-single-deploy.mjs'), 'utf8');
    expect(src).toContain("deps.environment === 'production' && typeof deps.openJournal !== 'function'");
    expect(existsSync(join(R.REPO_ROOT, '.github/workflows/backend-deploy.yml'))).toBe(true);
  });
});

describe('the protected runner keeps documents and results out of its public log', () => {
  const proofText = () => signDeviceProof(key, { now: t0 }).text;
  function hosted({ launch } = {}) {
    const store = bucket(); const cloud = fakeCloud(); const cli = launch || fakeCli(cloud);
    const deps = simDeps({ repo, cloud, key, clock, launch: cli, overrides: { mailbox: mailbox(store) } });
    const lines = []; const files = { 'plan.json': repo.planA };
    const run = argv => R.main(argv, { deps, readText: f => files[f], print: s => lines.push(s) });
    const put = (name, text) => store.create(`inbox/${name}`, text);
    return { store, deps, cli, run, lines, put };
  }
  const flags = ['--operation', 'A', '--plan-pr', '11'];
  const reportOf = (s, line) => JSON.parse(s.store.read(JSON.parse(line).report));

  it('reads signed documents by name from the inbox and logs only the outcome and the report name', async () => {
    const s = hosted();
    s.put('plan.json', repo.planA); s.put('proof.json', proofText());
    const argv = [...flags, '--plan', repo.planA, '--device-proof', 'inbox:proof.json'];
    expect(await s.run(['inspect', ...argv])).toBe(0);
    expect(Object.keys(JSON.parse(s.lines[0])).sort()).toEqual(['mode', 'report', 'status']);
    // Signed by the founder's tool from the stored report, exactly as downloaded.
    const report = parseStrictJson(s.store.read(JSON.parse(s.lines[0]).report));
    const passphrase = 'a long throwaway passphrase';
    s.put('go.json', signDocument(decisionFromInspect(report, { now: t0 }), {
      privatePem: key.deploy.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }),
      passphrase, anchor: makeDeployAnchor(key) }));
    expect(await s.run(['execute', ...argv, '--decision', 'inbox:go.json'])).toBe(0);
    expect(Object.keys(JSON.parse(s.lines[1])).sort()).toEqual(['attemptId', 'mode', 'report', 'status']);
    expect(reportOf(s, s.lines[1]).receipt).toBeTruthy();
    for (const line of s.lines) expect(line).not.toMatch(/[0-9a-f]{40}|sha256|GEMINI|serviceAccount/i);
  });
  it('runs on a hosted runner, which always sets GITHUB_API_URL, and nowhere else with it set', async () => {
    const s = hosted();
    const argv = ['inspect', ...flags, '--plan', repo.planA];
    Object.assign(s.deps, { env: { GITHUB_API_URL: 'https://api.github.com' } });
    expect(await s.run(argv)).toBe(1);
    expect(s.lines.at(-1)).toContain('REFUSED ambient-environment');
    Object.assign(s.deps, { hosted: true });
    expect(await s.run(argv)).toBe(0);
    Object.assign(s.deps, { env: { GITHUB_API_URL: 'https://example.test' } });
    expect(await s.run(argv)).toBe(1);
  });
  it('prepares with the credential variable its own Google client sets, and refuses any other value', async () => {
    const s = hosted(); const { file, toolsRoot } = federatedTools();
    const env = { GITHUB_API_URL: 'https://api.github.com' };
    await federatedGet(toolsRoot, file, { env }); // what the real runner does before prepare()
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe(file);
    const argv = ['inspect', ...flags, '--plan', repo.planA];
    Object.assign(s.deps, { hosted: true, env, credentialsFile: file });
    expect(await s.run(argv)).toBe(0);
    for (const change of [{ credentialsFile: `${file}.other` }, { credentialsFile: null }, { hosted: false, credentialsFile: file }]) {
      Object.assign(s.deps, { hosted: true, ...change });
      expect(await s.run(argv)).toBe(1);
      expect(s.lines.at(-1)).toContain('REFUSED ambient-environment');
    }
    // The first check, before any credential is used, stays strict, and the runner hands its path on.
    const src = readFileSync(join(R.REPO_ROOT, 'scripts/ci/functions-single-deploy.mjs'), 'utf8').replace(/\r\n/g, '\n');
    expect(src).toContain("problemsOr('ambient-environment', P.ambientProblems(env, { hosted }).map(");
    expect(src).toContain('  return Object.freeze({\n    hosted, credentialsFile,');
  });
  it('logs only the code of a refusal and keeps the detail in the store', async () => {
    const s = hosted();
    expect(await s.run(['inspect', ...flags, '--plan', repo.planA, '--device-proof', 'inbox:absent.json'])).toBe(1);
    expect(s.lines[0]).toMatch(/^REFUSED \S+ \(report: reports\/[0-9TZ]+-inspect-[0-9a-f]{8}\.json\)$/);
    expect(await s.run(['inspect', ...flags, '--plan', repo.planA, '--device-proof', 'inbox:../journal/x'])).toBe(1);
    expect(s.lines[1]).toContain('REFUSED store-name');
  });
  it('has no inbox outside the protected runner', async () => {
    const lines = [];
    const deps = simDeps({ repo, cloud: fakeCloud(), key, clock });
    expect(await R.main(['inspect', ...flags, '--plan', repo.planA, '--device-proof', 'inbox:proof.json'], { deps, print: s => lines.push(s) })).toBe(1);
    expect(lines[0]).toMatch(/^REFUSED inbox-unavailable/);
    expect(P.JOURNAL_STORE.inbox).toBe('inbox/');
  });
});
