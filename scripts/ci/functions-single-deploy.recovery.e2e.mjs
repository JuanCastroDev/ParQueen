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
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'exit', 'after-unavailable', 'reconcile', 'observation', 'terminal']);
  }, 60000);
  it('lets B use only the LATEST A attempt, never an older verified receipt', async () => {
    const s = setup();
    const a = await runA(s);
    expect(a.status).toBe('verified');
    expect((await R.inspect(inputB(), s.deps)).expected.prerequisites.predecessorReceiptSha256).toMatch(/^[0-9a-f]{64}$/);
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    for (const status of ['failed', 'not-applied']) {
      const later = j.reserve({ decisionId: `later-a-${status}-0001`, operation: 'A', resolves: j.blocking().map(x => x.id), intent: { before: {}, beforeSha256: 'x' } });
      if (status === 'failed') {
        j.append(later.attemptId, 'launch', {}, later.token);
        j.observe(later.attemptId, { afterSha256: 'z', problems: ['x'], receiptSha256: null }, later.token);
        j.finish(later.attemptId, 'failed', { problems: ['x'] }, later.token);
      } else j.finish(later.attemptId, status, { launched: false }, later.token);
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
  it('Stage 3 D5: a non-zero exit with a cloud operation still running is unresolved, and the late write fails it on reconcile', async () => {
    const cloud = fakeCloud();
    const s = setup({ cloud, launch: fakeCli(cloud, { skipDeploy: true, result: { code: 1, signal: null }, afterHook: async () => { cloud.startOperation('sendMessage'); } }) });
    const a = await runA(s);
    expect(a.status).toBe('unresolved');
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'exit', 'pending-operation']);
    expect(await refusal(runA(setup({ cloud, stateDir: s.deps.stateDir })))).toBe('journal-unresolved');
    expect((await R.reconcile({ attempt: a.attemptId, processGone: false }, s.deps)).status).toBe('unresolved');
    cloud.completeOperation('sendMessage');
    const r = await R.reconcile({ attempt: a.attemptId, processGone: false }, s.deps);
    expect(r.status).toBe('failed');
    expect(R.status(s.deps).blocking).toEqual([a.attemptId]);
    expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
  }, 60000);
  it('an operation that ran on the target and ended in error, with production unchanged, is failed, never not-applied', async () => {
    const cloud = fakeCloud();
    const s = setup({ cloud, launch: fakeCli(cloud, { skipDeploy: true, result: { code: 1, signal: null }, afterHook: async () => { cloud.startOperation('sendMessage'); cloud.failOperation('sendMessage', 9); } }) });
    const a = await runA(s);
    expect(a.status).toBe('failed');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('calls a clean exit with nothing changed "not applied" only after a settled second read with no operation', async () => {
    const cloud = fakeCloud();
    const s = setup({ cloud, behaviour: { skipDeploy: true } });
    let slept = 0; s.deps.sleep = async (ms) => { slept = ms; };
    const a = await runA(s);
    expect(a.status).toBe('not-applied');
    expect(slept).toBe(P.LIMITS.noWriteSettleMs);
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'exit', 'no-write', 'terminal']);
    // The same, but the write lands during the settle interval: unresolved, not not-applied.
    const cloud2 = fakeCloud();
    const s2 = setup({ cloud: cloud2, behaviour: { skipDeploy: true } });
    s2.deps.sleep = async () => { cloud2.deploy('sendMessage', { hash: 'c'.repeat(40), upload: Buffer.alloc(0) }); };
    expect((await runA(s2)).status).toBe('unresolved');
  }, 60000);
  it('leaves the outcome unresolved when the operations listing cannot be read', async () => {
    const s = setup({ behaviour: { skipDeploy: true } });
    const real = s.deps.live.operations; let armed = false;
    s.deps.live = { ...s.deps.live, operations: async (r) => { if (armed) throw Object.assign(new Error('x'), { code: 'metadata-status' }); return real(r); } };
    const run = s.deps.launch; s.deps.launch = async (...x) => { const out = await run(...x); armed = true; return out; };
    expect((await runA(s)).status).toBe('unresolved');
  }, 60000);
  it('reconcile never invents an exit: after a crash with an operation running it stays unresolved even with --process-gone', async () => {
    const cloud = fakeCloud(); const s = setup({ cloud });
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    const before = await s.deps.live.stableSnapshot();
    const target = before.snapshot.functions.find(f => f.id === 'sendMessage').name;
    const { attemptId, token } = j.reserve({ decisionId: 'crash-op-decision', operation: 'A', intent: { before: before.snapshot, beforeSha256: before.sha256, targetName: target, expected: {}, predictedHash: 'x', manifest: { entries: [] } } });
    j.append(attemptId, 'launch', {}, token);
    cloud.startOperation('sendMessage');
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    expect(stages(s.deps, attemptId)).toEqual(['intent', 'launch', 'reconcile', 'pending-operation']);
  }, 60000);
  it('refuses before any launch when the journal cannot be written', async () => {
    const stateDir = tmp(); writeFileSync(join(stateDir, 'journal-simulation'), 'not a directory');
    const s = setup({ stateDir });
    expect(await refusal(runA(s))).toBeTruthy();
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
});

describe('G06 round 2: clocks crossing and interleaved workers', () => {
  it('refuses at dispatch when the device proof expired after preparation', async () => {
    const s = setup();
    const p = signDeviceProof(key, { now: t, override: { expiresAt: new Date(t + 90_000).toISOString() } }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    let calls = 0; const base = s.deps.github;
    s.deps.github = async (path) => { if (path.endsWith('/ParQueen/branches/main') && ++calls === 2) t += 5 * 60 * 1000; return base(path); };
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('proof-stale');
    expect(s.cloud.state.mutations).toBe(0);
    expect(R.status(s.deps).attempts.map(a => a.status)).toEqual(['not-applied']);
  }, 60000);
  it('refuses at dispatch when founder evidence expired after preparation', async () => {
    const s = setup({ now: t0 + 7 * 86400000 - 120_000 });
    const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    let calls = 0; const base = s.deps.github;
    s.deps.github = async (path) => { if (path.endsWith('/ParQueen/branches/main') && ++calls === 2) t += 10 * 60 * 1000; return base(path); };
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('founder-evidence');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('re-reads the latest A under the journal lock: an A attempt interleaved after B prepared stops B', async () => {
    const s = setup();
    expect((await runA(s)).status).toBe('verified');
    const ins = await R.inspect(inputB(), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    const realUserEnv = s.deps.userEnv; let done = false;
    s.deps.userEnv = async (...a) => {
      if (!done) { done = true; const later = j.reserve({ decisionId: 'interleaved-a-0001', operation: 'A', intent: { before: {}, beforeSha256: 'x' } }); j.finish(later.attemptId, 'not-applied', { launched: false }, later.token); }
      return realUserEnv(...a);
    };
    expect(await refusal(R.execute({ ...inputB(), decision }, s.deps))).toBe('predecessor-missing');
    expect(s.launch.calls.length).toBe(1);
    expect(R.status(s.deps).attempts.map(a => a.operation)).toEqual(['A', 'A']);
  }, 60000);
});
