// Part of the Functions deploy runner suite: release stages R1..Rn, after Operations A and B.
// Disposable repositories, ephemeral keys and a fake cloud reached through the runner's real GET
// adapter. Nothing here touches the network or production.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { MANIFEST_PATH, REPLACED_ACCOUNTS, buildManifest, serialize } from './functions-deploy-release-manifest.mjs';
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
const svcName = id => `projects/${PID}/locations/${P.REGION}/services/${id.toLowerCase()}`;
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
  it('equals its generator in stages, order and modes, and in the two functions whose account it replaces', () => {
    expect(serialize(buildManifest(releaseDiscovery()))).toBe(readFileSync(MANIFEST_PATH, 'utf8').replace(/\r\n/g, '\n'));
    expect(Object.keys(REPLACED_ACCOUNTS)).toEqual(['adminSuspendUser', 'adminUnsuspendUser']);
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

describe('the recorded start state', () => {
  const denied = /^start-state: .*unexpected denied state/;
  it('records exactly three functions that share a denied label, none of them an operation', () => {
    expect(P.DENIED_LABEL_SIBLINGS.map(s => s.function)).toEqual(['analyzeSign', 'generateListingDescription', 'exchangePhoneAuthSession']);
    for (const s of P.DENIED_LABEL_SIBLINGS) {
      expect(P.DENIED.hashes).toContain(s.hash);
      expect(P.DENIED.revisions).not.toContain(s.revision);
      expect(s.revision.startsWith(`${s.function.toLowerCase()}-`)).toBe(true);
    }
  });
  it('accepts them only as recorded: another revision, label or function with a denied label refuses A', async () => {
    const [sign, listing, phone] = P.DENIED_LABEL_SIBLINGS.map(s => s.function);
    for (const change of [
      c => { const f = fn(c, sign); f.serviceConfig.revision = 'analyzesign-00016-new'; },
      c => { fn(c, listing).labels['firebase-functions-hash'] = P.DENIED.hashes[0]; },
      c => { fn(c, phone).labels['firebase-functions-hash'] = P.DENIED.hashes[1]; },
      c => { fn(c, 'claimSpot').labels['firebase-functions-hash'] = P.DENIED.hashes[0]; },
    ]) {
      const s = setup(); change(s.cloud);
      expect(await refusal(R.inspect(input('A'), s.deps))).toMatch(denied);
      expect(s.cloud.state.mutations).toBe(0);
    }
  });
  it('refuses a denied label on either operation in a later stage too', async () => {
    const s = setup(); await through(s, 'A', 'B', 'R1');
    for (const id of ['sendMessage', 'generateSmartReplies']) {
      const { labels } = fn(s.cloud, id); const now = labels['firebase-functions-hash'];
      for (const hash of P.DENIED.hashes) {
        labels['firebase-functions-hash'] = hash;
        expect(await refusal(R.inspect(input('R2'), s.deps))).toMatch(denied);
      }
      labels['firebase-functions-hash'] = now;
    }
  });
  it('says in the delta to sign which denied labels stay after A and after B', async () => {
    const before = (await setup().deps.live.stableSnapshot()).snapshot;
    const left = id => R.plannedDelta(P.OPERATIONS[id], before, 'a'.repeat(40)).deniedLeftAfter;
    expect(left('A')).toBe(`generateSmartReplies ${P.OPERATIONS.B.start.revision} (Operation B), and the labels recorded in DENIED_LABEL_SIBLINGS`);
    expect(left('B')).toBe('none, except the labels recorded in DENIED_LABEL_SIBLINGS');
  });
  it('seals the SDK shim with the workspace: the hook refuses a changed one, and nothing is written', async () => {
    const seen = [];
    const s = setup({ behaviour: { before: ({ cwd }) => {
      const shim = join(cwd, ...P.SDK_SHIM.path.split('/')); seen.push(readFileSync(shim, 'utf8'));
      chmodSync(shim, 0o644); writeFileSync(shim, `${P.SDK_SHIM.text}// edited`);
    } } });
    expect((await run(s, 'A')).status).toBe('not-applied');
    expect(seen).toEqual([P.SDK_SHIM.text]);
    expect(s.cloud.state.mutations).toBe(0);
  });
  it('moves the two suspension functions off their recorded account in R5, and accepts no other account', async () => {
    const holder = {};
    const s = setup({ behaviour: holder });
    await through(s, 'A', 'B', 'R1', 'R2', 'R3', 'R4');
    const [from, to] = ['parqueen-admin-write', 'parqueen-admin-auth'].map(n => `${n}@${PID}.iam.gserviceaccount.com`);
    const accounts = () => ['adminSuspendUser', 'adminUnsuspendUser'].map(id => fn(s.cloud, id).serviceConfig.serviceAccountEmail);
    expect(accounts()).toEqual([from, from]);
    const row = fn(s.cloud, 'adminSuspendUser').serviceConfig;
    row.serviceAccountEmail = `parqueen-user@${PID}.iam.gserviceaccount.com`;
    expect(await refusal(R.inspect(input('R5'), s.deps))).toMatch(/^start-state.*adminSuspendUser service account differs/);
    row.serviceAccountEmail = from;
    const shown = (await R.inspect(input('R5'), s.deps)).delta.functions;
    expect(shown.filter(f => f.serviceAccountBefore).map(f => [f.name, f.serviceAccountBefore, f.serviceAccount]))
      .toEqual([['adminSuspendUser', from, to], ['adminUnsuspendUser', from, to]]);
    holder.keepAccount = true;
    const kept = await run(s, 'R5');
    expect(kept.status).toBe('failed');
    expect(kept.problems.join(';')).toMatch(/adminSuspendUser service account differs from the reviewed one/);
    holder.keepAccount = false;
    const retry = await run(s, 'R5', { resolves: [kept.attemptId] });
    expect({ status: retry.status, problems: retry.problems || [] }).toEqual({ status: 'verified', problems: [] });
    expect(accounts()).toEqual([to, to]);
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
  it('refuses an existing function whose secret comes from another project, and accepts ours under any of its names', async () => {
    await through(s, 'R4');
    const [secret] = fn(s.cloud, 'analyzeSign').serviceConfig.secretEnvironmentVariables;
    secret.projectId = 'another-project';
    expect(await refusal(R.inspect(input('R5'), s.deps))).toMatch(/^start-state.*analyzeSign secret GEMINI_API_KEY is in another project/);
    secret.projectId = P.PROJECT.number;
    await through(s, 'R5');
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
  // One attempt after which `spoil` leaves new functions half-made, as when a step of their creation fails.
  const halfMade = (s, spoil) => {
    const { launch } = s.deps;
    s.deps.launch = async (...a) => { await launch(...a); spoil(); s.deps.launch = launch; return { code: 2, signal: null }; };
  };
  const remove = (s, id) => { s.cloud.fns.delete(fnName(id)); s.cloud.svcs.delete(svcName(id)); };
  it('refuses to repeat a stage over a new callable without its public invoker, until that function is deleted or its invoker set', async () => {
    const s = setup(); await through(s, 'A', 'B');
    // The CLI sets a callable's public invoker only when it creates the function.
    halfMade(s, () => { for (const id of ['openConversation', 'startRequest']) s.cloud.iams.set(svcName(id), { etag: 'x' }); });
    const first = await run(s, 'R1');
    expect(first.status).toBe('failed');
    const missing = ['openConversation', 'startRequest'].map(id => `${id} public invoker is false`);
    expect(first.problems).toEqual(expect.arrayContaining(missing));
    expect(await refusal(R.inspect(input('R1'), s.deps))).toBe(`start-state: start-state: ${missing.join('; ')}`);
    remove(s, 'openConversation');
    expect(await refusal(R.inspect(input('R1'), s.deps))).toBe(`start-state: start-state: ${missing[1]}`);
    s.cloud.iams.set(svcName('startRequest'), { bindings: [{ role: 'roles/run.invoker', members: ['allUsers'] }] });
    const again = await run(s, 'R1', { resolves: [first.attemptId] });
    expect({ status: again.status, problems: again.problems || [] }).toEqual({ status: 'verified', problems: [] });
    expect(again.receipt.after.targets.map(x => x.service.invokerPublic)).toEqual([true, true, true, true]);
    await through(s, 'R2');
  });
  it('fails a new trigger that others may invoke, and does not repeat the stage over it until its policy is its own', async () => {
    const s = setup(); await through(s, 'A', 'B', 'R1');
    const [open, unchecked] = ['screenClientChat', 'syncPublicProfile'].map(svcName);
    halfMade(s, () => {
      s.cloud.iams.set(open, { bindings: [{ role: 'roles/run.invoker', members: ['allAuthenticatedUsers'] }] });
      s.cloud.svcs.get(unchecked).invokerIamDisabled = true;
    });
    const first = await run(s, 'R2');
    expect(first.status).toBe('failed');
    const wide = ['syncPublicProfile', 'screenClientChat'].map(id => `${id} may be invoked by others than its own account`);
    expect(first.problems).toEqual(expect.arrayContaining(wide));
    const writes = s.cloud.state.mutations;
    expect(await refusal(run(s, 'R2', { resolves: [first.attemptId] }))).toBe(`start-state: start-state: ${wide.join('; ')}`);
    s.cloud.iams.set(open, { etag: 'x' });
    expect(await refusal(R.inspect(input('R2'), s.deps))).toBe(`start-state: start-state: ${wide[0]}`);
    expect(s.cloud.state.mutations).toBe(writes);
    delete s.cloud.svcs.get(unchecked).invokerIamDisabled;
    const again = await run(s, 'R2', { resolves: [first.attemptId] });
    expect({ status: again.status, problems: again.problems || [] }).toEqual({ status: 'verified', problems: [] });
    await through(s, 'R3');
  });
  it('leaves a stage unresolved while a new function has no service; once that function is deleted, reconcile decides and the repeat verifies', async () => {
    const s = setup(); await through(s, 'A', 'B');
    halfMade(s, () => {
      const f = fn(s.cloud, 'startRequest'); f.state = 'FAILED'; s.cloud.svcs.delete(svcName('startRequest'));
      for (const k of ['service', 'revision', 'uri']) delete f.serviceConfig[k];
    });
    const { status, attemptId } = await run(s, 'R1');
    expect(status).toBe('unresolved');
    const reconciled = async () => (await R.reconcile({ attempt: attemptId, processGone: false }, s.deps)).status;
    expect(await reconciled()).toBe('unresolved');
    expect(await refusal(R.inspect(input('R1'), s.deps))).toMatch(/^metadata-incomplete: .*startRequest\.serviceConfig\.service/);
    remove(s, 'startRequest');
    expect(await reconciled()).toBe('failed');
    expect((await run(s, 'R1', { resolves: [attemptId] })).status).toBe('verified');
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
