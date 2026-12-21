// Part of the Functions deploy runner suite (T12); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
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

describe('T12 interrupted operations and recovery', () => {
  it('leaves an unavailable after-read unresolved, blocks new work, and reconciles without a second launch', async () => {
    const s = setup();
    const real = s.deps.live.stableSnapshot;
    let reads = 0;
    s.deps.live = { ...s.deps.live, stableSnapshot: async () => { reads++; if (reads === 4) throw Object.assign(new Error('x'), { code: 'inventory-unstable' }); return real(); } };
    const a = await runA(s);
    expect(a.status).toBe('unresolved');
    expect(await refusal(R.execute({ ...inputA({ deviceProof: proof() }), decision: '{}' }, s.deps))).toBe('journal-unresolved');
    expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
    const r = await R.reconcile({ attempt: a.attemptId, processGone: false }, s.deps);
    expect(r.status).toBe('verified');
    expect(s.launch.calls.length).toBe(1);
    expect(s.cloud.state.mutations).toBe(1);
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'exit', 'after-unavailable', 'reconcile', 'terminal']);
  }, 60000);
  it('lets B use only the LATEST A attempt, never an older verified receipt', async () => {
    const s = setup();
    const a = await runA(s);
    expect(a.status).toBe('verified');
    expect((await R.inspect(inputB(), s.deps)).expected.prerequisites.predecessorReceiptSha256).toMatch(/^[0-9a-f]{64}$/);
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    for (const status of ['failed', 'not-applied']) {
      const later = j.reserve({ decisionId: `later-a-${status}-0001`, operation: 'A', resolves: j.blocking().map(x => x.id), intent: { before: {}, beforeSha256: 'x' } });
      j.finish(later.attemptId, status, {}, later.token);
      expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
    }
    const open = j.reserve({ decisionId: 'later-a-open-0001', operation: 'A', resolves: j.blocking().map(x => x.id), intent: { before: {}, beforeSha256: 'x' } });
    expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
    expect(j.status(open.attemptId).status).toBe('unresolved');
    expect(s.cloud.state.mutations).toBe(1);
  }, 60000);
  it('requires confirmation that the CLI is gone after a crash between launch and exit', async () => {
    const s = setup();
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    const before = await s.deps.live.stableSnapshot();
    const { attemptId, token } = j.reserve({ decisionId: 'crash-test-decision', operation: 'A', intent: { before: before.snapshot, beforeSha256: before.sha256, expected: {}, predictedHash: 'x', manifest: { entries: [] } } });
    j.append(attemptId, 'launch', {}, token);
    expect(await refusal(R.reconcile({ attempt: attemptId, processGone: false }, s.deps))).toBe('reconcile-process-unknown');
    expect(await refusal(runA(s))).toBe('journal-unresolved');
    const r = await R.reconcile({ attempt: attemptId, processGone: true }, s.deps);
    expect(r.status).toBe('not-applied');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  for (const [name, behaviour, want] of [
    ['exit 0 with no hook consumed', { skipHook: true }, 'failed'],
    ['a timeout with a late success', { result: { code: null, signal: 'SIGTERM', timedOut: true } }, 'failed'],
    ['a nonzero exit after a partial write', { result: { code: 1, signal: null } }, 'failed'],
    ['an interrupt before any write', { skipDeploy: true, result: { code: null, signal: 'SIGINT' } }, 'unresolved'],
  ]) {
    it(`never infers success from ${name}`, async () => {
      const s = setup({ behaviour });
      const a = await runA(s);
      expect(a.status).toBe(want);
      expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
    }, 60000);
  }
  it('refuses before any launch when the journal cannot be written', async () => {
    const stateDir = tmp(); writeFileSync(join(stateDir, 'journal-simulation'), 'not a directory');
    const s = setup({ stateDir });
    expect(await refusal(runA(s))).toBeTruthy();
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
});

