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

describe('T07/T06 the simulated A→B lifecycle from both denied revisions', () => {
  it('replaces A alone, leaves exactly B pending, then replaces B alone with A unchanged', async () => {
    const s = setup();
    const before = await snapshotOf(s);
    expect(R.deniedOccurrences(before).length).toBeGreaterThan(0);
    const a = await runA(s);
    expect(a.status).toBe('verified');
    expect(s.cloud.state.mutations).toBe(1);
    const mid = await snapshotOf(s);
    expect(fnRow(mid, 'sendMessage').runtime.revision).not.toBe(P.OPERATIONS.A.start.revision);
    expect(fnRow(mid, 'generateSmartReplies')).toEqual(fnRow(before, 'generateSmartReplies'));
    expect(R.deniedOccurrences(mid).every(d => d.includes('generatesmartreplies') || d.includes('generateSmartReplies'))).toBe(true);
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'observation', 'terminal']);

    const b = await runB(s);
    expect(b.status).toBe('verified');
    expect(s.cloud.state.mutations).toBe(2);
    const end = await snapshotOf(s);
    expect(R.deniedOccurrences(end)).toEqual([]);
    expect(fnRow(end, 'sendMessage')).toEqual(fnRow(mid, 'sendMessage'));
    // The pinned CLI does not clear a binding the source stops declaring: it stays, unchanged and unused.
    expect(fnRow(end, 'generateSmartReplies').runtime.secrets).toEqual(fnRow(before, 'generateSmartReplies').runtime.secrets);
    expect(s.launch.calls.map(c => c.args)).toEqual([
      // Round 2: simulation argv carries an option the real CLI rejects ("unknown option").
      ['deploy', '--project', PID, '--only', 'functions:sendMessage', '--non-interactive', P.SIMULATION_ONLY_ARG],
      ['deploy', '--project', PID, '--only', 'functions:generateSmartReplies', '--non-interactive', P.SIMULATION_ONLY_ARG],
    ]);
    expect(R.status(s.deps).attempts.map(x => [x.operation, x.status])).toEqual([['A', 'verified'], ['B', 'verified']]);
  }, 60000);

  // A, then B with its secret bindings changed: how B ends.
  const bindingsAfterB = async (secretsAfter) => {
    const s = setup({ behaviour: { secretsAfter } });
    expect((await runA(s)).status).toBe('verified');
    const { status, problems = [] } = await runB(s);
    return { status, problems };
  };
  const refusedBinding = { status: 'failed', problems: ['generateSmartReplies secrets are not exactly the policy\'s'] };
  it('accepts a cleared Gemini binding after B', async () => {
    expect(await bindingsAfterB(() => [])).toEqual({ status: 'verified', problems: [] });
  }, 60000);
  it('accepts the unchanged Gemini binding when Google names the project by its number, or not at all, after B', async () => {
    for (const projectId of [P.PROJECT.number, undefined]) {
      expect(await bindingsAfterB(secrets => secrets.map(x => ({ ...x, projectId })))).toEqual({ status: 'verified', problems: [] });
    }
  }, 120000);
  it('refuses a Gemini binding that names another version, another secret or another project after B', async () => {
    for (const other of [{ version: '99' }, { secret: 'OTHER' }, { projectId: 'another-project' }]) {
      expect(await bindingsAfterB(secrets => secrets.map(x => ({ ...x, ...other })))).toEqual(refusedBinding);
    }
  }, 240000);
  it('refuses a second secret binding after B', async () => {
    expect(await bindingsAfterB(secrets => [...secrets, { key: 'OTHER', secret: 'OTHER', version: '1' }])).toEqual(refusedBinding);
  }, 60000);

  it('refuses B first, before any launch', async () => {
    const s = setup();
    expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
    expect(s.cloud.state.mutations).toBe(0);
  });

  it('requires the device proof for A and refuses one for B', async () => {
    const s = setup();
    const ins = await R.inspect(inputA(), s.deps);
    expect(ins.pending[0]).toMatch(/device proof/);
    expect(await refusal(R.execute({ ...inputA(), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps))).toBe('device-proof-missing');
    expect(await refusal(R.inspect(inputB({ deviceProof: proof() }), s.deps))).toBe('predecessor-missing');
    await runA(s);
    expect(await refusal(R.inspect(inputB({ deviceProof: proof() }), s.deps))).toBe('device-proof-unexpected');
    expect(s.cloud.state.mutations).toBe(1);
  }, 60000);

  it('refuses a stale, simulator, wrong-app or wrong-project device proof', async () => {
    const s = setup();
    for (const variant of [{ override: { observedAt: new Date(t - 8 * 86400000).toISOString(), issuedAt: new Date(t - 8 * 86400000 + 1000).toISOString() } },
      { device: { class: 'simulator' } }, { app: { bundleId: 'app.parqueen.qa' } }, { override: { project: { id: 'other-project', number: '1' } } }]) {
      const text = signDeviceProof(key, { now: t, ...variant }).text;
      expect(await refusal(R.inspect(inputA({ deviceProof: text }), s.deps))).toMatch(/^proof-/);
    }
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);

  it('blocks B when A drifted after its verified receipt', async () => {
    const s = setup();
    await runA(s);
    const fn = [...s.cloud.fns.values()].find(f => f.name.endsWith('/sendMessage'));
    fn.serviceConfig.timeoutSeconds = 120;
    expect(await refusal(R.inspect(inputB(), s.deps))).toBe('start-state');
    expect(s.cloud.state.mutations).toBe(1);
  }, 60000);

  it('never lets a simulation receipt satisfy production', async () => {
    const s = setup();
    await runA(s);
    const prod = { ...s.deps, environment: 'production', simulationAnchor: undefined, simulationDeployAnchor: undefined };
    // Neither simulation anchor can stand in for the ones on main.
    expect(await refusal(R.inspect(inputB(), { ...prod, simulationDeployAnchor: s.deps.simulationDeployAnchor }))).toBe('anchor-override');
    // Production verifies evidence against the anchor on main; the simulation key is not in it.
    expect(await refusal(R.inspect(inputB(), prod))).toBe('founder-evidence');
    expect(openJournal(join(s.deps.stateDir, 'journal-production'), { environment: 'production' }).attempts()).toEqual([]);
    expect(await refusal(R.execute({ ...inputB(), decision: '{}' }, prod))).toBe('production-execution-disabled');
  }, 60000);
});

