// Part of the Functions deploy runner suite; shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Stage 5 (authorization expiry before launch, T): the safety invariants (SAFETY-INVARIANTS.md), exercised at every state transition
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

describe('Stage 5 T: authorization expiry at every boundary (S4-02)', () => {
  for (const [name, advance] of Object.entries(BOUNDARIES)) {
    it(`time spent ${name} is charged: below the budget launches, at or over it refuses before launch with zero writes`, async () => {
      const ok = await timed({}, s => advance(s, BUDGET - 1));
      expect(ok.result).toBe('verified');
      for (const ms of [BUDGET]) {
        const r = await timed({}, s => advance(s, ms));
        expect(r.result).toBe('deadline-at-dispatch');
        expect(r.s.launch.calls.length).toBe(0);
        expect(r.s.cloud.state.mutations).toBe(0);
        expect(R.status(r.s.deps).attempts.map(a => a.status)).toEqual(['not-applied']);
      }
    }, 120000);
  }
});
