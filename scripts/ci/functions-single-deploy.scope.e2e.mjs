// Part of the Functions deploy runner suite (T08/T09); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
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

describe('T08/T09 scope and runtime policy', () => {
  it('refuses group or prefix collisions, extra regions and a target in two regions', async () => {
    const extra = { id: 'sendMessage-shadow', platform: 'gcfv2', region: ['us-central1'], trigger: 'callable', unknownKeys: [], options: {} };
    const s1 = setup(); const d1 = s1.deps.discover; s1.deps.discover = async (...a) => [...await d1(...a), extra];
    expect(await refusal(R.inspect(inputA(), s1.deps))).toBe('target-ambiguous');
    const s2 = setup(); const d2 = s2.deps.discover; s2.deps.discover = async (...a) => (await d2(...a)).map(x => (x.id === 'sendMessage' ? { ...x, region: ['us-central1', 'europe-west1'] } : x));
    expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('declared-runtime');
    const fleet = defaultFleet(); fleet.push({ ...fleet[0], region: 'europe-west1', service: `projects/${PID}/locations/europe-west1/services/sendmessage` });
    expect(await refusal(R.inspect(inputA(), setup({ fleet }).deps))).toBe('target-not-unique');
  });
  it('refuses a declared cap other than 20, a declared memory, and undeclared options whose live value is not the CLI default', async () => {
    const s1 = setup(); const d1 = s1.deps.discover; s1.deps.discover = async (...a) => (await d1(...a)).map(x => (x.id === 'sendMessage' ? { ...x, options: { ...x.options, maxInstances: 10 } } : x));
    expect(await refusal(R.inspect(inputA(), s1.deps))).toBe('declared-runtime');
    const s2 = setup(); const d2 = s2.deps.discover; s2.deps.discover = async (...a) => (await d2(...a)).map(x => (x.id === 'sendMessage' ? { ...x, options: { ...x.options, availableMemoryMb: 512 } } : x));
    expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('declared-runtime');
    const fleet = defaultFleet(); fleet[0].memory = '512Mi';
    expect(await refusal(R.inspect(inputA(), setup({ fleet }).deps))).toBe('start-state');
    const fleet2 = defaultFleet(); fleet2[1].secrets.push({ key: 'OTHER', secret: 'OTHER', version: '1' });
    const s4 = setup({ fleet: fleet2 }); await runA(s4);
    expect(await refusal(R.inspect(inputB(), s4.deps))).toBe('start-state');
  }, 60000);
  it('refuses source without App Check on A, or with Gemini in B', async () => {
    const noAppCheck = buildCanonical({ key, now: t0, functions: functionsFiles({ indexMutator: s => s.replace('enforceAppCheck: true,', 'enforceAppCheck: false,') }) });
    expect(await refusal(R.inspect({ ...inputA(), plan: noAppCheck.planA }, setup({ repo: noAppCheck }).deps))).toBe('source-invariant');
    const gemini = buildCanonical({ key, now: t0, functions: functionsFiles({ indexMutator: s => s.replace('    return { replies: [] };', '    const reply = await geminiReplies(request.data);\n    return { replies: [] };') }) });
    const sg = setup({ repo: gemini });
    expect((await runA(sg, { input: o => ({ ...inputA(o), plan: gemini.planA }) })).status).toBe('verified');
    expect(await refusal(R.inspect({ ...inputB(), plan: gemini.planB }, sg.deps))).toBe('source-invariant');
  }, 90000);
  it('refuses when the deployed env differs from the dotenv the CLI would deploy', async () => {
    const s = setup();
    [...s.cloud.fns.values()].find(f => f.name.endsWith('/sendMessage')).serviceConfig.environmentVariables.FEATURE_FLAG = 'off';
    expect(await refusal(R.inspect(inputA(), s.deps))).toBe('env-would-change');
  });
  it('refuses a firebase.json functions section or project alias other than the reviewed ones', async () => {
    const cfg = JSON.parse(readRepo('firebase.json').toString('utf8'));
    const r1 = buildCanonical({ key, now: t0, postMerge: { 'firebase.json': JSON.stringify({ ...cfg, functions: { ...cfg.functions, ignore: ['x'] } }, null, 2) } });
    expect(await refusal(R.inspect({ ...inputA(), plan: r1.planA }, setup({ repo: r1 }).deps))).toBe('workspace-config');
    const r2 = buildCanonical({ key, now: t0, postMerge: { '.firebaserc': JSON.stringify({ projects: { default: 'other-project' } }) } });
    expect(await refusal(R.inspect({ ...inputA(), plan: r2.planA }, setup({ repo: r2 }).deps))).toBe('workspace-config');
  }, 90000);
  it('fails when the deploy creates another function', async () => {
    const s = setup();
    const inner = s.launch;
    s.deps.launch = async (a, o) => {
      const r = await inner(a, o);
      s.cloud.addFunction({ id: 'newFn', hash: 'd'.repeat(40), rev: 'newfn-00001-aaa', sa: 'x@y', max: 20 });
      return r;
    };
    const a = await runA(s);
    expect(a.status).toBe('failed');
    expect(a.problems.join('\n')).toMatch(/set of functions changed/);
  }, 60000);
});


