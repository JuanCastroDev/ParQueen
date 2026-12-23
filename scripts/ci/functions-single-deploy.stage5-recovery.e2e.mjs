// Part of the Functions deploy runner suite; shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Stage 5 (recovery integrity, R): the safety invariants (SAFETY-INVARIANTS.md), exercised at every state transition
// and timing boundary, not only at the reproductions Codex supplied.
//   R  recovery integrity      (S4-01): a launched attempt stays unresolved without affirmative proof.
//   T  authorization expiry    (S4-02): no dispatch or gate admission after any deadline less the margin.
//   W  verification freshness  (S4-03): only the current, exactly bound workflow evidence authorizes.
// Every case runs against disposable repositories, ephemeral keys and a fake cloud. Time is the
// shared fake clock (the simulated monotonic clock follows it), so every timing case is exact.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { mkdirSync, renameSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import {
  makeKey, buildCanonical, fakeCloud, fakeCli, simDeps, signDecision, signDeviceProof, passingRuns, workflowRun, passingJobs, fakeGithub,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000 });
const key = makeKey();
const t0 = Date.now();
let t = t0;
const clock = () => t;
let repo;
beforeAll(() => { repo = buildCanonical({ key, now: t0 }); }, 120000);

const inputA = (o = {}) => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: null, ...o });
function setup(o = {}) {
  t = o.now ?? t0;
  const cloud = o.cloud || fakeCloud();
  const launch = o.launch || fakeCli(cloud, o.behaviour);
  const deps = simDeps({ repo, cloud, key, clock, launch, github: o.github || fakeGithub(repo, clock, o.gh || {}), stateDir: o.stateDir });
  return { cloud, launch, deps };
}
const journalOf = s => openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
const stages = (s, id) => journalOf(s).records(id).map(r => r.stage);
async function refusal(promise) {
  try { await promise; } catch (e) { return e.code; }
  throw new Error('expected a refusal');
}
// A hand-made attempt, as a crashed runner leaves it: intent, launch, then whatever `after` writes.
async function crashedAttempt(s, after = []) {
  const j = journalOf(s);
  const before = await s.deps.live.stableSnapshot();
  const target = before.snapshot.functions.find(f => f.id === 'sendMessage').name;
  const { attemptId, token } = j.reserve({ decisionId: `crash-${Math.random().toString(16).slice(2, 12)}`, operation: 'A',
    intent: { before: before.snapshot, beforeSha256: before.sha256, targetName: target, expected: {}, predictedHash: 'x', manifest: { entries: [] } } });
  j.append(attemptId, 'launch', {}, token);
  for (const [stage, body] of after) j.append(attemptId, stage, body, token);
  return { j, attemptId, token, dir: join(s.deps.stateDir, 'journal-simulation', 'attempts', attemptId) };
}

describe('Stage 5 R: recovery integrity (S4-01)', () => {
  it('R-j (Codex tail-probe): a quarantined final session-consumed record leaves the attempt unresolved and fenced, even with --process-gone', async () => {
    const s = setup();
    const { attemptId, dir } = await crashedAttempt(s, [['session-consumed', {}]]);
    renameSync(join(dir, '002-session-consumed.json'), join(s.deps.stateDir, 'quarantine'));
    for (let i = 0; i < 3; i++) expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    expect(R.status(s.deps).blocking).toEqual([attemptId]);
    // A second reservation is fenced: no new attempt starts while this one is unresolved.
    const p = signDeviceProof(key, { now: t }).text;
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: '{}' }, s.deps))).toBe('journal-unresolved');
    expect(s.launch.calls.length).toBe(0);
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('R-c/R-d/R-h/R-l: every crash history without an exit record stays unresolved, with or without the gate having opened', async () => {
    for (const after of [[], [['session-consumed', {}]], [['session-consumed', {}], ['reconcile', { processGone: true }], ['after-unchanged', {}]]]) {
      const s = setup();
      const { attemptId } = await crashedAttempt(s, after);
      expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
      expect(stages(s, attemptId).at(-1)).toBe('after-unchanged');
      expect(R.status(s.deps).blocking).toEqual([attemptId]);
    }
  }, 60000);
  it('R-n: unavailable cloud observations after a crash keep the attempt unresolved', async () => {
    const s = setup();
    const { attemptId } = await crashedAttempt(s);
    s.deps.live = { ...s.deps.live, operations: async () => { throw Object.assign(new Error('x'), { code: 'operations-unavailable' }); } };
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    expect(stages(s, attemptId).at(-1)).toBe('after-unavailable');
  }, 60000);
  it('R-e: an interrupted (empty or truncated) record write is refused as corrupt by reconcile, status and execute, never read as absent', async () => {
    for (const bytes of ['', '{"environment":"simulation","attemptId"']) {
      const s = setup();
      const { attemptId, dir } = await crashedAttempt(s);
      writeFileSync(join(dir, '002-session-consumed.json'), bytes);
      expect(await refusal(R.reconcile({ attempt: attemptId, processGone: true }, s.deps))).toBe('journal-corrupt');
      expect(() => R.status(s.deps)).toThrow(/journal-corrupt/);
      const p = signDeviceProof(key, { now: t }).text;
      expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: '{}' }, s.deps))).toBe('journal-corrupt');
    }
  }, 60000);
  it('R-k: a lost session-consumed record with the exit record intact is detected (a gap, or an exit that admits without one)', async () => {
    // Real run: the gate opened, nothing visible, unresolved; then the consumption record is lost.
    const s = setup({ behaviour: { skipDeploy: true } });
    const p = signDeviceProof(key, { now: t }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const a = await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps);
    expect(a.status).toBe('unresolved');
    const dir = join(s.deps.stateDir, 'journal-simulation', 'attempts', a.attemptId);
    renameSync(join(dir, '002-session-consumed.json'), join(s.deps.stateDir, 'quarantine'));
    expect(await refusal(R.reconcile({ attempt: a.attemptId, processGone: true }, s.deps))).toMatch(/^journal-(gap|chain|transition)$/);
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('R-e: a failed consumption append (the record name occupied) never lets the CLI through and never ends not-applied', async () => {
    const cloud = fakeCloud();
    let s;
    const launch = fakeCli(cloud, { before: async () => {
      const root = join(s.deps.stateDir, 'journal-simulation', 'attempts');
      mkdirSync(join(root, readdirSync(root)[0], '002-session-consumed.json'));
    } });
    s = setup({ cloud, launch });
    const p = signDeviceProof(key, { now: t }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    let status;
    try { status = (await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps)).status; } catch (e) { status = e.code; }
    expect(status).not.toBe('not-applied');
    expect(status).not.toBe('verified');
    expect(cloud.state.mutations).toBe(0);
  }, 60000);
  it('R-i/R5: positive proof ends not-applied once; replay is idempotent; a second reservation then proceeds, while an unresolved one never relaunches', async () => {
    const cloud = fakeCloud();
    const stopsBeforeHook = Object.assign(async () => ({ code: 1, signal: null }), { calls: [] });
    const s = setup({ cloud, launch: stopsBeforeHook });
    const p = signDeviceProof(key, { now: t }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const a = await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps);
    expect(a.status).toBe('not-applied');
    const exit = journalOf(s).records(a.attemptId).find(r => r.stage === 'exit');
    expect(exit).toMatchObject({ gateClosed: true, consumeAttempts: 0, admissions: 0, hookConsumed: false });
    for (let i = 0; i < 2; i++) expect(await R.reconcile({ attempt: a.attemptId, processGone: true }, s.deps)).toMatchObject({ status: 'not-applied', already: true });
    s.deps.launch = fakeCli(cloud);
    const ins2 = await R.inspect(inputA({ deviceProof: p }), s.deps);
    expect((await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins2.expected, key, { now: t }).text }, s.deps)).status).toBe('verified');
    expect(cloud.state.mutations).toBe(1);
  }, 60000);
  it('R-g/R-o: a crash after admission stays unresolved through empty reads, then fails (never verifies) when the delayed write surfaces', async () => {
    const cloud = fakeCloud();
    const s = setup({ cloud, behaviour: { skipDeploy: true } });
    const p = signDeviceProof(key, { now: t }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const { attemptId } = await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps);
    // The runner died after admission: its exit record and everything after it never reached disk.
    const dir = join(s.deps.stateDir, 'journal-simulation', 'attempts', attemptId);
    for (const f of readdirSync(dir).filter(x => x >= '003')) renameSync(join(dir, f), join(s.deps.stateDir, `lost-${f}`));
    expect(stages(s, attemptId)).toEqual(['intent', 'launch', 'session-consumed']);
    t += 6 * 60 * 60 * 1000;
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    cloud.startOperation('sendMessage'); cloud.completeOperation('sendMessage');
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('failed');
    expect(R.status(s.deps).blocking).toEqual([attemptId]);
  }, 60000);
});

