// Part of the Functions deploy runner suite; shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Stage 5 (verification freshness, W): the safety invariants (SAFETY-INVARIANTS.md), exercised at every state transition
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
// Where time can pass between preparation and the gate, and how to make it pass there.
const BOUNDARIES = {
  'inside the first trusted read, after GitHub sampled its Date': (s, ms) => {
    const base = s.deps.github; let k = 0;
    s.deps.github = async (p) => { const r = await base(p); if (p.endsWith('/ParQueen/branches/main') && ++k === 2) t += ms; return r; };
  },
  'during founder evidence verification': (s, ms) => {
    const base = s.deps.github; let k = 0;
    s.deps.github = async (p) => { const r = await base(p); if (p.endsWith('/pulls/10') && ++k === 2) t += ms; return r; };
  },
  'during the toolchain recheck': (s, ms) => { const base = s.deps.toolchain; s.deps.toolchain = async (o) => { const r = await base(o); if (o?.recheck) t += ms; return r; }; },
  'during the final inventory read': (s, ms) => { s.deps.live = { ...s.deps.live, stableSnapshot: counting(s.deps.live.stableSnapshot, 2, () => { t += ms; }) }; },
  'during the second trusted read': (s, ms) => {
    const base = s.deps.github; let k = 0;
    s.deps.github = async (p) => { if (p.endsWith('/ParQueen/branches/main') && ++k === 3) t += ms; return base(p); };
  },
  'during the final workflow verification': (s, ms) => {
    const base = s.deps.github; let k = 0;
    s.deps.github = async (p) => { const r = await base(p); if (p.includes(`head_sha=${repo.prs[11].head}`) && ++k === 2) t += ms; return r; };
  },
};

describe('Stage 5 W: verification freshness (S4-03)', () => {
  const req = which => P.REQUIRED_WORKFLOWS[which][0];
  const head = which => (which === 'source' ? repo.prs[10].head : repo.prs[11].head);
  // From the moment the final inventory read completes, GitHub shows `runs(sha)` for that head.
  const afterInventory = (s, which, runs, jobs = {}) => {
    let late = false;
    s.deps.live = { ...s.deps.live, stableSnapshot: counting(s.deps.live.stableSnapshot, 2, () => { late = true; }) };
    const base = s.deps.github; const sha = head(which);
    const alt = fakeGithub(repo, clock, { workflows: { [sha]: () => runs }, jobs });
    s.deps.github = async (p) => (late && (p.includes(`head_sha=${sha}`) || /\/actions\/runs\/\d+\/jobs/.test(p)) ? alt(p) : base(p));
  };
  for (const which of ['source', 'plan']) {
    for (const [what, over] of [['failed', { conclusion: 'failure' }], ['cancelled', { conclusion: 'cancelled' }], ['queued', { status: 'queued', conclusion: null }],
      ['in progress', { status: 'in_progress', conclusion: null }]]) {
      it(`a newer ${what} ${which} run that appears during the final inventory read refuses with zero launches`, async () => {
        const { s, result } = await timed({}, x => afterInventory(x, which, [...passingRuns(head(which)), workflowRun(head(which), req(which).path, req(which).event, over)]));
        expect(result).toBe('workflow-not-successful');
        expect(s.launch.calls.length).toBe(0);
        expect(s.cloud.state.mutations).toBe(0);
      }, 60000);
    }
  }
  it('a newer run whose required step failed refuses; a newer successful run, or a re-run attempt of the same run, supersedes the verified evidence', async () => {
    const sha = head('source'); const q = req('source');
    const stepFails = new Proxy({}, { get: (_, id) => (run => passingJobs(run, { stepConclusion: st => (st === q.steps[0] && String(run.id) === String(id) && run.newest ? 'failure' : 'success') })) });
    let r = await timed({}, x => { const runs = passingRuns(sha); afterInventory(x, 'source', [...runs, workflowRun(sha, q.path, q.event, { newest: true })], stepFails); });
    expect(r.result).toBe('workflow-step');
    r = await timed({}, x => afterInventory(x, 'source', [...passingRuns(sha), workflowRun(sha, q.path, q.event)]));
    expect(r.result).toBe('workflow-superseded');
    // The same run id, attempt 2 (a re-run that also passed): not the evidence that was verified.
    r = await timed({}, x => {
      let late = false;
      x.deps.live = { ...x.deps.live, stableSnapshot: counting(x.deps.live.stableSnapshot, 2, () => { late = true; }) };
      const base = x.deps.github;
      x.deps.github = async (p) => {
        const out = await base(p);
        if (late && p.includes(`head_sha=${sha}`)) {
          const runs = out.body.workflow_runs.map(w => (w.path === q.path && w.event === q.event ? workflowRun(sha, q.path, q.event, { id: w.id, run_attempt: 2 }) : w));
          return { ...out, body: { ...out.body, workflow_runs: runs } };
        }
        return out;
      };
    });
    expect(r.result).toBe('workflow-superseded');
    expect(r.s.launch.calls.length).toBe(0);
  }, 120000);
  it('ambiguous results refuse: a run with no attempt number, two runs with one id, a job from another attempt', async () => {
    const sha = head('source'); const q = req('source');
    const noAttempt = workflowRun(sha, q.path, q.event, { run_attempt: undefined });
    let r = await timed({}, x => afterInventory(x, 'source', [...passingRuns(sha), noAttempt]));
    expect(r.result).toBe('workflow-ambiguous');
    const runs = passingRuns(sha); const dup = { ...runs.find(w => w.path === q.path && w.event === q.event) };
    r = await timed({}, x => afterInventory(x, 'source', [...runs, dup]));
    expect(r.result).toBe('workflow-ambiguous');
    const runs2 = passingRuns(sha); const mine = runs2.find(w => w.path === q.path && w.event === q.event);
    r = await timed({}, x => afterInventory(x, 'source', runs2, { [mine.id]: run => passingJobs(run).map(j => ({ ...j, run_attempt: 2 })) }));
    expect(r.result).toBe('workflow-ambiguous');
    expect(r.s.cloud.state.mutations).toBe(0);
  }, 120000);
  it('preparation and dispatch read the same evidence: with nothing changed, the run, attempt and job ids match and the launch proceeds', async () => {
    const { s, result } = await timed({});
    expect(result).toBe('verified');
    expect(s.launch.calls.length).toBe(1);
  }, 60000);
});

