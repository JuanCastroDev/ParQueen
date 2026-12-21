// Part of the Functions deploy runner suite (T04); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Functions deploy runner: the A→B lifecycle and the adversarial cases (T03-T09, T11-T13).
// Every case runs against disposable standalone repositories, ephemeral keys and a fake cloud
// reached through the runner's real GET adapter. Nothing here touches the network or production.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import {
  makeKey, buildCanonical, fakeCloud, defaultFleet, fakeCli, fakeGithub, simDeps, signDecision, signDeviceProof, functionsFiles,
  readRepo, tmp, g, storedZip, walkUpload, PID, workflowRun, passingJobs, mainRules,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000 });
const key = makeKey();
const t0 = Date.now();
let t = t0;
const clock = () => t;
let repo;
beforeAll(() => { repo = buildCanonical({ key, now: t0 }); }, 120000);

const inputA = (o = {}) => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: null, ...o });
const inputB = (o = {}) => ({ operation: 'B', plan: repo.planB, planPr: 12, deviceProof: null, ...o });
function setup(o = {}) {
  t = o.now ?? t0;
  const cloud = o.cloud || fakeCloud(o.fleet);
  const launch = o.launch || fakeCli(cloud, o.behaviour);
  const deps = simDeps({ repo: o.repo || repo, cloud, key, clock, launch, github: o.github, stateDir: o.stateDir, overrides: o.overrides });
  return { cloud, launch, deps };
}
const proof = () => signDeviceProof(key, { now: t }).text;
async function runA(s, { deviceProof = proof(), sign = exp => signDecision(exp, key, { now: t }).text, input = inputA } = {}) {
  const ins = await R.inspect(input({ deviceProof }), s.deps);
  return R.execute({ ...input({ deviceProof }), decision: sign(ins.expected) }, s.deps);
}
async function runB(s, { sign = exp => signDecision(exp, key, { now: t }).text } = {}) {
  const ins = await R.inspect(inputB(), s.deps);
  return R.execute({ ...inputB(), decision: sign(ins.expected) }, s.deps);
}
async function refusal(promise) {
  try { await promise; } catch (e) { return e.code; }
  throw new Error('expected a refusal');
}
const snapshotOf = async s => (await s.deps.live.stableSnapshot()).snapshot;
const fnRow = (snap, id) => snap.functions.find(f => f.id === id);
const stages = (deps, id) => openJournal(join(deps.stateDir, 'journal-simulation'), { environment: 'simulation' }).records(id).map(r => r.stage);

describe('T04 detached provenance', () => {
  it('refuses the source PR offered as the plan PR (source-only proof)', async () => {
    const s = setup();
    expect(await refusal(R.inspect(inputA({ planPr: 10 }), s.deps))).toBe('plan-pr');
  });
  it('refuses a relabelled or unmerged PR, and failed required checks', async () => {
    const s1 = setup({ github: fakeGithub(repo, clock, { pulls: { 10: { head: { sha: repo.prs[11].head } } } }) });
    expect(await refusal(R.inspect(inputA(), s1.deps))).toBe('pr-head-mismatch');
    const s2 = setup({ github: fakeGithub(repo, clock, { pulls: { 11: { merged: false } } }) });
    expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('pr-not-merged-to-main');
    // Round 2 (G09): behaviour evidence is the required workflow run, by file and event, on the
    // exact head, with its required steps executed. A failed or missing run refuses.
    const src = repo.source.head; const planHead = repo.prs[11].head;
    const failedRun = sha => [workflowRun(sha, '.github/workflows/pr-gate.yml', 'pull_request', { conclusion: 'failure' }), workflowRun(sha, '.github/workflows/provenance-change-guard.yml', 'pull_request_target')];
    const s3 = setup({ github: fakeGithub(repo, clock, { workflows: { [src]: failedRun } }) });
    expect(await refusal(R.inspect(inputA(), s3.deps))).toBe('workflow-not-successful');
  });
  it('G09 round 2: refuses a skipped required step, a run for another event, a truncated listing and a missing provenance run', async () => {
    const src = repo.source.head; const planHead = repo.prs[11].head;
    const GATE = '.github/workflows/pr-gate.yml'; const PROV = '.github/workflows/provenance-change-guard.yml';
    // The integration suite step was skipped (path filter, or a conditional that did not fire).
    const skipped = {};
    const runsSkipped = sha => { const r = [workflowRun(sha, GATE, 'pull_request'), workflowRun(sha, PROV, 'pull_request_target')];
      skipped[r[0].id] = run => passingJobs(run, { stepConclusion: st => (st.startsWith('FUNCTIONS — Run Functions integration') ? 'skipped' : 'success') }); return r; };
    const gh = fakeGithub(repo, clock, { workflows: { [src]: runsSkipped }, jobs: new Proxy({}, { get: (_, id) => skipped[id] }) });
    expect(await refusal(R.inspect(inputA(), setup({ github: gh }).deps))).toBe('workflow-step');
    // A successful run of the same file for another event is not the PR gate's evidence.
    const pushOnly = sha => [workflowRun(sha, GATE, 'push'), workflowRun(sha, PROV, 'pull_request_target')];
    expect(await refusal(R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { workflows: { [planHead]: pushOnly } }) }).deps))).toBe('workflow-not-successful');
    // No provenance-guard run at all.
    const noProv = sha => [workflowRun(sha, GATE, 'pull_request')];
    expect(await refusal(R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { workflows: { [src]: noProv } }) }).deps))).toBe('workflow-not-successful');
    // A listing that admits it is incomplete.
    const base = fakeGithub(repo, clock);
    const truncated = async (p) => { const r = await base(p); if (p.includes('/actions/runs?head_sha=')) r.body.total_count += 1; return r; };
    expect(await refusal(R.inspect(inputA(), setup({ github: truncated }).deps))).toBe('workflow-unreadable');
  });
  it('G09 round 2: a later retry of the gate that passed is the evidence; an older pass does not hide a newer failure', async () => {
    const src = repo.source.head; const GATE = '.github/workflows/pr-gate.yml'; const PROV = '.github/workflows/provenance-change-guard.yml';
    const newerPass = sha => [workflowRun(sha, GATE, 'pull_request', { conclusion: 'failure' }), workflowRun(sha, GATE, 'pull_request'), workflowRun(sha, PROV, 'pull_request_target')];
    expect((await R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { workflows: { [src]: newerPass } }) }).deps)).mode).toBe('inspect');
    const newerFail = sha => [workflowRun(sha, GATE, 'pull_request'), workflowRun(sha, GATE, 'pull_request', { conclusion: 'failure' }), workflowRun(sha, PROV, 'pull_request_target')];
    expect(await refusal(R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { workflows: { [src]: newerFail } }) }).deps))).toBe('workflow-not-successful');
  });
  it('G03 round 2: refuses when main is not protected by the required rules', async () => {
    const without = type => () => mainRules().filter(r => r.type !== type);
    for (const type of ['required_status_checks', 'non_fast_forward', 'deletion']) {
      expect(await refusal(R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { rules: without(type) }) }).deps))).toBe('main-rules');
    }
    const lax = () => mainRules().map(r => (r.type === 'required_status_checks' ? { ...r, parameters: { ...r.parameters, strict_required_status_checks_policy: false } } : r));
    expect(await refusal(R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { rules: lax }) }).deps))).toBe('main-rules');
    const otherApp = () => mainRules().map(r => (r.type === 'required_status_checks' ? { ...r, parameters: { ...r.parameters, required_status_checks: r.parameters.required_status_checks.map(c => ({ ...c, integration_id: 1 })) } } : r));
    expect(await refusal(R.inspect(inputA(), setup({ github: fakeGithub(repo, clock, { rules: otherApp }) }).deps))).toBe('main-rules');
  });
  it('refuses evidence by an unknown key, and expired evidence', async () => {
    const other = buildCanonical({ key: makeKey('sim-other-02'), now: t0 });
    const s1 = setup({ repo: other });
    expect(await refusal(R.inspect({ ...inputA(), plan: other.planA }, s1.deps))).toBe('founder-evidence');
    const s2 = setup({ now: t0 + 8 * 86400000 });
    expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('founder-evidence');
  }, 60000);
  it('refuses a plan or functions edited on main after review (no PR-to-main mapping)', async () => {
    const plan = buildCanonical({ key, now: t0, postMerge: { [`${P.PLAN_DIR}operation-a.json`]: readFileSync(join(repo.work, P.PLAN_DIR, 'operation-a.json'), 'utf8').replace('Fixture plan', 'Edited plan') } });
    expect(await refusal(R.inspect({ ...inputA(), plan: plan.planA }, setup({ repo: plan }).deps))).toBe('pr-mapping');
    const fn = buildCanonical({ key, now: t0, postMerge: { 'functions/productAccess.js': 'module.exports = { edited: true };\n' } });
    expect(await refusal(R.inspect({ ...inputA(), plan: fn.planA }, setup({ repo: fn }).deps))).toBe('pr-mapping');
  }, 90000);
  it('refuses an evidence ref holding more than the single evidence file', async () => {
    const r = buildCanonical({ key, now: t0 });
    const head = r.prs[11].head;
    const ev = g(r.canonical, ['rev-parse', `refs/parqueen-provenance/evidence/${head}^{tree}`]).trim();
    const listing = g(r.canonical, ['ls-tree', ev]).trim();
    const extra = g(r.canonical, ['hash-object', '-w', '--stdin'], { input: 'x' }).trim();
    const tree = g(r.canonical, ['mktree'], { input: `${listing}\n100644 blob ${extra}\tnotes.txt\n` }).trim();
    g(r.canonical, ['update-ref', `refs/parqueen-provenance/evidence/${head}`, g(r.canonical, ['commit-tree', tree, '-m', 'x']).trim()]);
    expect(await refusal(R.inspect({ ...inputA(), plan: r.planA }, setup({ repo: r }).deps))).toBe('evidence-unexpected-tree');
  }, 60000);
});

describe('G04 round 2: covered paths map into the merge result; later edits elsewhere are not a false rejection', () => {
  it('accepts a later reviewed edit on main to a non-deployable path the source PR changed', async () => {
    const r = buildCanonical({ key, now: t0, functions: { ...functionsFiles(), 'docs/source-notes.md': 'notes\n' }, postMerge: { 'docs/source-notes.md': 'notes, later edited\n' } });
    expect((await R.inspect({ ...inputA({ deviceProof: signDeviceProof(key, { now: t }).text }), plan: r.planA }, setup({ repo: r }).deps)).mode).toBe('inspect');
  }, 60000);
  it('refuses a merge commit whose covered file is not the reviewed head blob', async () => {
    const s = setup({ github: fakeGithub(repo, clock, { pulls: { 11: { merge_commit_sha: repo.prs[10].merge } } }) });
    expect(await refusal(R.inspect(inputA({ deviceProof: signDeviceProof(key, { now: t }).text }), s.deps))).toMatch(/^pr-/);
  }, 60000);
});
