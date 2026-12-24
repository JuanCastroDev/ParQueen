// Part of the Functions deploy runner suite; shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Stage 5 (recovery integrity, R): the safety invariants (SAFETY-INVARIANTS.md), exercised at every state transition
// and timing boundary, not only at the reproductions Codex supplied.
//   R  recovery integrity      (S4-01): a launched attempt stays unresolved without affirmative proof.
//   T  authorization expiry    (S4-02): no dispatch or gate admission after any deadline less the margin.
//   W  verification freshness  (S4-03): only the current, exactly bound workflow evidence authorizes.
// Every case runs against disposable repositories, ephemeral keys and a fake cloud. Time is the
// shared fake clock (the simulated monotonic clock follows it), so every timing case is exact.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as R from './functions-single-deploy.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import {
  makeKey, buildCanonical, fakeCloud, fakeCli, simDeps, signDecision, signDeviceProof, fakeGithub, tmp,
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

// S6-R1 (Stage 6). A history without a launch record never proves that nothing launched: the launch
// record may be what was lost. These cases start from a REAL simulated run and use the bytes its
// journal held at the instant after the gate admitted the CLI (what a crash there leaves on disk).
describe('Stage 6 R: an intent-only history is never proof that nothing launched (S6-R1)', () => {
  const TAIL = ['002-session-consumed.json', '001-launch.json'];
  const STAGE_FILES = ['intent', 'launch', 'session-consumed'];
  async function admittedThenCrashed() {
    const crashed = tmp('pqfd-crash-');
    let live;
    const s = setup({ behaviour: { skipDeploy: true, afterHook: async () => {
      cpSync(join(live.deps.stateDir, 'journal-simulation'), join(crashed, 'journal-simulation'), { recursive: true });
    } } });
    live = s;
    const p = signDeviceProof(key, { now: t }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const { attemptId } = await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps);
    return { crashed, attemptId };
  }
  // A restarted runner over a copy of the crashed journal, minus the named record files. It sees the
  // exact production state the intent recorded: a stale, unchanged view with no operation.
  function restart({ crashed, attemptId }, lost = []) {
    const s = setup({ stateDir: tmp('pqfd-restart-') });
    cpSync(join(crashed, 'journal-simulation'), join(s.deps.stateDir, 'journal-simulation'), { recursive: true });
    const dir = join(s.deps.stateDir, 'journal-simulation', 'attempts', attemptId);
    const intent = journalOf(s).records(attemptId)[0];
    s.deps.live = { ...s.deps.live, stableSnapshot: async () => ({ snapshot: intent.before, sha256: intent.beforeSha256 }), operations: async () => [] };
    for (const f of lost) renameSync(join(dir, f), join(s.deps.stateDir, f));
    return { s, dir };
  }
  async function expectFenced(s, attemptId) {
    expect(R.status(s.deps)).toMatchObject({ blocking: [attemptId], lock: attemptId });
    expect(stages(s, attemptId)).not.toContain('terminal');
    const p = signDeviceProof(key, { now: t }).text;
    expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: '{}' }, s.deps))).toBe('journal-unresolved');
    // The fence is the unresolved attempt itself, not only the lock file: without the lock a fresh,
    // unused decision still cannot reserve.
    const j = journalOf(s);
    const reserve = () => { try { j.reserve({ decisionId: 'fresh-competing-0001', operation: 'A', intent: { before: {}, beforeSha256: 'x' } }); } catch (e) { return e.code; } return 'reserved'; };
    expect(reserve()).toBe('journal-locked');
    unlinkSync(join(s.deps.stateDir, 'journal-simulation', 'LOCK'));
    expect(reserve()).toBe('journal-unresolved');
    expect(s.launch.calls.length).toBe(0);
    expect(s.cloud.state.mutations).toBe(0);
  }

  it('an admitted, crashed run stays unresolved and fenced with 0, 1 or 2 tail records lost, with and without --process-gone, however often it is reconciled', async () => {
    const run = await admittedThenCrashed();
    for (const processGone of [true, false]) for (const lost of [0, 1, 2]) {
      const { s } = restart(run, TAIL.slice(0, lost));
      const left = STAGE_FILES.slice(0, 3 - lost);
      expect(stages(s, run.attemptId)).toEqual(left);
      // While a launch record remains, reconcile first wants the operator's --process-gone.
      const asks = !processGone && lost < 2;
      for (let i = 0; i < 3; i++) {
        const go = R.reconcile({ attempt: run.attemptId, processGone }, s.deps);
        if (asks) expect(await refusal(go)).toBe('reconcile-process-unknown');
        else expect(await go).toMatchObject({ status: 'unresolved', attemptId: run.attemptId });
      }
      expect(stages(s, run.attemptId)).toEqual([...left, ...(asks ? [] : Array(3).fill(['reconcile', 'after-unchanged']).flat())]);
      await expectFenced(s, run.attemptId);
    }
  }, 120000);
  it('elapsed time never clears an intent-only history, and every production view keeps it unresolved: unavailable, running, ended, changed', async () => {
    const run = await admittedThenCrashed();
    const target = o => ({ name: 'projects/p/locations/l/operations/op-1', target: null, createTime: new Date().toISOString(), errorCode: null, ...o });
    const views = [
      ['after-unchanged', () => {}],
      ['after-unavailable', live => { live.operations = async () => { throw Object.assign(new Error('x'), { code: 'operations-unavailable' }); }; }],
      ['pending-operation', (live, name) => { live.operations = async () => [target({ target: name, done: false })]; }],
      ['ambiguous-operation', (live) => { live.operations = async () => [target({ done: true })]; }],
      ['observation', (live, name) => { live.operations = async () => [target({ target: name, done: true, errorCode: 9 })]; }],
      ['observation', (live) => { live.stableSnapshot = async () => ({ snapshot: {}, sha256: 'e'.repeat(64) }); }],
    ];
    for (const [stage, change] of views) {
      const { s } = restart(run, TAIL);
      t += 30 * 24 * 60 * 60 * 1000;
      change(s.deps.live, journalOf(s).records(run.attemptId)[0].targetName);
      for (let i = 0; i < 2; i++) expect((await R.reconcile({ attempt: run.attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
      expect(stages(s, run.attemptId)).toEqual(['intent', 'reconcile', stage, 'reconcile', stage]);
      await expectFenced(s, run.attemptId);
    }
  }, 120000);
  it('interrupted or partial losses at the launch boundary are refused as damaged, never read as "not launched"', async () => {
    const run = await admittedThenCrashed();
    const cases = [
      // The launch record's write was interrupted: an empty or truncated file, nothing after it.
      ['journal-corrupt', TAIL, dir => writeFileSync(join(dir, '001-launch.json'), '')],
      ['journal-corrupt', TAIL, dir => writeFileSync(join(dir, '001-launch.json'), '{"environment":"simulation","attemptId"')],
      // The launch record is lost but the consumption record survives.
      ['journal-gap', ['001-launch.json'], () => {}],
      // The intent is lost too, or the whole attempt directory is, while the ledger still names it.
      ['journal-transition', [...TAIL, '000-intent.json'], () => {}],
      ['journal-ledger', TAIL, (dir, s) => renameSync(dir, join(s.deps.stateDir, 'lost-attempt'))],
    ];
    for (const [code, lost, damage] of cases) {
      const { s, dir } = restart(run, lost);
      damage(dir, s);
      for (const processGone of [true, false]) expect(await refusal(R.reconcile({ attempt: run.attemptId, processGone }, s.deps))).toBe(code);
      expect(() => R.status(s.deps)).toThrow(new RegExp(code));
      const p = signDeviceProof(key, { now: t }).text;
      expect(await refusal(R.execute({ ...inputA({ deviceProof: p }), decision: '{}' }, s.deps))).toBe(code);
      expect(existsSync(join(s.deps.stateDir, 'journal-simulation', 'LOCK'))).toBe(true);
      expect(s.launch.calls.length).toBe(0);
    }
  }, 120000);
  it('a refusal the runner records before the launch is still not-applied: it is durable, replays, releases a lock left by a crash, and lets a new attempt run', async () => {
    const s = setup();
    // Valid at preparation, inside the dispatch margin at the handoff: execute refuses before launch.
    const short = signDeviceProof(key, { now: t, override: { expiresAt: new Date(t + 90_000).toISOString() } }).text;
    const ins = await R.inspect(inputA({ deviceProof: short }), s.deps);
    const lockPath = join(s.deps.stateDir, 'journal-simulation', 'LOCK');
    expect(await refusal(R.execute({ ...inputA({ deviceProof: short }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps))).toBe('deadline-at-dispatch');
    const [{ id, status }] = R.status(s.deps).attempts;
    expect(status).toBe('not-applied');
    expect(stages(s, id)).toEqual(['intent', 'terminal']);
    const [intent, terminal] = journalOf(s).records(id);
    expect(terminal).toMatchObject({ status: 'not-applied', launched: false, resolvedBy: null, reason: 'deadline-at-dispatch' });
    expect(s.launch.calls.length).toBe(0);
    // The runner died after its terminal record and before it released the lock.
    writeFileSync(lockPath, JSON.stringify({ token: intent.token, attemptId: id, operation: 'A' }));
    for (let i = 0; i < 2; i++) expect(await R.reconcile({ attempt: id, processGone: i === 0 }, s.deps)).toMatchObject({ status: 'not-applied', already: true });
    expect(existsSync(lockPath)).toBe(false);
    const p = signDeviceProof(key, { now: t }).text;
    const next = await R.inspect(inputA({ deviceProof: p }), s.deps);
    expect((await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(next.expected, key, { now: t }).text }, s.deps)).status).toBe('verified');
    expect(s.cloud.state.mutations).toBe(1);
  }, 120000);
});
