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
  readRepo, tmp, g, storedZip, walkUpload, PID,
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
    const s3 = setup({ github: fakeGithub(repo, clock, { checks: { [repo.main]: [{ name: P.REQUIRED_CHECKS.main[0], status: 'completed', conclusion: 'failure' }] } }) });
    expect(await refusal(R.inspect(inputA(), s3.deps))).toBe('checks-not-successful');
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


