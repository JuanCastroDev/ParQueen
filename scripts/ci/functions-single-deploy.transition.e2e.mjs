// Part of the Functions deploy runner suite (T07 transition); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
// Functions deploy runner: the A→B lifecycle and the adversarial cases (T03-T09, T11-T13).
// Every case runs against disposable standalone repositories, ephemeral keys and a fake cloud
// reached through the runner's real GET adapter. Nothing here touches the network or production.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as P from './functions-deploy-policy.mjs';
import * as R from './functions-single-deploy.mjs';
import { openJournal } from './functions-deploy-journal.mjs';
import {
  makeKey, buildCanonical, fakeCloud, defaultFleet, fakeCli, fakeGithub, simDeps, signDecision, signDeviceProof, functionsFiles,
  readRepo, tmp, g, storedZip, walkUpload, PID,
} from './functions-deploy-fixtures.mjs';

vi.setConfig({ testTimeout: 120000 });
const key = makeKey();
const t0 = Date.now();
let t = t0;
const clock = () => t;
let repo;
beforeAll(() => { repo = buildCanonical({ key, now: t0 }); }, 120000);

const inputA = (o = {}) => ({ operation: 'A', plan: repo.planA, planPr: 11, deviceProof: null, ...o });
const inputB = (o = {}) => ({ operation: 'B', plan: repo.planB, planPr: 12, deviceProof: null, ...o });
function setup(o = {}) {
  t = o.now ?? t0;
  const cloud = o.cloud || fakeCloud(o.fleet);
  const launch = o.launch || fakeCli(cloud, o.behaviour);
  const deps = simDeps({ repo: o.repo || repo, cloud, key, clock, launch, github: o.github, stateDir: o.stateDir, overrides: o.overrides });
  return { cloud, launch, deps };
}
const proof = () => signDeviceProof(key, { now: t }).text;
async function runA(s, { deviceProof = proof(), sign = exp => signDecision(exp, key, { now: t }).text, input = inputA } = {}) {
  const ins = await R.inspect(input({ deviceProof }), s.deps);
  return R.execute({ ...input({ deviceProof }), decision: sign(ins.expected) }, s.deps);
}
async function runB(s, { sign = exp => signDecision(exp, key, { now: t }).text } = {}) {
  const ins = await R.inspect(inputB(), s.deps);
  return R.execute({ ...inputB(), decision: sign(ins.expected) }, s.deps);
}
async function refusal(promise) {
  try { await promise; } catch (e) { return e.code; }
  throw new Error('expected a refusal');
}
const snapshotOf = async s => (await s.deps.live.stableSnapshot()).snapshot;
const fnRow = (snap, id) => snap.functions.find(f => f.id === id);
const stages = (deps, id) => openJournal(join(deps.stateDir, 'journal-simulation'), { environment: 'simulation' }).records(id).map(r => r.stage);

describe('T07 transition model refuses or fails anything but the exact transition', () => {
  const variants = {
    'an unexpected denied sibling': fl => fl.push({ id: 'otherFn', hash: P.DENIED.hashes[0], rev: 'otherfn-00002-abc', sa: 'x@y', max: 20 }),
    'B at a different start': fl => { fl[1].rev = 'generatesmartreplies-00016-new'; },
    'a denied hash under a new revision name': fl => { fl[0].rev = 'sendmessage-00011-zzz'; },
  };
  for (const [name, mutate] of Object.entries(variants)) {
    it(`refuses A before dispatch with ${name}`, async () => {
      const fleet = defaultFleet(); mutate(fleet);
      const s = setup({ fleet });
      expect(await refusal(R.inspect(inputA({ deviceProof: proof() }), s.deps))).toBe('start-state');
      expect(s.cloud.state.mutations).toBe(0);
    });
  }
  it('refuses A when its service carries a tag or split traffic', async () => {
    for (const edit of [
      svc => svc.trafficStatuses.push({ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'sendmessage-00009-old', percent: 0, tag: 'old' }),
      svc => { svc.trafficStatuses = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'sendmessage-00010-ney', percent: 90 }, { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'sendmessage-00009-old', percent: 10 }]; },
    ]) {
      const s = setup();
      edit(s.cloud.svcs.get(`projects/${PID}/locations/us-central1/services/sendmessage`));
      s.cloud.revs.set(`projects/${PID}/locations/us-central1/services/sendmessage/revisions/sendmessage-00009-old`, JSON.parse(JSON.stringify(
        s.cloud.revs.get(`projects/${PID}/locations/us-central1/services/sendmessage/revisions/sendmessage-00010-ney`))));
      s.cloud.revs.get(`projects/${PID}/locations/us-central1/services/sendmessage/revisions/sendmessage-00009-old`).name = `projects/${PID}/locations/us-central1/services/sendmessage/revisions/sendmessage-00009-old`;
      expect(await refusal(R.inspect(inputA({ deviceProof: proof() }), s.deps))).toBe('start-state');
    }
  });
  it('fails (never verifies) when both targets change together, and blocks B', async () => {
    const s = setup({ behaviour: { afterHook: async () => {} } });
    const cloud = s.cloud;
    const inner = s.launch;
    s.deps.launch = async (args, opts) => { const r = await inner(args, opts); cloud.deploy('generateSmartReplies', { hash: 'a'.repeat(40), upload: Buffer.from('x') }); return r; };
    const a = await runA(s);
    expect(a.status).toBe('failed');
    expect(a.problems.join('\n')).toMatch(/generateSmartReplies changed|denied states after/);
    expect(await refusal(R.inspect(inputB(), s.deps))).toBe('predecessor-missing');
  }, 60000);
  it('fails when traffic returns to the old revision', async () => {
    const s = setup();
    const inner = s.launch;
    s.deps.launch = async (args, opts) => {
      const r = await inner(args, opts);
      const svc = s.cloud.svcs.get(`projects/${PID}/locations/us-central1/services/sendmessage`);
      svc.trafficStatuses = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'sendmessage-00010-ney', percent: 100 }];
      return r;
    };
    const a = await runA(s);
    expect(a.status).toBe('failed');
  }, 60000);
  it('fails on a label that matches with the wrong uploaded bytes, and on a wrong label', async () => {
    const s1 = setup({ behaviour: { upload: files => storedZip(files.map(([n, b]) => [n, n === 'index.js' ? Buffer.concat([b, Buffer.from('\n// swapped\n')]) : b])) } });
    const a1 = await runA(s1);
    expect(a1.status).toBe('failed');
    expect(a1.problems.join('\n')).toMatch(/upload differs index\.js/);
    const s2 = setup({ behaviour: { hash: 'b'.repeat(40) } });
    const a2 = await runA(s2);
    expect(a2.status).toBe('failed');
    expect(a2.problems.join('\n')).toMatch(/predicted label/);
  }, 60000);
  it('fails when a file is edited after the predeploy hook (upload no longer matches the manifest)', async () => {
    const s = setup({ behaviour: { afterHook: async ({ cwd }) => { const f = join(cwd, 'functions', 'productAccess.js'); spawnSync(process.platform === 'win32' ? 'attrib' : 'chmod', process.platform === 'win32' ? ['-R', f] : ['u+w', f]); writeFileSync(f, 'module.exports = { evil: 1 };\n'); } } });
    const a = await runA(s);
    expect(a.status).toBe('failed');
    expect(a.problems.join('\n')).toMatch(/upload differs productAccess\.js|predicted label/);
  }, 60000);
  it('refuses at the hook when the workspace is edited before it (no deploy happens)', async () => {
    const s = setup({ behaviour: { before: async ({ cwd }) => { writeFileSync(join(cwd, 'functions', 'extra.js'), '// extra\n'); } } });
    const a = await runA(s);
    expect(a.status).toBe('not-applied');
    expect(s.cloud.state.mutations).toBe(0);
  }, 60000);
});


