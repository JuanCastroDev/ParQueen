// Part of the Functions deploy runner suite: the whole sealed workspace, and the planned
// rollout on renewed evidence: the enabling change, A, B, the release stages and a later source (IR-A3).
// Disposable repositories, ephemeral keys and a fake cloud. Nothing here touches the network or production.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import {
  addRenewal, buildCanonical, defaultFleetBaseline, fakeCli, fakeCloud, fakeGithub, functionsFiles, g, makeKey, mergePr, planFile, readRepo,
  releaseDiscovery, releaseFleet, releasePlanPath, signDecision, signDeviceProof, simDeps, workflowRun,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 600000 });
const DAY = 86400000;
const key = makeKey();
// Evidence made three weeks ago lives one week in the fixtures, so it has long expired.
const old = Date.now() - 21 * DAY; const t0 = Date.now(); let t = t0; const clock = () => t;
const GUARD = 'scripts/ci/functions-deploy-session-guard.mjs';
// The edit that opens production sessions, as its own pull request makes it.
const enabled = () => { const s = readRepo(GUARD).toString('utf8'); const n = s.replace('PRODUCTION_SESSIONS_ENABLED = false', 'PRODUCTION_SESSIONS_ENABLED = true'); if (n === s) throw new Error('fixture: the switch moved'); return n; };
const refusal = async (p) => { try { await p; } catch (e) { return e.code; } return 'accepted'; };

function setup(repo, { github, stateDir, behaviour, cloud = fakeCloud(), overrides } = {}) {
  t = t0; const launch = fakeCli(cloud, behaviour);
  return { cloud, launch, deps: simDeps({ repo, cloud, key, clock, launch, stateDir, github, overrides }) };
}
const inputA = (repo, o = {}) => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: signDeviceProof(key, { now: t }).text, ...o });
const decide = (expected, o = {}) => signDecision(expected, key, { now: t, ...o }).text;
async function run(s, input) { const ins = await R.inspect(input, s.deps); return { ins, out: await R.execute({ ...input, decision: decide(ins.expected) }, s.deps) }; }
const renew = (repo, prs, o = {}) => prs.map(n => addRenewal(repo, n, { key, now: t0 - DAY, ...o }));

describe('the complete sealed workspace (IR-A3)', () => {
  it('refuses a workspace file nobody explained, names it, and accepts it once its own signed pull request is named', async () => {
    const repo = buildCanonical({ key, now: t0 }); mergePr(repo, 20, { [GUARD]: enabled() }, { key, now: t0 });
    const s = setup(repo, { overrides: { controllerBytes: f => (f === GUARD ? Buffer.from(enabled()) : readRepo(f)) } });
    await expect(R.inspect(inputA(repo), s.deps)).rejects.toMatchObject({ code: 'workspace-uncovered', message: expect.stringContaining(GUARD) });
    const ins = await R.inspect(inputA(repo, { transitionPrs: [20] }), s.deps);
    expect(ins.evidence.map(e => [e.role, e.pr])).toEqual([['source', 10], ['plan', 11], ['transition', 20]]);
  });
  it('refuses direct edits, gaps, unneeded, repeated and unproven transitions', async () => {
    const files = v => ({ 'firebase.json': readRepo('firebase.json').toString('utf8').replace(/\n?$/, `${' '.repeat(v)}\n`) });
    const code = (repo, transitionPrs, o) => refusal(R.inspect(inputA(repo, { transitionPrs }), setup(repo, o).deps));
    const direct = buildCanonical({ key, now: t0 }); mergePr(direct, 0, files(1), { how: 'direct' }); expect(await code(direct, [])).toBe('workspace-uncovered');
    mergePr(direct, 21, files(2), { key, now: t0 }); expect(await code(direct, [21])).toBe('workspace-uncovered');
    const repo = buildCanonical({ key, now: t0 }); mergePr(repo, 20, files(1), { key, now: t0 }); mergePr(repo, 21, files(2), { key, now: t0 }); mergePr(repo, 22, { 'scripts/ci/other.json': '1\n' }, { key, now: t0 });
    expect(await code(repo, [21])).toBe('workspace-uncovered'); expect(await code(repo, [20])).toBe('workspace-uncovered');
    expect(await code(repo, [20, 21])).toBe('accepted'); expect(await code(repo, [21, 20])).toBe('accepted');
    expect(await code(repo, [20, 21, 22])).toBe('transition-unneeded'); expect(await code(repo, [20, 20, 21])).toBe('transition-duplicate'); expect(await code(repo, [20, 21, 10])).toBe('transition-duplicate');
    const noRun = { github: fakeGithub(repo, clock, { workflows: { [repo.prs[21].head]: sha => [workflowRun(sha, '.github/workflows/pr-gate.yml', 'pull_request', { conclusion: 'failure' })] } }) };
    expect(await code(repo, [20, 21], noRun)).toBe('workflow-not-successful');
    const unsigned = buildCanonical({ key, now: t0 }); mergePr(unsigned, 20, files(1), { key: makeKey('sim-stranger-01'), now: t0 }); expect(await code(unsigned, [20])).toBe('founder-evidence');
    const stale = buildCanonical({ key, now: t0 }); mergePr(stale, 20, { ...files(1), 'scripts/ci/pins.json': '1\n' }, { key, now: old }); expect(await code(stale, [20])).toBe('founder-evidence');
    addRenewal(stale, 20, { key, now: t0 - DAY }); expect(await code(stale, [20])).toBe('accepted');
    const squash = buildCanonical({ key, now: t0 }); mergePr(squash, 20, files(1), { key, now: t0, how: 'squash' }); expect(await code(squash, [20])).toBe('pr-merge-identity');
  });
  it('takes the list only as exact numbers on the command line', () => {
    const a = (...x) => R.parseArgs(['inspect', '--operation', 'A', '--plan', 'p', '--plan-pr', '1', ...x]);
    expect(a('--transition-prs', '20,21').transitionPrs).toEqual([20, 21]);
    for (const bad of ['', '20,', '0', '20;21', '20 21', 'x']) expect(a('--transition-prs', bad)).toBeNull();
    expect(R.parseArgs(['status', '--transition-prs', '20'])).toBeNull();
  });
});

describe('the planned rollout, end to end, on renewed evidence', () => {
  const ALL = Object.keys(P.RELEASE_STAGES);
  let repo; const enabling = f => (f === GUARD ? Buffer.from(enabled()) : readRepo(f));
  beforeAll(() => {
    // Source and plans merged weeks ago, then the enabling change; everything expired and was renewed.
    repo = buildCanonical({ key, now: old, fleet: defaultFleetBaseline(releaseFleet()), releasePlans: ALL });
    mergePr(repo, 20, { [GUARD]: enabled() }, { key, now: old }); renew(repo, [10, 11, 12, 13, 20]);
  }, 120000);
  const start = (r = repo) => {
    const s = setup(r, { cloud: fakeCloud(releaseFleet(), { pageSize: 100 }) }); const ab = s.deps.discover;
    s.deps = { ...s.deps, controllerBytes: enabling, discover: async () => [...await ab(), ...releaseDiscovery()] }; return s;
  };
  const input = (r, id) => ({ transitionPrs: [20], ...(P.OPERATIONS[id] ? { operation: id, plan: id === 'A' ? r.planA : r.planB, planPr: id === 'A' ? 11 : 12, deviceProof: id === 'A' ? signDeviceProof(key, { now: t }).text : null }
    : { operation: id, plan: releasePlanPath(id), planPr: 13, deviceProof: null }) });

  it('runs A, B and every release stage from one source with the enabling change named, renewing halfway', async () => {
    const s = start(); const sequences = [];
    // The fixture source lacks the waitlist protections, so the last stage stops at the waitlist guard: after
    // every evidence and workspace check, which is what this proves for it. (The real source passes it.)
    for (const id of ['A', 'B', ...ALL.slice(0, -1)]) {
      if (id === 'R5') { t += 3600000; renew(repo, [10, 13, 20], { now: t - 60000 }); }
      const { ins, out } = await run(s, input(repo, id));
      expect({ id, status: out.status, problems: out.problems || [] }).toEqual({ id, status: 'verified', problems: [] });
      sequences.push(ins.evidence.map(e => e.sequence).join());
    }
    expect(sequences).toEqual([...Array(6).fill('1,1,1'), ...Array(4).fill('2,2,2')]);
    expect(await refusal(R.inspect(input(repo, ALL.at(-1)), s.deps))).toBe('waitlist-guard');
    expect(await refusal(R.inspect({ ...input(repo, ALL.at(-1)), transitionPrs: [] }, s.deps))).toBe('workspace-uncovered');
  });
  it('a later authorized source needs its own evidence and plans, and then continues after a verified A', async () => {
    const own = buildCanonical({ key, now: t0, fleet: defaultFleetBaseline(releaseFleet()), releasePlans: ALL }); mergePr(own, 20, { [GUARD]: enabled() }, { key, now: t0 });
    const s = start(own); expect((await run(s, input(own, 'A'))).out.status).toBe('verified');
    const changed = { 'functions/moderation.js': 'module.exports = { second: true };\n' }; mergePr(own, 30, changed, { key, now: t0 });
    // The first source no longer matches main, and naming the new pull request as a transition does not help.
    expect(await refusal(R.inspect(input(own, 'B'), s.deps))).toBe('pr-mapping');
    expect(await refusal(R.inspect({ ...input(own, 'B'), transitionPrs: [20, 30] }, s.deps))).toBe('source-tree');
    mergePr(own, 31, { [own.planB]: planFile('B', { pr: 30, head: own.prs[30].head }) }, { key, now: t0 });
    const next = { operation: 'B', plan: own.planB, planPr: 31, deviceProof: null, transitionPrs: [] };
    expect((await run(s, next)).out.status).toBe('verified');
    expect(functionsFiles()['functions/moderation.js']).not.toBe(changed['functions/moderation.js']);
  });
});
