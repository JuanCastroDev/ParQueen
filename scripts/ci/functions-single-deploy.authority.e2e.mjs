// Part of the Functions deploy runner suite (T05); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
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

describe('T05 founder authority at the runner', () => {
  it('refuses the printed template, a decision bound to another inventory, and a blank HOLD clause', async () => {
    const s = setup();
    const ins = await R.inspect(inputA({ deviceProof: proof() }), s.deps);
    const p = proof();
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: JSON.stringify(ins.decisionTemplate) }, s.deps))).toMatch(/^authority-/);
    const ins2 = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const wrong = { ...ins2.expected, inventory: { beforeSha256: 'e'.repeat(64) } };
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(wrong, key, { now: t }).text }, s.deps))).toBe('authority-binding');
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins2.expected, key, { now: t, hold: { statement: '        ' } }).text }, s.deps))).toBe('authority-hold');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('refuses a decision signed over another device proof than the one presented', async () => {
    const s = setup();
    const signed = proof(); const presented = proof();
    const ins = await R.inspect(inputA({ deviceProof: signed }), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    await expect(R.execute({ ...inputA({ deviceProof: presented }), decision }, s.deps)).rejects.toThrow(/prerequisites\.deviceProofSha256/);
    expect(s.cloud.state.mutations).toBe(0);
    expect(openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' }).attempts()).toEqual([]);
  }, 60000);
  it('refuses a decision signed over another Operation A receipt than the one in the journal', async () => {
    const s = setup();
    expect((await runA(s)).status).toBe('verified');
    const sign = exp => signDecision({ ...exp, prerequisites: { ...exp.prerequisites, predecessorReceiptSha256: 'e'.repeat(64) } }, key, { now: t }).text;
    await expect(runB(s, { sign })).rejects.toThrow(/prerequisites\.predecessorReceiptSha256/);
    expect(s.cloud.state.mutations).toBe(1);
    expect(openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' }).attempts().map(a => a.operation)).toEqual(['A']);
  }, 60000);
  it('refuses a decision once production changed after it was bound', async () => {
    const s = setup();
    const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    [...s.cloud.fns.values()].find(f => f.name.endsWith('/joinWaitlist')).serviceConfig.availableMemory = '1Gi';
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps))).toBe('authority-binding');
  }, 60000);
  it('consumes a decision once: a restored identical state cannot reuse it', async () => {
    let n = 0;
    const base = fakeGithub(repo, clock);
    const flaky = async (p) => (p.endsWith('/ParQueen/branches/main') && ++n === 2 ? { status: 503, date: new Date(t).toUTCString(), body: null } : base(p));
    const s = setup({ github: flaky });
    const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps); n = 0;
    const decision = signDecision(ins.expected, key, { now: t }).text;
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('github-unavailable');
    n = 10;
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('journal-decision-consumed');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('lets exactly one of two simultaneous executions of the same decision launch', async () => {
    const s = setup();
    const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    const results = await Promise.allSettled([1, 2].map(() => R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps)));
    const ok = results.filter(r => r.status === 'fulfilled');
    expect(ok.map(r => r.value.status)).toEqual(['verified']);
    expect(results.filter(r => r.status === 'rejected').map(r => r.reason.code)[0]).toMatch(/^journal-(locked|decision-consumed|unresolved)$/);
    expect(s.cloud.state.mutations).toBe(1);
    expect(s.launch.calls.length).toBe(1);
  }, 60000);
  it('refuses an A decision for B', async () => {
    const s = setup();
    const p = proof();
    const insA = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const decA = signDecision(insA.expected, key, { now: t }).text;
    await R.execute({ ...inputA({ deviceProof: p }), decision: decA }, s.deps);
    expect(await refusal(R.execute({ ...inputB(), decision: decA }, s.deps))).toBe('authority-operation');
    expect(s.cloud.state.mutations).toBe(1);
  }, 60000);
  it('refuses when the decision expires between preparation and dispatch', async () => {
    let calls = 0;
    const base = fakeGithub(repo, clock);
    const s = setup({ github: async (p) => { if (p.endsWith('/ParQueen/branches/main') && ++calls === 2) t += 3 * 60 * 1000; return base(p); } });
    const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps); calls = 0;
    const decision = signDecision(ins.expected, key, { now: t, lifetimeMs: 2 * 60 * 1000 }).text;
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('authority-expired');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
});

describe('G05 round 2: a decision can be revoked before use', () => {
  it('revoke burns the decision in this journal; executing it then refuses without a launch', async () => {
    const s = setup(); const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const signed = signDecision(ins.expected, key, { now: t });
    const out = [];
    expect(await R.main(['revoke', '--decision-id', signed.payload.decisionId], { deps: s.deps, print: x => out.push(x) })).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ status: 'revoked', scope: 'this machine only (FD-G2)' });
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: signed.text }, s.deps))).toBe('journal-decision-consumed');
    expect(s.launch.calls.length).toBe(0);
    expect(await R.main(['revoke', '--decision-id', 'not-a-uuid'], { deps: s.deps, print: () => {} })).toBe(1);
  }, 60000);
});
