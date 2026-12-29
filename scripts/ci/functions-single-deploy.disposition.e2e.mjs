// Part of the Functions deploy runner suite. FD-G2: abandoning an attempt whose outcome can never be
// established. Synthetic only: disposable repositories, throwaway keys and a fake cloud.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { join } from 'node:path';
import * as R from './functions-single-deploy.mjs';
import * as P from './functions-deploy-policy.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import { dispositionFromReport } from './functions-deploy-sign.mjs';
import {
  makeKey, envelope, buildCanonical, fakeCloud, fakeCli, simDeps, signDecision, signDeviceProof, fakeGithub, SIM_RUNNER,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000 });
const key = makeKey();
const t0 = Date.now();
const DAY = 24 * 60 * 60 * 1000;
let t = t0;
const clock = () => t;
let repo;
beforeAll(() => { repo = buildCanonical({ key, now: t0 }); }, 120000);

const inputA = () => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: signDeviceProof(key, { now: t }).text });
function setup(o = {}) {
  t = t0;
  const cloud = o.cloud || fakeCloud();
  const launch = o.launch || fakeCli(cloud, o.behaviour);
  const deps = simDeps({ repo, cloud, key, clock, launch, github: fakeGithub(repo, clock, o.github) });
  return { cloud, launch, deps };
}
const journalOf = s => openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' });
async function refusal(promise) {
  try { await promise; } catch (e) { return e.code; }
  return 'accepted';
}
// A crashed runner: the intent, then the launch record and whatever else `after` names (null: the
// process died before the launch).
async function crashed(s, after = []) {
  const j = journalOf(s);
  const before = await s.deps.live.stableSnapshot();
  const target = before.snapshot.functions.find(f => f.id === 'sendMessage').name;
  const { attemptId, token } = j.reserve({ decisionId: `crash-${Math.random().toString(16).slice(2, 12)}`, operation: 'A',
    intent: { runner: s.deps.runner, before: before.snapshot, beforeSha256: before.sha256, targetName: target, expected: {}, predictedHash: 'x', manifest: { entries: [] } } });
  if (after) {
    j.append(attemptId, 'launch', {}, token);
    for (const [stage, body] of after) j.append(attemptId, stage, body, token);
  }
  return { attemptId, token, target };
}
const report = (s, attempt) => R.dispose({ attempt, disposition: null }, s.deps);
const apply = (s, attempt, disposition) => R.dispose({ attempt, disposition }, s.deps);
// The founder's signature over one report, with an optional change made before signing.
function sign(r, { signer = key, change = p => p } = {}) {
  const payload = change(dispositionFromReport(r, { now: t }));
  return envelope(payload.schema, payload, signer.deploy || signer);
}
const statusOf = (s, id) => journalOf(s).status(id).status;
const recordCount = (s, id) => journalOf(s).records(id).length;

describe('FD-G2: abandoning an attempt that can never be resolved', () => {
  it('a crash before the launch: not before the quiet window, then only with a signature, and it still blocks until a decision names it', async () => {
    const s = setup();
    const { attemptId } = await crashed(s, null);
    expect((await R.reconcile({ attempt: attemptId, processGone: true }, s.deps)).status).toBe('unresolved');
    t = t0 + DAY - 60 * 60 * 1000;
    expect(await refusal(report(s, attemptId))).toBe('disposition-too-soon');
    t = t0 + DAY + 60 * 60 * 1000;
    const before = recordCount(s, attemptId);
    const r = await report(s, attemptId);
    expect(r.status).toBe('disposable');
    expect(r.observed).toMatchObject({ launchRecord: false, operationsOnTarget: [], afterSha256: r.observed.beforeSha256 });
    expect(recordCount(s, attemptId)).toBe(before);
    expect((await apply(s, attemptId, sign(r))).status).toBe('abandoned');
    expect(statusOf(s, attemptId)).toBe('abandoned');
    expect(journalOf(s).records(attemptId).slice(-2).map(x => x.stage)).toEqual(['disposition', 'terminal']);
    expect(journalOf(s).currentLock()).toBeNull();
    expect(R.status(s.deps).blocking).toEqual([attemptId]);
    expect(s.launch.calls.length).toBe(0);
    expect(s.cloud.state.mutations).toBe(0);
    // One device proof for the run: the decision is signed over it.
    const input = inputA();
    const inspected = await R.inspect(input, s.deps);
    expect(inspected.blocking).toEqual([`${attemptId} abandoned`]);
    const unnamed = signDecision(inspected.expected, key, { now: t }).text;
    expect(await refusal(R.execute({ ...input, decision: unnamed }, s.deps))).toBe('journal-unresolved');
    const named = signDecision(inspected.expected, key, { now: t, resolves: [attemptId] }).text;
    expect((await R.execute({ ...input, decision: named }, s.deps)).status).toBe('verified');
    expect(R.status(s.deps).blocking).toEqual([]);
    expect(statusOf(s, attemptId)).toBe('abandoned');
  });

  it('the gate opened and no result ever surfaced: disposable after the window', async () => {
    const s = setup();
    const { attemptId } = await crashed(s, [['session-consumed', {}]]);
    t = t0 + 2 * DAY;
    const r = await report(s, attemptId);
    expect(r.observed).toMatchObject({ launchRecord: true, exitRecord: false });
    expect((await apply(s, attemptId, sign(r))).status).toBe('abandoned');
  });

  it('refuses whenever reconcile can still decide the attempt, or an operation may still be running', async () => {
    const op = (target, over = {}) => ({ name: 'operations/x', done: true, createTime: new Date(t0 + 1000).toISOString(), target, errorCode: null, ...over });
    const cases = [
      ['disposition-not-needed', s => { s.deps.live = { ...s.deps.live, operations: async () => [op(s.target)] }; }],
      ['disposition-operation-running', s => { s.deps.live = { ...s.deps.live, operations: async () => [op(s.target, { done: false })] }; }],
      ['disposition-operation-ambiguous', s => { s.deps.live = { ...s.deps.live, operations: async () => [op(null)] }; }],
      ['disposition-unobservable', s => { s.deps.live = { ...s.deps.live, operations: async () => { throw new Error('unavailable'); } }; }],
    ];
    for (const [code, arrange] of cases) {
      const s = setup();
      const { attemptId, target } = await crashed(s);
      s.deps = { ...s.deps }; s.target = target;
      arrange(s);
      t = t0 + 2 * DAY;
      const before = recordCount(s, attemptId);
      expect(await refusal(report(s, attemptId))).toBe(code);
      expect(recordCount(s, attemptId)).toBe(before);
      expect(statusOf(s, attemptId)).toBe('unresolved');
    }
    const proved = setup();
    const gateClosed = { exited: true, code: 1, hookConsumed: false, gateClosed: true, consumeAttempts: 0, admissions: 0 };
    const { attemptId } = await crashed(proved, [['exit', gateClosed]]);
    t = t0 + 2 * DAY;
    expect(await refusal(report(proved, attemptId))).toBe('disposition-not-needed');
  });

  it('accepts only a current founder signature over exactly this history and this observation, once', async () => {
    const s = setup();
    const { attemptId, token } = await crashed(s, null);
    t = t0 + 2 * DAY;
    const r = await report(s, attemptId);
    const other = setup();
    const second = await crashed(other, null);
    t = t0 + 2 * DAY;
    const foreign = sign(await report(other, second.attemptId));
    const bad = [
      ['authority-unknown-key', sign(r, { signer: makeKey('sim-intruder-01') })],
      ['authority-expired', sign(r, { change: p => ({ ...p, issuedAt: new Date(t - 3 * 3600_000).toISOString(), notBefore: new Date(t - 3 * 3600_000).toISOString(), expiresAt: new Date(t - 3600_000).toISOString() }) })],
      ['authority-environment', sign(r, { change: p => ({ ...p, environment: 'production' }) })],
      ['authority-binding', foreign],
      ['authority-statement', sign(r, { change: p => ({ ...p, statement: 'fine' }) })],
      ['authority-schema', signDecision({ ...r.observed, operation: 'A', controller: {}, main: {}, plan: {}, sourceEvidence: {}, evidence: {}, artifact: {}, inventory: {}, delta: {}, prerequisites: {} }, key, { now: t }).text],
    ];
    for (const [code, doc] of bad) expect(await refusal(apply(s, attemptId, doc))).toBe(code);
    expect(statusOf(s, attemptId)).toBe('unresolved');
    // A record added after the report changes the history the signature covers.
    const signed = sign(r);
    await R.reconcile({ attempt: attemptId, processGone: true }, s.deps);
    expect(await refusal(apply(s, attemptId, signed))).toBe('authority-binding');
    const again = sign(await report(s, attemptId));
    expect((await apply(s, attemptId, again)).status).toBe('abandoned');
    expect(await refusal(apply(s, attemptId, again))).toBe('disposition-closed');
    expect(token).toBeTruthy();
  });

  // Waiting is only a minimum. The run that launched the attempt has to be shown to be over.
  it('never treats elapsed time as proof: the launching run must be reported finished', async () => {
    const cases = [
      ['disposition-runner-active', { github: { deployRun: run => ({ ...run, status: 'in_progress', conclusion: null }) } }],
      ['disposition-runner-active', { github: { deployRun: run => ({ ...run, status: 'queued', conclusion: null }) } }],
      ['disposition-runner-unproven', { github: { deployRun: run => ({ ...run, path: '.github/workflows/other.yml' }) } }],
      ['disposition-runner-unproven', { github: { deployRun: run => ({ ...run, run_attempt: run.run_attempt + 1 }) } }],
      ['disposition-runner-unproven', { github: { deployRun: run => ({ ...run, id: run.id + 1 }) } }],
      ['github-unavailable', { github: { failing: new Set([`/repos/${P.REPOSITORY}/actions/runs/${SIM_RUNNER.runId}/attempts/1`]) } }],
      ['disposition-runner-unproven', { runner: null }],
      ['disposition-runner-unproven', { runner: { runId: '9001/../1', runAttempt: 1 } }],
    ];
    for (const [code, o] of cases) {
      const s = setup(o);
      if ('runner' in o) s.deps = { ...s.deps, runner: o.runner };
      const { attemptId } = await crashed(s, null);
      t = t0 + 30 * DAY;
      const before = recordCount(s, attemptId);
      expect(await refusal(report(s, attemptId)), code).toBe(code);
      expect(recordCount(s, attemptId)).toBe(before);
      expect(statusOf(s, attemptId)).toBe('unresolved');
    }
  });

  it('records the launching run with the intent, and the signature covers how it ended', async () => {
    const s = setup();
    const { attemptId } = await crashed(s, null);
    t = t0 + 2 * DAY;
    const r = await report(s, attemptId);
    expect(r.observed.run).toEqual({ ...SIM_RUNNER, conclusion: 'failure' });
    const forged = sign(r, { change: p => ({ ...p, observed: { ...p.observed, run: { ...p.observed.run, conclusion: 'success' } } }) });
    expect(await refusal(apply(s, attemptId, forged))).toBe('authority-binding');

    const done = setup();
    const input = inputA();
    const inspected = await R.inspect(input, done.deps);
    const out = await R.execute({ ...input, decision: signDecision(inspected.expected, key, { now: t }).text }, done.deps);
    expect(journalOf(done).records(out.attemptId)[0].runner).toEqual(SIM_RUNNER);
  });

  it('a revoked disposition id cannot be used', async () => {
    const s = setup();
    const { attemptId } = await crashed(s, null);
    t = t0 + 2 * DAY;
    const r = await report(s, attemptId);
    const doc = sign(r);
    R.revoke({ decisionId: JSON.parse(doc).payload.dispositionId }, s.deps);
    expect(await refusal(apply(s, attemptId, doc))).toBe('journal-decision-consumed');
    expect(statusOf(s, attemptId)).toBe('unresolved');
  });

  it('production changed with no launch record: the signature must cover the state actually observed', async () => {
    const s = setup();
    const { attemptId } = await crashed(s, null);
    t = t0 + 2 * DAY;
    const stale = sign(await report(s, attemptId));
    [...s.cloud.fns.values()].find(f => f.name.endsWith('/sendMessage')).labels['firebase-functions-hash'] = 'b'.repeat(40);
    expect(await refusal(apply(s, attemptId, stale))).toBe('authority-binding');
    const r = await report(s, attemptId);
    expect(r.observed.afterSha256).not.toBe(r.observed.beforeSha256);
    expect((await apply(s, attemptId, sign(r))).status).toBe('abandoned');
  });

  it('the command line reports, then applies; neither launches, and a report is a green run', async () => {
    const s = setup();
    const { attemptId } = await crashed(s, null);
    t = t0 + 2 * DAY;
    const lines = [];
    expect(await R.main(['dispose', '--attempt', attemptId], { deps: s.deps, print: l => lines.push(l) })).toBe(0);
    const doc = sign(JSON.parse(lines.join('\n')));
    expect(await R.main(['dispose', '--attempt', attemptId, '--disposition', 'd.json'], { deps: s.deps, readText: () => doc, print: () => {} })).toBe(0);
    expect(statusOf(s, attemptId)).toBe('abandoned');
    expect(R.parseArgs(['dispose'])).toBeNull();
    expect(R.parseArgs(['dispose', '--attempt', 'x', '--decision', 'd'])).toBeNull();
    expect(P.LIMITS.dispositionQuietMs).toBe(DAY);
    expect(s.launch.calls.length).toBe(0);
  });
});
