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
  readRepo, tmp, g, storedZip, walkUpload, PID, passingRuns, workflowRun,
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
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'after-unavailable', 'reconcile', 'observation', 'terminal']);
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
    // Stage 5 (S4-01): this case used to end "not-applied". A launch-only history is exactly what a
    // lost final record leaves behind (Codex tail-probe), so --process-gone is no proof: unresolved.
    const r = await R.reconcile({ attempt: attemptId, processGone: true }, s.deps);
    expect(r.status).toBe('unresolved');
    expect(R.status(s.deps).blocking).toEqual([attemptId]);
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
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'pending-operation']);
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
  // S4-01 (Stage 4): this case replaces "not applied after a settled second read". Empty reads and
  // elapsed time are no proof once the predeploy gate opened.
  it('S4-01: a clean exit with nothing visible after the gate opened stays unresolved; empty reads and time are no proof', async () => {
    const cloud = fakeCloud();
    const s = setup({ cloud, behaviour: { skipDeploy: true } });
    const a = await runA(s);
    expect(a.status).toBe('unresolved');
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'after-unchanged']);
    t += 24 * 60 * 60 * 1000; // a day later, still nothing visible: still unresolved
    expect((await R.reconcile({ attempt: a.attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    expect(await refusal(runA(setup({ cloud, stateDir: s.deps.stateDir })))).toBe('journal-unresolved');
    expect(s.launch.calls.length).toBe(1);
  }, 60000);
  it('S4-01: a write that becomes visible only after the outcome read (stale listings) is never cleared, and fails once it surfaces', async () => {
    const cloud = fakeCloud();
    const s = setup({ cloud, behaviour: { skipDeploy: true, result: { code: 1, signal: null } } });
    const a = await runA(s);
    expect(a.status).toBe('unresolved');
    expect((await R.reconcile({ attempt: a.attemptId, processGone: false }, s.deps)).status).toBe('unresolved');
    expect((await R.reconcile({ attempt: a.attemptId, processGone: false }, s.deps)).status).toBe('unresolved');
    // The delayed effect lands: the operation appears and production changes.
    cloud.startOperation('sendMessage'); cloud.completeOperation('sendMessage');
    const r = await R.reconcile({ attempt: a.attemptId, processGone: false }, s.deps);
    expect(r.status).toBe('failed');
    expect(R.status(s.deps).blocking).toEqual([a.attemptId]);
    expect(s.launch.calls.length).toBe(1);
  }, 60000);
  it('S4-01: an operation the provider lists without a target is ambiguous, pending or finished, whether or not the gate opened', async () => {
    const untarget = (cloud) => { for (const o of cloud.ops.values()) delete o.metadata.target; };
    // Gate opened, operation running without a target.
    const c1 = fakeCloud();
    const s1 = setup({ cloud: c1, launch: fakeCli(c1, { skipDeploy: true, result: { code: 1, signal: null }, afterHook: async () => { c1.startOperation('sendMessage'); untarget(c1); } }) });
    const a1 = await runA(s1);
    expect(a1.status).toBe('unresolved');
    expect(stages(s1.deps, a1.attemptId).at(-1)).toBe('ambiguous-operation');
    // Gate never opened (the CLI stopped before the hook), but a finished operation without a target exists.
    const c2 = fakeCloud();
    const noHook = async () => { c2.startOperation('sendMessage'); c2.failOperation('sendMessage', 9); untarget(c2); return { code: 1, signal: null }; };
    const s2 = setup({ cloud: c2, launch: Object.assign(noHook, { calls: [] }) });
    const a2 = await runA(s2);
    expect(a2.status).toBe('unresolved');
    expect(stages(s2.deps, a2.attemptId)).toEqual(['intent', 'launch', 'exit', 'ambiguous-operation']);
  }, 60000);
  it('S4-01: "not applied" after a launch only with positive proof: the gate never opened and its session is closed', async () => {
    const cloud = fakeCloud();
    const stopsBeforeHook = Object.assign(async () => ({ code: 1, signal: null }), { calls: [] });
    const s = setup({ cloud, launch: stopsBeforeHook });
    const a = await runA(s);
    expect(a.status).toBe('not-applied');
    expect(stages(s.deps, a.attemptId)).toEqual(['intent', 'launch', 'exit', 'no-write', 'terminal']);
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    expect(j.records(a.attemptId).find(r => r.stage === 'no-write').evidence).toMatchObject({ sessionConsumed: false, sessionClosed: 'exit-recorded', operationsOnTarget: 0, ambiguousOperations: 0 });
    expect(cloud.state.mutations).toBe(0);
  }, 60000);
  // Stage 5: renamed. The old title also claimed "before it opened, --process-gone closes it", which
  // a lost record makes unsafe (no body assertion changed).
  it('S4-01: a crash after the gate opened stays unresolved even with --process-gone, however often it is reconciled', async () => {
    const s = setup();
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    const before = await s.deps.live.stableSnapshot();
    const target = before.snapshot.functions.find(f => f.id === 'sendMessage').name;
    const { attemptId, token } = j.reserve({ decisionId: 'crash-gate-decision', operation: 'A', intent: { before: before.snapshot, beforeSha256: before.sha256, targetName: target, expected: {}, predictedHash: 'x', manifest: { entries: [] } } });
    j.append(attemptId, 'launch', {}, token);
    j.append(attemptId, 'session-consumed', {}, token);
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    expect(stages(s.deps, attemptId)).toEqual(['intent', 'launch', 'session-consumed', 'reconcile', 'after-unchanged', 'reconcile', 'after-unchanged']);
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

// S4-02 (Stage 4): every deadline must hold at the dispatch boundary, measured AFTER the slow work.
// Time moves while the final production snapshot is read (the last slow step before launch).
describe('S4-02: deadlines hold through dispatch', () => {
  const advanceDuringFinalSnapshot = (s, ms) => {
    const real = s.deps.live.stableSnapshot; let n = 0;
    s.deps.live = { ...s.deps.live, stableSnapshot: async (...x) => { const out = await real(...x); if (++n === 2) t += ms; return out; } };
  };
  const zeroLaunches = (s) => {
    expect(s.launch.calls.length).toBe(0);
    expect(s.cloud.state.mutations).toBe(0);
    expect(R.status(s.deps).attempts.map(a => a.status)).toEqual(['not-applied']);
  };
  for (const [name, make] of [
    ['the device proof', () => ({ deviceProof: signDeviceProof(key, { now: t, override: { expiresAt: new Date(t + 4 * 60_000).toISOString() } }).text })],
    ['the decision', () => ({ lifetimeMs: 4 * 60_000 })],
    ['the HOLD exception', () => ({ hold: { expiresAt: new Date(t + 4 * 60_000).toISOString() } })],
  ]) {
    it(`refuses with zero launches when ${name} expires while the final snapshot is read`, async () => {
      const s = setup();
      const o = make();
      const p = o.deviceProof || proof();
      const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
      const decision = signDecision(ins.expected, key, { now: t, ...(o.lifetimeMs ? { lifetimeMs: o.lifetimeMs } : {}), ...(o.hold ? { hold: o.hold } : {}) }).text;
      advanceDuringFinalSnapshot(s, 5 * 60_000);
      expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('deadline-at-dispatch');
      zeroLaunches(s);
    }, 60000);
  }
  it('refuses with zero launches when founder evidence expires while the final snapshot is read', async () => {
    const s = setup({ now: t0 + 7 * 86400000 - 6 * 60_000 });
    const p = proof();
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    advanceDuringFinalSnapshot(s, 5 * 60_000);
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('deadline-at-dispatch');
    zeroLaunches(s);
  }, 60000);
  it('the Stage 4 clock case: a proof valid at the main read but expiring 90 s later never reaches the launch', async () => {
    const s = setup();
    const p = signDeviceProof(key, { now: t, override: { expiresAt: new Date(t + 90_000).toISOString() } }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const decision = signDecision(ins.expected, key, { now: t }).text;
    advanceDuringFinalSnapshot(s, 5 * 60_000);
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('deadline-at-dispatch');
    zeroLaunches(s);
  }, 60000);
  it('refuses with zero launches when trusted time is missing or goes backwards at the final read', async () => {
    for (const mode of ['missing', 'backwards']) {
      const s = setup();
      const p = proof();
      const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
      const decision = signDecision(ins.expected, key, { now: t }).text;
      let calls = 0; const base = s.deps.github;
      s.deps.github = async (path) => {
        const r = await base(path);
        if (path.endsWith('/ParQueen/branches/main') && ++calls === 3) {
          if (mode === 'missing') return { ...r, date: '' };
          return { ...r, date: new Date(t - 60_000).toUTCString() };
        }
        return r;
      };
      expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe(mode === 'missing' ? 'clock' : 'clock-uncertain');
      zeroLaunches(s);
    }
  }, 120000);
  it('the predeploy gate refuses once the dispatch budget is spent: the CLI stops before any write and the attempt is not applied', async () => {
    let mono = 0;
    const cloud = fakeCloud();
    const s = setup({ cloud, behaviour: { before: async () => { mono += 2 * 60 * 60_000; } } });
    s.deps.monotonic = () => mono;
    const a = await runA(s);
    expect(a.status).toBe('not-applied');
    expect(cloud.state.mutations).toBe(0);
    const j = openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
    const recs = j.records(a.attemptId);
    expect(recs.map(r => r.stage)).toEqual(['intent', 'launch', 'exit', 'no-write', 'terminal']);
    expect(recs.find(r => r.stage === 'exit')).toMatchObject({ hookConsumed: false, consumeRefusedLate: true });
  }, 60000);
});

// S4-03 (Stage 4): the required workflow results are re-read inside the reservation, immediately
// before dispatch. A newer failed, cancelled or still-running run after preparation stops the launch.
describe('S4-03: required workflow results are rechecked inside the reservation', () => {
  const runsPath = sha => `/repos/${P.REPOSITORY}/actions/runs?head_sha=${sha}&per_page=100`;
  for (const [which, over] of [['source', { conclusion: 'failure' }], ['source', { conclusion: 'cancelled' }], ['plan', { status: 'in_progress', conclusion: null }]]) {
    it(`refuses with zero launches when a newer ${which} gate run is ${over.conclusion || over.status} after preparation`, async () => {
      const s = setup();
      const p = proof();
      const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
      const decision = signDecision(ins.expected, key, { now: t }).text;
      const sha = which === 'source' ? repo.prs[10].head : repo.prs[11].head;
      const req = P.REQUIRED_WORKFLOWS[which][0];
      let calls = 0; const base = s.deps.github;
      s.deps.github = async (path) => {
        if (path === runsPath(sha) && ++calls === 2) {
          const runs = [...passingRuns(sha), workflowRun(sha, req.path, req.event, over)];
          return { status: 200, date: new Date(t).toUTCString(), body: { total_count: runs.length, workflow_runs: runs } };
        }
        return base(path);
      };
      expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps))).toBe('workflow-not-successful');
      expect(calls).toBe(2);
      expect(s.launch.calls.length).toBe(0);
      expect(s.cloud.state.mutations).toBe(0);
    }, 60000);
  }
});
