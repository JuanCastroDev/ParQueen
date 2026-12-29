// Part of the Functions deploy runner suite: release stages R1..Rn, after Operations A and B.
// Disposable repositories, ephemeral keys and a fake cloud reached through the runner's real GET
// adapter. Nothing here touches the network or production.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { decide as waitlistDecide } from '../release-preflight/waitlist-deploy-guard.mjs';
import { selectorOf } from './functions-deploy-release.mjs';
import {
  makeKey, buildCanonical, fakeCloud, fakeCli, simDeps, signDecision, signDeviceProof, releaseFleet, releaseDiscovery,
  releaseCloudSpec, releasePlanPath, defaultFleetBaseline, scheduleJobName, PID, REPO,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 600000 });
const key = makeKey();
const t0 = Date.now();
let t = t0;
const clock = () => t;
const ALL = Object.keys(P.RELEASE_STAGES);
let repo;
beforeAll(() => {
  repo = buildCanonical({ key, now: t0, fleet: defaultFleetBaseline(releaseFleet()), releasePlans: ALL });
}, 120000);

function setup({ behaviour = {}, cloud = fakeCloud(releaseFleet(), { pageSize: 100 }), discovery = releaseDiscovery(), stateDir, github } = {}) {
  t = t0;
  const launch = fakeCli(cloud, behaviour);
  const base = simDeps({ repo, cloud, key, clock, launch, stateDir, github });
  const ab = base.discover;
  const deps = { ...base, discover: async () => [...await ab(), ...discovery] };
  return { cloud, launch, deps };
}
const input = id => (P.OPERATIONS[id]
  ? { operation: id, plan: id === 'A' ? repo.planA : repo.planB, planPr: id === 'A' ? 11 : 12, deviceProof: id === 'A' ? signDeviceProof(key, { now: t }).text : null }
  : { operation: id, plan: releasePlanPath(id), planPr: 13, deviceProof: null });
async function run(s, id, sign = {}) {
  const i = input(id);
  const ins = await R.inspect(i, s.deps);
  return R.execute({ ...i, decision: signDecision(ins.expected, key, { now: t, ...sign }).text }, s.deps);
}
async function through(s, ...ids) {
  for (const id of ids) {
    const out = await run(s, id);
    expect({ id, status: out.status, problems: out.problems || [] }).toEqual({ id, status: 'verified', problems: [] });
  }
}
async function refusal(promise) {
  try { await promise; } catch (e) { return `${e.code}: ${e.message}`; }
  throw new Error('expected a refusal');
}
const fnName = id => `projects/${PID}/locations/${P.REGION}/functions/${id}`;
const fn = (cloud, id) => cloud.fns.get(fnName(id));
const rowsOf = cloud => new Map([...cloud.fns].map(([k, v]) => [k, JSON.stringify(v)]));

describe('release manifest', () => {
  it('covers every function once, after A and B, and never the two operations', () => {
    const names = Object.values(P.RELEASE_STAGES).flatMap(s => s.functions.map(f => f.name));
    expect(new Set(names).size).toBe(names.length);
    for (const excluded of ['sendMessage', 'generateSmartReplies', 'generateListingDescription']) expect(names).not.toContain(excluded);
    expect(Object.values(P.RELEASE_STAGES).map(s => s.predecessor)).toEqual(['B', ...ALL.slice(0, -1)]);
    for (const s of Object.values(P.RELEASE_STAGES)) expect(s.functions.length).toBeLessThanOrEqual(10);
    for (const f of P.CONTROLLER_FILES) expect(typeof f).toBe('string');
    expect(P.CONTROLLER_FILES).toContain('scripts/ci/functions-deploy-release.json');
  });
  it('never deploys operator erasure before the unsuspend that excludes it', () => {
    const stageOf = name => ALL.findIndex(id => P.RELEASE_STAGES[id].functions.some(f => f.name === name));
    expect(P.releaseSpec('adminEraseAccount').mode).toBe('create');
    for (const name of ['adminSuspendUser', 'adminUnsuspendUser']) expect(stageOf(name)).toBeLessThanOrEqual(stageOf('adminEraseAccount'));
    expect(ALL[stageOf('adminEraseAccount')]).toBe('R5');
  });
});

describe('release sequence', () => {
  it('runs A, B and every stage in order, and changes only the named functions', async () => {
    const s = setup();
    await through(s, 'A', 'B');
    // The last stage reaches the waitlist functions; its own test is below.
    for (const id of ALL.slice(0, -1)) {
      const before = rowsOf(s.cloud);
      const targets = P.RELEASE_STAGES[id].functions.map(f => fnName(f.name));
      await through(s, id);
      for (const [name, row] of before) if (!targets.includes(name)) expect(s.cloud.fns.get(name) && JSON.stringify(s.cloud.fns.get(name))).toBe(row);
      for (const name of targets) expect(s.cloud.fns.has(name)).toBe(true);
    }
    const forced = s.launch.calls.filter(c => c.args.includes('--force')).map(c => c.args[c.args.indexOf('--only') + 1].split(',')[0]);
    expect(forced).toEqual(['functions:recordConversationEvents', 'functions:notifyNewMessage']);
    expect(s.cloud.fns.size).toBe(releaseFleet().length + 14);
    // The existing waitlist guard still applies: this fixture source lacks the waitlist protections.
    const writes = s.cloud.state.mutations;
    expect(await refusal(R.inspect(input(ALL.at(-1)), s.deps))).toMatch(/^waitlist-guard/);
    expect(s.cloud.state.mutations).toBe(writes);
  });
  it('lets the real source through the waitlist guard for every stage', () => {
    for (const stage of Object.values(P.RELEASE_STAGES)) expect(waitlistDecide({ project: P.PROJECT.id, only: selectorOf(stage), source: REPO }).ok).toBe(true);
  });
});

describe('release refusals before anything is written', () => {
  let s;
  beforeAll(async () => { s = setup(); await through(s, 'A', 'B'); }, 600000);
  const written = () => s.cloud.state.mutations;

  const withSetting = value => async (...args) => ({ ...await s.deps.userEnv(...args), OPERATOR_DELETION_FOUNDER_UID: value });
  it('refuses an environment that would turn operator erasure on', async () => {
    const configured = setup({ cloud: s.cloud, stateDir: s.deps.stateDir });
    for (const value of ['synthetic-founder', '']) {
      expect(await refusal(R.inspect(input('R1'), { ...configured.deps, userEnv: withSetting(value) }))).toMatch(/^disabled-setting: .*OPERATOR_DELETION_FOUNDER_UID/);
    }
    expect(written()).toBe(2);
  });
  it('refuses Operation A too while the erasure setting would be deployed', async () => {
    const fresh = setup();
    expect(await refusal(R.inspect(input('A'), { ...fresh.deps, userEnv: withSetting('synthetic-founder') }))).toMatch(/^disabled-setting/);
    expect(fresh.cloud.state.mutations).toBe(0);
  });
  it('refuses while the erasure setting is live on the function, as a variable or a secret', async () => {
    for (const set of [
      c => { c.environmentVariables.OPERATOR_DELETION_FOUNDER_UID = 'synthetic-founder'; },
      c => { c.secretEnvironmentVariables = [{ key: 'OPERATOR_DELETION_FOUNDER_UID', secret: 'synthetic', version: '1' }]; },
    ]) {
      s.cloud.addFunction(releaseCloudSpec(P.releaseSpec('adminEraseAccount')));
      set(fn(s.cloud, 'adminEraseAccount').serviceConfig);
      expect(await refusal(R.inspect(input('R1'), s.deps))).toMatch(/^disabled-setting: .*live adminEraseAccount/);
      s.cloud.fns.delete(fnName('adminEraseAccount'));
      s.cloud.svcs.delete(`projects/${PID}/locations/${P.REGION}/services/admineraseaccount`);
    }
    expect(written()).toBe(2);
  });
  it('refuses a release decision signed over another predecessor receipt', async () => {
    const ins = await R.inspect(input('R1'), s.deps);
    const other = { ...ins.expected, prerequisites: { ...ins.expected.prerequisites, predecessorReceiptSha256: 'e'.repeat(64) } };
    expect(await refusal(R.execute({ ...input('R1'), decision: signDecision(other, key, { now: t }).text }, s.deps)))
      .toMatch(/^authority-binding: .*prerequisites\.predecessorReceiptSha256/);
    expect(written()).toBe(2);
  });
  it('refuses a stage out of order', async () => {
    expect(await refusal(R.inspect(input('R2'), s.deps))).toMatch(/^predecessor-missing/);
    expect(written()).toBe(2);
  });
  it('refuses a missing prerequisite operation', async () => {
    const fresh = setup();
    expect(await refusal(R.inspect(input('R1'), fresh.deps))).toMatch(/^predecessor-missing/);
  });
  it('refuses a function production has and the reviewed fleet does not', async () => {
    const extra = releaseCloudSpec({ ...P.releaseSpec('claimSpot'), name: 'surpriseFunction' });
    s.cloud.addFunction(extra);
    expect(await refusal(R.inspect(input('R1'), s.deps))).toMatch(/inventory-incomplete.*surpriseFunction/);
    s.cloud.fns.delete(fnName('surpriseFunction'));
    s.cloud.svcs.delete(`projects/${PID}/locations/${P.REGION}/services/surprisefunction`);
  });
  it('refuses a selector that would also reach another exported function', async () => {
    const d = { ...releaseDiscovery()[0], id: 'openConversation-shadow' };
    const other = setup({ cloud: s.cloud, stateDir: s.deps.stateDir, discovery: [...releaseDiscovery(), d] });
    expect(await refusal(R.inspect(input('R1'), other.deps))).toMatch(/^target-ambiguous/);
  });
  it('refuses a source declaration that differs from the reviewed manifest', async () => {
    const changed = releaseDiscovery().map(d => (d.id === 'startRequest' ? { ...d, options: { ...d.options, serviceAccountEmail: `intruder@${PID}.iam.gserviceaccount.com` } } : d));
    const other = setup({ cloud: s.cloud, stateDir: s.deps.stateDir, discovery: changed });
    expect(await refusal(R.inspect(input('R1'), other.deps))).toMatch(/^declared-runtime.*startRequest/);
  });
  it('refuses a new function that already exists', async () => {
    s.cloud.addFunction(releaseCloudSpec(P.releaseSpec('submitReport')));
    expect(await refusal(R.inspect(input('R1'), s.deps))).toMatch(/^start-state.*submitReport already exists/);
    s.cloud.fns.delete(fnName('submitReport'));
    s.cloud.svcs.delete(`projects/${PID}/locations/${P.REGION}/services/submitreport`);
  });
  it('refuses a decision for another stage, project, commit or function list', async () => {
    const i = input('R1');
    const { expected } = await R.inspect(i, s.deps);
    const exec = sign => refusal(R.execute({ ...i, decision: signDecision(expected, key, { now: t, ...sign }).text }, s.deps));
    expect(await exec({ override: { operation: 'R2' } })).toMatch(/^authority-operation/);
    expect(await exec({ override: { project: { id: 'another-project', number: '1' } } })).toMatch(/^authority-scope/);
    expect(await exec({ override: { main: { commit: 'a'.repeat(40), tree: expected.main.tree } } })).toMatch(/^authority-binding: .*main\.commit/);
    expect(await exec({ override: { function: 'openConversation' } })).toMatch(/^authority-function/);
    expect(await exec({ hold: { statement: 'Founder lifts backend HOLD for one of these functions only, this time.' } })).toMatch(/^authority-hold/);
    expect(written()).toBe(2);
  });
});

describe('release identity and state checks', () => {
  let s;
  beforeAll(async () => { s = setup(); await through(s, 'A', 'B', 'R1'); }, 600000);
  it('requires a cleanup policy before it adds --force', async () => {
    const saved = s.cloud.artifactRepo.cleanupPolicies;
    delete s.cloud.artifactRepo.cleanupPolicies;
    expect(await refusal(R.inspect(input('R2'), s.deps))).toMatch(/^artifact-cleanup-policy/);
    s.cloud.artifactRepo.cleanupPolicies = saved;
  });
  it('refuses when an earlier stage result changed since its receipt', async () => {
    const row = fn(s.cloud, 'openConversation'); const saved = row.updateTime;
    row.updateTime = '2027-01-01T00:00:00.000Z';
    expect(await refusal(R.inspect(input('R2'), s.deps))).toMatch(/openConversation changed since the R1 receipt/);
    row.updateTime = saved;
  });
  it('refuses an existing function whose runtime identity, or scheduler job, is not the reviewed one', async () => {
    await through(s, 'R2', 'R3');
    const row = fn(s.cloud, 'awardCrowns'); const saved = row.serviceConfig.serviceAccountEmail;
    row.serviceConfig.serviceAccountEmail = `default-compute@${PID}.iam.gserviceaccount.com`;
    expect(await refusal(R.inspect(input('R4'), s.deps))).toMatch(/^start-state.*awardCrowns service account/);
    row.serviceConfig.serviceAccountEmail = saved;
    const job = s.cloud.jobs.get(scheduleJobName('cleanupAbandonedArrivedHandoffs'));
    s.cloud.jobs.delete(job.name);
    expect(await refusal(R.inspect(input('R4'), s.deps))).toMatch(/^schedule-state/);
    s.cloud.jobs.set(job.name, job);
  });
});

describe('release failure and recovery', () => {
  it('fails an attempt that changes an unrelated function, and blocks what follows', async () => {
    const holder = {};
    const s = setup({ behaviour: { afterHook: () => { if (holder.tamper) fn(holder.cloud, 'claimSpot').serviceConfig.availableMemory = '1Gi'; } } });
    holder.cloud = s.cloud;
    await through(s, 'A', 'B');
    holder.tamper = true;
    const out = await run(s, 'R1');
    expect(out.status).toBe('failed');
    expect(out.problems.join(';')).toMatch(/claimSpot changed/);
    expect(await refusal(R.inspect(input('R2'), s.deps))).toMatch(/^predecessor-missing/);
    expect(R.status(s.deps).blocking).toEqual([out.attemptId]);
  });
  it('records a partial deploy as failed, and retries it only with a decision that names it', async () => {
    const holder = { partial: false };
    const s = setup({ behaviour: { only: ids => (holder.partial ? ids.slice(0, 2) : ids) } });
    await through(s, 'A', 'B');
    holder.partial = true;
    const first = await run(s, 'R1');
    expect(first.status).toBe('failed');
    holder.partial = false;
    expect(await refusal(run(s, 'R1'))).toMatch(/^journal-/);
    const retry = await run(s, 'R1', { resolves: [first.attemptId] });
    expect({ status: retry.status, problems: retry.problems || [] }).toEqual({ status: 'verified', problems: [] });
    await through(s, 'R2');
  });
  it('leaves an unreadable result unresolved until reconcile, and never relaunches', async () => {
    const holder = { down: false };
    const s = setup({ behaviour: { afterHook: () => { if (holder.arm) holder.down = true; } } });
    const real = s.deps.live;
    s.deps.live = { ...real, stableSnapshot: async () => { if (holder.down) throw new Error('metadata unavailable'); return real.stableSnapshot(); } };
    await through(s, 'A', 'B');
    holder.arm = true;
    const out = await run(s, 'R1');
    expect(out.status).toBe('unresolved');
    holder.down = false; holder.arm = false;
    const launches = s.launch.calls.length;
    expect(await refusal(R.execute({ ...input('R1'), decision: '{}' }, s.deps))).toMatch(/^journal-unresolved/);
    expect((await R.reconcile({ attempt: out.attemptId, processGone: false }, s.deps)).status).toBe('verified');
    expect(s.launch.calls.length).toBe(launches);
  });
  it('refuses a replayed decision', async () => {
    let n = 0; let armed = false;
    const s = setup();
    const base = s.deps.github;
    s.deps.github = async p => (armed && p.endsWith('/ParQueen/branches/main') && ++n === 2 ? { status: 503, date: new Date(t).toUTCString(), body: null } : base(p));
    await through(s, 'A', 'B');
    const i = input('R1');
    const { expected } = await R.inspect(i, s.deps);
    const decision = signDecision(expected, key, { now: t }).text;
    armed = true;
    expect(await refusal(R.execute({ ...i, decision }, s.deps))).toMatch(/^github-unavailable/);
    armed = false;
    expect(await refusal(R.execute({ ...i, decision }, s.deps))).toMatch(/^journal-decision-consumed/);
  });
});
