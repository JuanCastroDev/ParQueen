// Part of the Functions deploy runner suite: renewed evidence, its binding from inspection to dispatch
// (IR-A1, IR-A2). The sealed workspace and the rollout: functions-single-deploy.rollout.e2e.mjs.
// Disposable repositories, ephemeral keys and a fake cloud. Nothing here touches the network or production.
import { describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { mirrorRuleProblems } from './functions-deploy-evidence.mjs';
import { MIRROR_TAG_PREFIX, RENEWAL_REF_PREFIX, WITHDRAWALS_PATH } from './provenance-renewal.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import {
  addRenewal, buildCanonical, fakeCli, fakeCloud, fakeGithub, g, makeAnchor, makeKey, mergePr, mirrorRuleset, readRepo, signDecision, signDeviceProof, simDeps,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 600000 });
const DAY = 86400000;
const key = makeKey(); const standby = makeKey('sim-standby-01');
// Evidence made three weeks ago lives one week in the fixtures, so it has long expired.
const old = Date.now() - 21 * DAY; const t0 = Date.now(); let t = t0; const clock = () => t;
const refusal = async (p) => { try { await p; } catch (e) { return e.code; } return 'accepted'; };

function setup(repo, { github, stateDir, behaviour, cloud = fakeCloud(), overrides } = {}) {
  t = t0; const launch = fakeCli(cloud, behaviour);
  return { cloud, launch, deps: simDeps({ repo, cloud, key, clock, launch, stateDir, github, overrides }) };
}
const inputA = (repo, o = {}) => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: signDeviceProof(key, { now: t }).text, ...o });
const decide = (expected, o = {}) => signDecision(expected, key, { now: t, ...o }).text;
async function run(s, input) { const ins = await R.inspect(input, s.deps); return { ins, out: await R.execute({ ...input, decision: decide(ins.expected) }, s.deps) }; }
const renew = (repo, prs, o = {}) => prs.map(n => addRenewal(repo, n, { key, now: t0 - DAY, ...o }));
const intents = s => openJournal(join(s.deps.stateDir, 'journal-simulation'), { environment: 'simulation' }).attempts().map(a => a.intent);

describe('renewed evidence in the runner', () => {
  it('refuses expired evidence, accepts it renewed, and keeps the accepted set in decision, intent and receipt', async () => {
    const repo = buildCanonical({ key, now: old }); const s = setup(repo);
    expect(await refusal(R.inspect(inputA(repo), s.deps))).toBe('founder-evidence');
    renew(repo, [10]); expect(await refusal(R.inspect(inputA(repo), s.deps))).toBe('founder-evidence'); // the plan's own evidence is still expired
    const [, plan] = [null, ...renew(repo, [11])];
    const { ins, out } = await run(s, inputA(repo));
    expect(out.status).toBe('verified');
    expect(ins.evidence.map(e => [e.role, e.pr, e.sequence])).toEqual([['source', 10, 1], ['plan', 11, 1]]);
    expect(ins.evidence[1]).toMatchObject({ commit: plan.commit, attestationId: plan.payload.attestationId, expiresAt: plan.payload.expiresAt });
    expect(ins.decisionTemplate.evidence).toEqual({ sha256: ins.expected.evidence.sha256 });
    expect(out.receipt.evidenceSha256).toBe(ins.expected.evidence.sha256); expect(intents(s)[0].evidence).toEqual(ins.evidence);
  });
  it('refuses missing or different mirrors, and a repository that no longer protects them', async () => {
    const repo = buildCanonical({ key, now: t0 }); const head = repo.prs[10].head; const tag = `${MIRROR_TAG_PREFIX}${head}/0`; const oid = g(repo.canonical, ['rev-parse', tag]).trim();
    g(repo.canonical, ['update-ref', '-d', tag]); expect(await refusal(R.inspect(inputA(repo), setup(repo).deps))).toBe('mirror-missing');
    g(repo.canonical, ['update-ref', tag, repo.prs[11].evidence]); expect(await refusal(R.inspect(inputA(repo), setup(repo).deps))).toBe('mirror-mismatch');
    g(repo.canonical, ['update-ref', tag, oid]);
    const s = setup(repo); expect(await refusal(R.inspect(inputA(repo), s.deps))).toBe('accepted');
    // The runner's cache outlives a run: a mirror deleted since is not answered from it.
    g(repo.canonical, ['update-ref', '-d', tag]); expect(await refusal(R.inspect(inputA(repo), s.deps))).toBe('mirror-missing'); g(repo.canonical, ['update-ref', tag, oid]);
    const rules = tagRules => refusal(R.inspect(inputA(repo), setup(repo, { github: fakeGithub(repo, clock, { tagRules }) }).deps));
    expect(await rules(() => [])).toBe('mirror-rules');
    for (const over of [{ enforcement: 'evaluate' }, { enforcement: 'disabled' }, { target: 'branch' }, { rules: [{ type: 'deletion' }] }, { rules: [{ type: 'update' }] }, { bypass_actors: [{ actor_id: 5 }] },
      { conditions: { ref_name: { include: ['refs/tags/provenance/**'], exclude: [] } } }, { conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/provenance/**/*'] } } }]) {
      expect(await rules(() => [mirrorRuleset(over)])).toBe('mirror-rules');
    }
    expect(mirrorRuleProblems([mirrorRuleset({ bypass_actors: [] })])).toEqual([]); expect(mirrorRuleProblems(null)).toHaveLength(1);
  });
  it('refuses withdrawn evidence although it has not expired, and a withdrawal that was taken back', async () => {
    const repo = buildCanonical({ key, now: t0 }); const list = entries => `${JSON.stringify({ ...JSON.parse(readRepo(WITHDRAWALS_PATH)), entries }, null, 2)}\n`;
    const entry = { kind: 'head', value: repo.prs[10].head, reason: 'Defect found after review in rehearsal.', withdrawnAt: new Date(t0).toISOString() };
    // The controller must equal main, so the simulated runner runs main's list.
    const own = { overrides: { controllerBytes: f => (f === WITHDRAWALS_PATH ? g(repo.canonical, ['cat-file', 'blob', `main:${f}`], { encoding: 'buffer' }) : readRepo(f)) } };
    mergePr(repo, 20, { [WITHDRAWALS_PATH]: list([entry]) }, { key, now: t0 }); expect(await refusal(R.inspect(inputA(repo), setup(repo, own).deps))).toBe('evidence-withdrawn');
    mergePr(repo, 21, { [WITHDRAWALS_PATH]: list([]) }, { key, now: t0 }); expect(await refusal(R.inspect(inputA(repo), setup(repo, own).deps))).toBe('trust-history');
  });
  it('ends every history of a revoked key at once, and needs a standby key where recovery is required', async () => {
    const repo = buildCanonical({ key, now: old }); renew(repo, [10, 11], { key: standby, anchor: makeAnchor(key, standby) });
    const withAnchor = (simulationAnchor, o = {}) => setup(repo, { overrides: { simulationAnchor, ...o } });
    expect(await refusal(R.inspect(inputA(repo), withAnchor(makeAnchor(key, standby)).deps))).toBe('accepted');
    expect(await refusal(R.inspect(inputA(repo), withAnchor(makeAnchor({ ...key, status: 'revoked' }, standby)).deps))).toBe('founder-evidence');
    expect(await refusal(R.inspect(inputA(repo), withAnchor(makeAnchor(key, { ...standby, status: 'revoked' })).deps))).toBe('renewal-revoked-key');
    const fresh = buildCanonical({ key, now: t0 }); const only = setup(fresh, { overrides: { requireRecovery: true } });
    const ins = await R.inspect(inputA(fresh), only.deps); expect(ins.pending.join()).toMatch(/no independent standby key/);
    expect(await refusal(R.execute({ ...inputA(fresh), decision: decide(ins.expected) }, only.deps))).toBe('recovery-not-ready'); expect(only.launch.calls).toHaveLength(0);
  });
});

describe('the accepted evidence stays the same from inspection to dispatch (IR-A2)', () => {
  it('refuses a decision once a newer renewal is accepted, before and during dispatch, and launches nothing', async () => {
    const repo = buildCanonical({ key, now: old }); renew(repo, [10, 11]);
    const s = setup(repo); const input = inputA(repo); const ins = await R.inspect(input, s.deps); const decision = decide(ins.expected);
    addRenewal(repo, 10, { key, now: t0 - 3600000 });
    expect(await refusal(R.execute({ ...input, decision }, s.deps))).toBe('authority-binding'); expect(intents(s)).toHaveLength(0);
    // Published between preparation and the dispatch re-read: the live snapshot runs in that window.
    const s2 = setup(repo); const again = await R.inspect(input, s2.deps); let reads = 0; const stable = s2.deps.live.stableSnapshot;
    s2.deps.live.stableSnapshot = async () => { if (++reads === 1) addRenewal(repo, 11, { key, now: t0 - 1800000 }); return stable(); };
    expect(await refusal(R.execute({ ...input, decision: decide(again.expected) }, s2.deps))).toBe('evidence-changed');
    expect([s.launch.calls.length, s2.launch.calls.length, s.cloud.state.mutations]).toEqual([0, 0, 0]);
  });
  it('refuses a decision whose signed evidence digest is another one, or missing', async () => {
    const repo = buildCanonical({ key, now: t0 }); const s = setup(repo); const input = inputA(repo); const ins = await R.inspect(input, s.deps);
    const with_ = evidence => refusal(R.execute({ ...input, decision: decide(ins.expected, { override: { evidence } }) }, s.deps));
    expect(await with_({ sha256: 'a'.repeat(64) })).toBe('authority-binding'); expect(await with_({})).toBe('authority-shape');
    expect(await refusal(R.execute({ ...input, decision: decide(ins.expected, { override: { schema: 'parqueen-founder-deploy-decision/v1' } }) }, s.deps))).toBe('authority-purpose');
  });
  it('refuses when the newest link would expire during the launch', async () => {
    const repo = buildCanonical({ key, now: old }); renew(repo, [10]); addRenewal(repo, 11, { key, now: t0 - DAY, lifetimeMs: DAY + 90000 });
    const s = setup(repo); const input = inputA(repo); const ins = await R.inspect(input, s.deps);
    expect(await refusal(R.execute({ ...input, decision: decide(ins.expected) }, s.deps))).toBe('deadline-at-dispatch'); expect(s.launch.calls).toHaveLength(0);
  });
  it('refuses a shorter or different history than an earlier attempt recorded, even if every ref agrees', async () => {
    const repo = buildCanonical({ key, now: t0 }); addRenewal(repo, 10, { key, now: t0 - 1800000 });
    const s = setup(repo); expect((await run(s, inputA(repo))).out.status).toBe('verified');
    const b = { operation: 'B', plan: repo.planB, planPr: 12, deviceProof: null }; const head = repo.prs[10].head;
    // Both the link and its protected mirror are gone (an administrator removed the rule): only the journal knows.
    for (const x of [RENEWAL_REF_PREFIX, MIRROR_TAG_PREFIX]) g(repo.canonical, ['update-ref', '-d', `${x}${head}/1`]);
    expect(await refusal(R.inspect(b, s.deps))).toBe('evidence-rollback');
    addRenewal(repo, 10, { key, now: t0 - 1200000 }); expect(await refusal(R.inspect(b, s.deps))).toBe('evidence-substituted');
  });
});
