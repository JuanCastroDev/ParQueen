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
  readRepo, tmp, g, storedZip, walkUpload, PID, defaultFleetBaseline,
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

describe('Stage 3 D2 / G10 round 2: the inventory must be the reviewed fleet, in every region', () => {
  it('refuses the 2-function subset Stage 3 used, an extra function, and a service in another region', async () => {
    const two = defaultFleet().filter(x => ['sendMessage', 'generateSmartReplies'].includes(x.id));
    expect(await refusal(R.inspect(inputA({ deviceProof: proof() }), setup({ cloud: fakeCloud(two, { standalone: false }) }).deps))).toBe('inventory-incomplete');
    const more = [...defaultFleet(), { id: 'newFunction', hash: 'e'.repeat(40), rev: 'newfunction-00001-aaa', sa: `x@${PID}.iam.gserviceaccount.com`, max: 20 }];
    expect(await refusal(R.inspect(inputA({ deviceProof: proof() }), setup({ cloud: fakeCloud(more) }).deps))).toBe('inventory-incomplete');
    const ghost = fakeCloud(defaultFleet(), { otherRegionServices: [{ id: 'ghost', region: 'europe-west1' }] });
    expect(await refusal(R.inspect(inputA({ deviceProof: proof() }), setup({ cloud: ghost }).deps))).toBe('inventory-incomplete');
    expect((await R.inspect(inputA({ deviceProof: proof() }), setup().deps)).mode).toBe('inspect');
  });
  it('refuses a global listing that disagrees with the regional one, or that is paginated or malformed', async () => {
    for (const [fault, code] of [
      [() => ({ kind: 'ServiceList', items: [] }), 'metadata-inconsistent'],
      [keys => ({ kind: 'ServiceList', metadata: { continue: 'x' }, items: [] }), 'metadata-pagination'],
      [() => ({ kind: 'Status', items: [] }), 'metadata-response'],
      [keys => ({ kind: 'ServiceList', items: keys.map(k => ({ metadata: { name: k.split('/').pop(), namespace: 'other', labels: { 'cloud.googleapis.com/location': P.REGION } } })) }), 'metadata-response'],
    ]) {
      const cloud = fakeCloud(); cloud.state.faults.globalRun = fault;
      expect(await refusal(R.inspect(inputA({ deviceProof: proof() }), setup({ cloud }).deps))).toBe(code);
    }
  });
  it('refuses when main has no fleet baseline', async () => {
    const none = buildCanonical({ key, now: t0, fleet: null });
    expect(await refusal(R.inspect({ ...inputA({ deviceProof: proof() }), plan: none.planA }, setup({ repo: none }).deps))).toBe('fleet-not-on-main');
  }, 60000);
  it('parses only a canonical baseline: exact keys, sorted unique names, the pinned project and region, both operations present', () => {
    const ok = defaultFleetBaseline();
    expect(R.parseFleet(JSON.stringify(ok)).sha256).toMatch(/^[0-9a-f]{64}$/);
    const bad = [
      '{', JSON.stringify({ ...ok, extra: 1 }), JSON.stringify({ ...ok, regions: [P.REGION, 'europe-west1'] }),
      JSON.stringify({ ...ok, cloudFunctions: [...ok.cloudFunctions].reverse() }), JSON.stringify({ ...ok, cloudFunctions: [...ok.cloudFunctions, ok.cloudFunctions[0]].sort() }),
      JSON.stringify({ ...ok, cloudFunctions: ok.cloudFunctions.filter(n => !n.endsWith('/sendMessage')) }),
      JSON.stringify({ ...ok, cloudRunServices: [...ok.cloudRunServices, `projects/${PID}/locations/europe-west1/services/x`].sort() }),
      JSON.stringify({ ...ok, project: { id: PID, number: '1' } }), JSON.stringify({ ...ok, reviewNote: '' }), JSON.stringify({ ...ok, cloudFunctions: [] }), JSON.stringify({ ...ok, functions: ok.cloudFunctions }),
    ];
    for (const b of bad) expect(() => R.parseFleet(b)).toThrow();
  });
  it('fleet mode prints the observed baseline for a reviewed update, read-only', async () => {
    const s = setup();
    const out = await R.fleet(s.deps);
    const { reviewNote, ...observed } = out.baseline; const { reviewNote: _n, ...want } = defaultFleetBaseline();
    expect(observed).toEqual(want);
    expect(s.cloud.state.mutations).toBe(0);
  });
});
