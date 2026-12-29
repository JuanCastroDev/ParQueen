// Part of the Functions deploy runner suite: follow-up E1, which redeploys deleteAccount and adminEraseAccount from
// a later reviewed source after R5, with operator deletion still switched off.
// Disposable repositories, ephemeral keys and a fake cloud. Nothing here touches the network or production.
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { RUNNER_PATH, SUITE_PATH } from './provenance-evidence.mjs';
import { addEvidence, buildCanonical, commit, defaultFleetBaseline, fakeCli, fakeCloud, g, makeKey, PID, planFile, releaseDiscovery, releaseFleet, releasePlanPath,
  signDecision, signDeviceProof, simDeps, writeFiles } from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 600000 });
const key = makeKey(); const t0 = Date.now(); const clock = () => t0;
const STAGES = Object.keys(P.RELEASE_STAGES); const THROUGH_R5 = ['A', 'B', ...STAGES.slice(0, 5)];
const refusal = async (p) => { try { await p; } catch (e) { return `${e.code}: ${e.message}`; } return 'accepted'; };

// Merges one more reviewed pull request, with its own evidence, after the canonical ones.
function merge(repo, n, files) {
  const { work, canonical } = repo; const base = g(work, ['rev-parse', 'main']).trim();
  g(work, ['checkout', '-q', '-b', `pr-${n}`]); writeFiles(work, files); const head = commit(work, `pr ${n}`);
  g(work, ['checkout', '-q', 'main']); g(work, ['merge', '-q', '--no-ff', '-m', `Merge PR ${n}`, `pr-${n}`]); const sha = g(work, ['rev-parse', 'HEAD']).trim();
  g(work, ['push', '-q', canonical, 'main:refs/heads/main', `${head}:refs/pull/${n}/head`]);
  const digest = f => createHash('sha256').update(g(canonical, ['cat-file', 'blob', `${head}:${f}`], { encoding: 'buffer' })).digest('hex');
  repo.prs[n] = { head, base, merge: sha, files: Object.keys(files),
    evidence: addEvidence(canonical, { head, base, tree: g(canonical, ['rev-parse', `${head}^{tree}`]).trim(), critical: Object.keys(files), runnerSha256: digest(RUNNER_PATH), suiteSha256: digest(SUITE_PATH), key, now: t0 }) };
}
function start() {
  const repo = buildCanonical({ key, now: t0, fleet: defaultFleetBaseline(releaseFleet()), releasePlans: STAGES });
  const cloud = fakeCloud(releaseFleet(), { pageSize: 100 }); const deps = simDeps({ repo, cloud, key, clock, launch: fakeCli(cloud) }); const ab = deps.discover;
  return { repo, cloud, deps: { ...deps, discover: async () => [...await ab(), ...releaseDiscovery()] } };
}
const input = (s, id, planPr = { A: 11, B: 12 }[id] || 13) => ({ operation: id, plan: P.OPERATIONS[id] ? s.repo[`plan${id}`] : releasePlanPath(id), planPr, deviceProof: id === 'A' ? signDeviceProof(key, { now: t0 }).text : null });
async function run(s, i) { const ins = await R.inspect(i, s.deps); return R.execute({ ...i, decision: signDecision(ins.expected, key, { now: t0 }).text }, s.deps); }
async function through(s, ids) { for (const id of ids) expect({ id, status: (await run(s, input(s, id))).status }).toEqual({ id, status: 'verified' }); }
const newSource = (s) => {
  merge(s.repo, 30, { 'functions/moderation.js': 'module.exports = { operatorControls: true };\n' });
  merge(s.repo, 31, { [releasePlanPath('E1')]: planFile('E1', { pr: 30, head: s.repo.prs[30].head }) });
};
const rows = s => new Map([...s.cloud.fns].map(([k, v]) => [k.split('/').pop(), JSON.stringify(v)]));

describe('follow-up E1: operator deletion controls, switched off', () => {
  it('names the two functions the change touches, after R5, both already deployed', () => {
    expect(P.findOperation('E1')).toMatchObject({ predecessor: 'R5', function: 'deleteAccount,adminEraseAccount' });
    expect(P.findOperation('E1').functions.map(f => [f.name, f.mode])).toEqual([['deleteAccount', 'update'], ['adminEraseAccount', 'update']]);
    for (const f of P.findOperation('E1').functions) expect(f.secrets).toEqual([]);
    expect(P.findOperation('E2')).toBeNull(); expect(P.findOperation('constructor')).toBeNull();
  });
  it('refuses before R5, then runs from its own source after R5 with every optional stage skipped', async () => {
    const s = start(); await through(s, THROUGH_R5.slice(0, -1)); newSource(s); const writes = s.cloud.state.mutations;
    expect(await refusal(R.inspect(input(s, 'E1', 31), s.deps))).toMatch(/^predecessor-missing/);
    // Merging the new source closes the stages of the earlier one, R5 included: finish them first.
    expect(await refusal(R.inspect(input(s, 'R5'), s.deps))).toMatch(/^(pr-mapping|source-tree)/); expect(s.cloud.state.mutations).toBe(writes);

    const ok = start(); await through(ok, THROUGH_R5); newSource(ok); const before = rows(ok);
    expect((await run(ok, input(ok, 'E1', 31))).status).toBe('verified');
    const after = rows(ok); expect([...after.keys()].filter(k => after.get(k) !== before.get(k)).sort()).toEqual(['adminEraseAccount', 'deleteAccount']);
    expect(after.size).toBe(before.size);
    const env = JSON.parse(after.get('adminEraseAccount')).serviceConfig; expect(JSON.stringify(env)).not.toContain('OPERATOR_DELETION');
    // R6 from the new source would build on an R5 that is no longer what runs.
    merge(ok.repo, 32, { [releasePlanPath('R6')]: planFile('R6', { pr: 30, head: ok.repo.prs[30].head }) });
    expect(await refusal(R.inspect(input(ok, 'R6', 32), ok.deps))).toMatch(/^start-state: .*changed since the R5 receipt/);
  });
  it('also runs with an optional stage done, and refuses while either setting is on the live function', async () => {
    const s = start(); await through(s, [...THROUGH_R5, 'R6']); newSource(s);
    const live = s.cloud.fns.get(`projects/${PID}/locations/${P.REGION}/functions/adminEraseAccount`).serviceConfig;
    for (const { key: name } of P.DISABLED_SETTINGS) {
      const saved = live.secretEnvironmentVariables; live.secretEnvironmentVariables = [{ key: name, secret: name, version: '1' }];
      expect(await refusal(R.inspect(input(s, 'E1', 31), s.deps))).toMatch(new RegExp(`^disabled-setting: .*${name}`)); live.secretEnvironmentVariables = saved;
      expect(await refusal(R.inspect(input(s, 'E1', 31), { ...s.deps, userEnv: async (...a) => ({ ...await s.deps.userEnv(...a), [name]: '' }) }))).toMatch(/^disabled-setting/);
    }
    expect((await run(s, input(s, 'E1', 31))).status).toBe('verified');
  });
});
