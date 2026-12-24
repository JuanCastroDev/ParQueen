// Part of the Functions deploy runner suite (T03); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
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

describe('T03 authoritative main and controller', () => {
  it('refuses when the API main is not the canonical main, or the tree differs', async () => {
    const s1 = setup({ github: fakeGithub(repo, clock, { mainOverride: { sha: repo.prs[11].merge } }) });
    expect(await refusal(R.inspect(inputA(), s1.deps))).toBe('main-moved');
    const s2 = setup({ github: fakeGithub(repo, clock, { mainOverride: { sha: repo.main, tree: 'c'.repeat(40) } }) });
    expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('main-tree-mismatch');
  });
  it('refuses without GitHub, with a skewed clock, and with a drifted controller file', async () => {
    const s1 = setup({ github: fakeGithub(repo, clock, { failing: new Set([`/repos/${P.REPOSITORY}/branches/main`]) }) });
    expect(await refusal(R.inspect(inputA(), s1.deps))).toBe('github-unavailable');
    const s2 = setup({ overrides: { clock: () => t + 10 * 60 * 1000 } });
    expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('clock-skew');
    for (const f of ['scripts/ci/functions-single-deploy.mjs', 'scripts/ci/provenance-trust-anchor.json', 'scripts/ci/functions-deploy-policy.mjs']) {
      const s3 = setup({ overrides: { controllerBytes: p => (p === f ? Buffer.concat([readRepo(p), Buffer.from('\n')]) : readRepo(p)) } });
      expect(await refusal(R.inspect(inputA(), s3.deps))).toBe('controller-mismatch');
    }
  });
  it('ignores replacement objects in its own cache', async () => {
    const s = setup();
    await R.inspect(inputA(), s.deps);
    const cache = join(s.deps.stateDir, 'cache.git');
    g(cache, ['update-ref', `refs/replace/${repo.main}`, repo.prs[11].merge]);
    const again = await R.inspect(inputA(), s.deps);
    expect(again.expected.main).toEqual({ commit: repo.main, tree: repo.mainTree });
  }, 60000);
  it('refuses when main moves between preparation and dispatch, and journals not-applied', async () => {
    let n = 0; let armed = false;
    const base = fakeGithub(repo, clock);
    const moving = async (p) => (armed && p.endsWith('/ParQueen/branches/main') && ++n === 2 ? fakeGithub(repo, clock, { mainOverride: { sha: repo.prs[11].merge } })(p) : base(p));
    const s = setup({ github: moving });
    const p2 = proof();
    const ins = await R.inspect(inputA({ deviceProof: p2 }), s.deps);
    expect(ins.expected.main.commit).toBe(repo.main);
    armed = true;
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p2 }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps))).toBe('main-moved');
    expect(s.cloud.state.mutations).toBe(0);
    expect(R.status(s.deps).attempts.map(a => a.status)).toEqual(['not-applied']);
  }, 60000);
});

