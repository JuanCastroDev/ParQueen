// Part of the Functions deploy runner suite; shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Stage 5 (authorization expiry at the gate, T): the safety invariants (SAFETY-INVARIANTS.md), exercised at every state transition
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

// T: a whole-second start so GitHub's Date names the exact instant, and a device proof that leaves
// a 4 s budget: expiry 125 s after the start, less the 120 s margin, less 1 s of Date resolution.
const W = Math.ceil(t0 / 1000) * 1000 + 1000;
const BUDGET = 125_000 - P.LIMITS.dispatchMarginMs - P.LIMITS.trustedDateResolutionMs;
async function timed(o, at) {
  const s = setup({ now: W, ...o });
  const p = signDeviceProof(key, { now: W, override: { expiresAt: new Date(W + 125_000).toISOString() } }).text;
  const { expected } = await R.inspect(inputA({ deviceProof: p }), s.deps);
  const decision = signDecision(expected, key, { now: W, ...(o.decision || {}) }).text;
  if (at) at(s);
  let result;
  try { result = (await R.execute({ ...inputA({ deviceProof: p }), decision }, s.deps)).status; } catch (e) { result = e.code; }
  return { s, result };
}
const counting = (fn, n, effect) => { let k = 0; return async (...x) => { const out = await fn(...x); if (++k === n) effect(); return out; }; };

describe('Stage 5 T: authorization expiry at the predeploy gate (S4-02)', () => {
  it('time spent in CLI start-up is charged at the gate: below the budget it admits, at the budget (equality) or over it the gate refuses and nothing is written', async () => {
    const start = ms => ({ behaviour: { before: async () => { t += ms; } } });
    expect((await timed(start(BUDGET - 1))).result).toBe('verified');
    for (const ms of [BUDGET]) {
      const r = await timed(start(ms));
      expect(r.result).toBe('not-applied');
      expect(r.s.cloud.state.mutations).toBe(0);
      const exit = journalOf(r.s).records(R.status(r.s.deps).attempts[0].id).find(x => x.stage === 'exit');
      expect(exit).toMatchObject({ consumeRefusedLate: true, consumeAttempts: 0, admissions: 0, hookConsumed: false, gateClosed: true });
    }
  }, 120000);
  for (const [name, o] of [
    ['the decision', { decision: { lifetimeMs: 125_000 } }],
    ['the HOLD exception', { decision: { hold: { expiresAt: new Date(W + 125_000).toISOString() } } }],
  ]) {
    it(`${name} binds the gate like the device proof: at its budget the gate refuses`, async () => {
      const r = await timed({ ...o, behaviour: { before: async () => { t += BUDGET; } } });
      expect(r.result).toBe('not-applied');
      expect(r.s.cloud.state.mutations).toBe(0);
    }, 60000);
  }
  it('founder evidence binds the gate: with its expiry 125 s away the gate refuses at the budget', async () => {
    const now = t0 + 7 * 24 * 3600_000 - 125_000;
    const budget = BUDGET + (now % 1000);
    const s = setup({ now, behaviour: { before: async () => { t += budget; } } });
    const p = signDeviceProof(key, { now: t }).text;
    const ins = await R.inspect(inputA({ deviceProof: p }), s.deps);
    const a = await R.execute({ ...inputA({ deviceProof: p }), decision: signDecision(ins.expected, key, { now: t }).text }, s.deps);
    expect(a.status).toBe('not-applied');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('a monotonic clock that goes backwards at the gate (Codex rollback) is refused, even with budget left', async () => {
    let offset = 0;
    const r = await timed({ behaviour: { before: async () => { offset = -1000; } } }, s => { s.deps.monotonic = () => t + offset; });
    expect(r.result).toBe('not-applied');
    expect(r.s.cloud.state.mutations).toBe(0);
  }, 60000);
  it('a wall clock that goes backwards, or clocks that disagree, or a non-finite reading at the gate are refused', async () => {
    for (const before of [async () => { t -= 1000; }]) {
      const r = await timed({ behaviour: { before } }, s => { s.deps.monotonic = () => 0; });
      expect(r.result).toBe('not-applied');
    }
    for (const mono of [() => NaN, null]) {
      let jump = 0;
      const r = await timed({ behaviour: { before: async () => { jump = P.LIMITS.clockAgreementMs + 1; } } },
        s => { s.deps.monotonic = mono || (() => t + jump); });
      expect(r.result).toBe(mono ? 'clock-uncertain' : 'not-applied');
      expect(r.s.cloud.state.mutations).toBe(0);
    }
  }, 60000);
  it('the journal append at the gate is charged: if the budget is spent by the time the record is written, the gate refuses and the written admission stays fenced', async () => {
    let armed = false; let samples = 0;
    const r = await timed({ behaviour: { before: async () => { armed = true; } } }, s => {
      s.deps.monotonic = () => { if (armed && ++samples === 2) t += BUDGET; return t; };
    });
    expect(r.result).toBe('unresolved');
    expect(r.s.cloud.state.mutations).toBe(0);
    const id = R.status(r.s.deps).attempts[0].id;
    expect(stages(r.s, id)).toEqual(['intent', 'launch', 'session-consumed', 'exit', 'after-unchanged']);
    expect(journalOf(r.s).records(id).find(x => x.stage === 'exit')).toMatchObject({ consumeAttempts: 1, admissions: 0, hookConsumed: false, consumeRefusedLate: true });
  }, 60000);
  it('GitHub time running ahead of what the local clocks measured is untrustworthy and refuses before launch', async () => {
    const r = await timed({}, s => {
      const base = s.deps.github; let k = 0;
      s.deps.github = async (p) => { const x = await base(p); if (p.endsWith('/ParQueen/branches/main') && ++k === 3) return { ...x, date: new Date(t + 60_000).toUTCString() }; return x; };
    });
    expect(r.result).toBe('clock-uncertain');
    expect(r.s.launch.calls.length).toBe(0);
  }, 60000);
});

