import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PLAN_SCHEMA, SESSION_ENV, REFUSED_HASHES, REFUSED_REVISIONS, envDigest, validatePlan, validateFunctionId, checkSelector,
  sourceHashOfDir, predictHash, namesDigest, compareInventories, prepare, runControlled, execute,
  gitAdapter, bindingFor,
} from './functions-single-deploy.mjs';
import { check as hookCheck } from './functions-deploy-session-guard.mjs';

// No test here contacts Firebase or Google Cloud. The CLI, the live inventory, the live
// environment, endpoint discovery and founder evidence are all mocks.
const HOOK = fileURLToPath(new URL('./functions-deploy-session-guard.mjs', import.meta.url));
const PROJECT = 'parkqueen-46475363-ccf36';
const PLAN_PATH = 'scripts/ci/functions-deploy-plans/test-plan.json';
const g = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' }).trim();
const ENV = { WAITLIST_CONFIRM_BASE_URL: 'x' };
const ENV_DIGEST = envDigest(ENV);

const RUNTIME = {
  serviceAccount: 'parqueen-user@parkqueen-46475363-ccf36.iam.gserviceaccount.com', memory: 256, cpu: 1, timeout: 60,
  minInstances: 0, maxInstances: 20, concurrency: 80, ingress: 'ALLOW_ALL', secrets: [], envKeys: ['WAITLIST_CONFIRM_BASE_URL'], envDigest: ENV_DIGEST,
};
const row = (fn, extra = {}) => ({ fn, region: 'us-central1', state: 'ACTIVE', hash: `h-${fn}`, revision: `${fn}-00001-abc`, updateTime: 't0', sourceGeneration: '1', runtime: 'nodejs22', trigger: 'https', ...RUNTIME, traffic: [{ revision: `${fn}-00001-abc`, percent: 100 }], ...extra });
const others = Array.from({ length: 52 }, (_, i) => row(`fn${String(i).padStart(2, '0')}`));

function fixture({ planOverrides = {}, extraFiles = {}, firebaseJson = { functions: { source: 'functions', predeploy: ['node hook'] } } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pq-single-deploy-')));
  mkdirSync(join(root, 'functions'), { recursive: true });
  mkdirSync(join(root, 'scripts', 'ci', 'functions-deploy-plans'), { recursive: true });
  writeFileSync(join(root, '.firebaserc'), JSON.stringify({ projects: { app: PROJECT } }));
  writeFileSync(join(root, 'firebase.json'), JSON.stringify(firebaseJson));
  writeFileSync(join(root, 'functions', 'index.js'), "exports.sendMessage = 1;\n");
  writeFileSync(join(root, 'functions', 'package.json'), '{"name":"f"}\n');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  for (const [p, c] of Object.entries(extraFiles)) writeFileSync(join(root, p), c);
  g(root, 'init', '-q', '-b', 'main');
  g(root, 'add', '-A'); g(root, 'commit', '-q', '-m', 'base');
  // Stands in for the signed PR head: same functions tree as what main deploys.
  const prHead = g(root, 'rev-parse', 'HEAD');
  const sourceHash = sourceHashOfDir(join(root, 'functions'));
  const target = row('sendMessage');
  const before = [...others, target];
  const plan = {
    schema: PLAN_SCHEMA, project: PROJECT, region: 'us-central1', codebase: 'default', function: 'sendMessage',
    functionsTree: g(root, 'rev-parse', 'HEAD:functions'),
    expectedHash: predictHash({ sourceHash, env: ENV, secretVersions: {} }),
    current: { hash: target.hash, revision: target.revision }, runtime: { ...RUNTIME },
    inventory: { count: before.length, namesSha256: namesDigest(before) },
    founderEvidence: { pr: 999, head: prHead, base: 'b'.repeat(40), tree: g(root, 'rev-parse', 'HEAD^{tree}') },
    holdException: 'HOLD-EXCEPTION-TEST-ONLY', ...planOverrides,
  };
  writeFileSync(join(root, PLAN_PATH), JSON.stringify(plan, null, 2) + '\n');
  g(root, 'add', '-A'); g(root, 'commit', '-q', '-m', 'plan');
  g(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const deps = {
    git: gitAdapter,
    discover: async () => [{ id: 'sendMessage', runtime: { serviceAccount: RUNTIME.serviceAccount, secretKeys: [] } }, ...others.map(o => ({ id: o.fn, runtime: {} }))],
    listFunctions: async () => before.map(r => ({ ...r })),
    liveEnv: async () => ({ ...ENV }),
    userEnv: async () => ({ ...ENV }),
    verifyEvidence: async () => ({ ok: true }),
  };
  return { root, plan, before, deps, prHead, input: { root, plan: PLAN_PATH } };
}

const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code || e.message; } };

describe('plan and selector validation', () => {
  it('accepts exactly one plain function id', () => {
    expect(validateFunctionId('sendMessage')).toBe('sendMessage');
    for (const bad of ['', 'default', 'functions', 'a,b', 'a:b', 'send-Message', 'send.Message', 'send Message', '1abc', 'functions:sendMessage', null, 7]) {
      expect(() => validateFunctionId(bad)).toThrow();
    }
  });
  it('rejects a selector that would also match a group or prefix endpoint, or a missing endpoint', () => {
    expect(checkSelector('sendMessage', ['sendMessage', 'deleteChat'])).toBe('functions:sendMessage');
    expect(() => checkSelector('sendMessage', ['sendMessage', 'sendMessage-admin'])).toThrow(/target-ambiguous/);
    expect(() => checkSelector('sendMessage', ['deleteChat'])).toThrow(/target-ambiguous/);
  });
  it('rejects missing, extra or malformed plan fields and refused hashes', () => {
    const { plan } = fixture();
    expect(validatePlan({ ...plan })).toBeTruthy();
    const { holdException, ...missing } = plan;
    expect(() => validatePlan(missing)).toThrow(/plan-shape/);
    expect(() => validatePlan({ ...plan, extra: 1 })).toThrow(/plan-shape/);
    expect(() => validatePlan({ ...plan, region: 'us-east1' })).toThrow(/plan-region/);
    expect(() => validatePlan({ ...plan, codebase: 'other' })).toThrow(/plan-codebase/);
    expect(() => validatePlan({ ...plan, function: 'default' })).toThrow(/target-broad/);
    for (const h of REFUSED_HASHES) expect(() => validatePlan({ ...plan, expectedHash: h })).toThrow(/refused-hash/);
    expect(() => validatePlan({ ...plan, runtime: { ...plan.runtime, extra: 1 } })).toThrow(/plan-runtime/);
  });
});

describe('prepare: refusals before any CLI run', () => {
  it('passes for a clean main checkout that matches the plan, and builds the only allowed command', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    expect(r.args).toEqual(['deploy', '--project', PROJECT, '--only', 'functions:sendMessage', '--non-interactive']);
    expect(r.approval).toMatch(/^FOUNDER GO parkqueen-46475363-ccf36 functions:sendMessage [0-9a-f]{40} plan:[0-9a-f]{16} live:[0-9a-f]{16}$/);
  });
  it('refuses extra input, a plan outside the plan directory and a dirty or untracked upload', async () => {
    const f = fixture();
    expect(await code(prepare({ ...f.input, only: 'functions' }, f.deps))).toBe('input-shape');
    expect(await code(prepare({ ...f.input, plan: 'firebase.json' }, f.deps))).toBe('plan-path');
    writeFileSync(join(f.root, 'functions', '.env.local'), 'X=1\n');
    expect(await code(prepare(f.input, f.deps))).toBe('dirty-checkout');
  });
  it('refuses when HEAD is not main, not origin/main, or the plan is not committed', async () => {
    let f = fixture();
    g(f.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD~1');
    expect(await code(prepare(f.input, f.deps))).toBe('not-origin-main');
    f = fixture();
    g(f.root, 'checkout', '-q', '-b', 'other'); g(f.root, 'commit', '-q', '--allow-empty', '-m', 'x');
    expect(await code(prepare(f.input, f.deps))).toBe('not-main');
  });
  it('refuses a functions tree, project, inventory, live-state, env or declared-runtime mismatch', async () => {
    let f = fixture({ planOverrides: { functionsTree: 'd'.repeat(40) } });
    expect(await code(prepare(f.input, f.deps))).toBe('functions-tree-mismatch');
    f = fixture({ planOverrides: { project: 'some-other-project' } });
    expect(await code(prepare(f.input, f.deps))).toBe('project-not-configured');
    f = fixture();
    expect(await code(prepare(f.input, { ...f.deps, listFunctions: async () => f.before.slice(1) }))).toBe('inventory-mismatch');
    expect(await code(prepare(f.input, { ...f.deps, listFunctions: async () => f.before.map(r => r.fn === 'sendMessage' ? { ...r, hash: 'drift' } : r) }))).toBe('live-state-mismatch');
    expect(await code(prepare(f.input, { ...f.deps, listFunctions: async () => f.before.map(r => r.fn === 'sendMessage' ? { ...r, envDigest: 'changed' } : r) }))).toBe('env-mismatch');
    expect(await code(prepare(f.input, { ...f.deps, discover: async () => [{ id: 'sendMessage', runtime: { serviceAccount: 'parqueen-ai@x.iam.gserviceaccount.com' } }] }))).toBe('declared-runtime-mismatch');
    expect(await code(prepare(f.input, { ...f.deps, discover: async () => [{ id: 'sendMessage', runtime: { secretKeys: ['GEMINI_API_KEY'] } }] }))).toBe('declared-runtime-mismatch');
  });
  it('refuses an ambiguous selector discovered in the actual source', async () => {
    const f = fixture();
    expect(await code(prepare(f.input, { ...f.deps, discover: async () => [{ id: 'sendMessage' }, { id: 'sendMessage-v2' }] }))).toBe('target-ambiguous');
  });
  it('refuses when the bytes that would upload do not produce the planned hash', async () => {
    const f = fixture();
    // Same user env, different CLI-added env: the reads agree, but the hashed env is not the planned one.
    expect(await code(prepare(f.input, { ...f.deps, liveEnv: async () => ({ ...ENV, GCLOUD_PROJECT: 'other' }) }))).toBe('predicted-hash-mismatch');
  });
  it('refuses without verified founder evidence', async () => {
    const f = fixture();
    expect(await code(prepare(f.input, { ...f.deps, verifyEvidence: async () => ({ ok: false, reason: 'missing' }) }))).toBe('founder-evidence');
  });
  it('execute refuses a missing or inexact approval, then a CLI that is not the pinned version, before any launch', async () => {
    const f = fixture();
    expect(await code(execute(f.input, undefined, { ...f.deps }))).toBe('approval-mismatch');
    expect(await code(execute(f.input, 'FOUNDER GO yes', { ...f.deps }))).toBe('approval-mismatch');
    const { approval } = await prepare(f.input, f.deps);
    expect(await code(execute(f.input, `${approval} `, { ...f.deps }))).toBe('approval-mismatch');
    const saved = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = realpathSync(mkdtempSync(join(tmpdir(), 'pq-no-cli-')));
    try { expect(await code(execute(f.input, approval, { ...f.deps }))).toBe('cli-version'); }
    finally { process.env.LOCALAPPDATA = saved; }
  });
  it('refuses a target that is not ACTIVE, serves split traffic, or whose env reads disagree', async () => {
    const f = fixture();
    const live = (over) => ({ ...f.deps, listFunctions: async () => f.before.map(r => r.fn === 'sendMessage' ? { ...r, ...over } : { ...r }) });
    expect(await code(prepare(f.input, live({ state: 'DEPLOYING' })))).toBe('target-not-active');
    expect(await code(prepare(f.input, live({ traffic: [{ revision: 'sendMessage-00001-abc', percent: 50 }, { revision: 'sendMessage-00000-old', percent: 50 }] })))).toBe('target-traffic');
    expect(await code(prepare(f.input, live({ traffic: [{ revision: 'sendMessage-00000-old', percent: 100 }] })))).toBe('target-traffic');
    expect(await code(prepare(f.input, { ...f.deps, liveEnv: async () => ({ ...ENV, EXTRA: '1' }) }))).toBe('live-env-inconsistent');
  });
  it('an approval prepared against one live inventory is refused once anything in production changes', async () => {
    const f = fixture();
    const first = await prepare(f.input, f.deps);
    const moved = { ...f.deps, listFunctions: async () => f.before.map(r => r.fn === 'fn11' ? { ...r, updateTime: 't7' } : { ...r }) };
    const second = await prepare(f.input, moved);
    expect(second.approval).not.toBe(first.approval);
    expect(await code(execute(f.input, first.approval, moved))).toBe('approval-mismatch');
  });
  it('refuses founder evidence that does not cover the functions source being deployed', async () => {
    let f = fixture();
    expect(await code(prepare(f.input, f.deps))).toBe('ok');
    f = fixture({ planOverrides: { founderEvidence: { pr: 999, head: 'e'.repeat(40), base: 'b'.repeat(40), tree: 'c'.repeat(40) } } });
    expect(await code(prepare(f.input, f.deps))).toBe('evidence-head-missing');
    // Evidence signed for a head whose functions tree differs from what main would upload.
    const other = fixture();
    writeFileSync(join(other.root, 'functions', 'index.js'), 'exports.sendMessage = 3;\n');
    g(other.root, 'checkout', '-q', '-b', 'pr'); g(other.root, 'commit', '-q', '-am', 'different functions');
    const stale = g(other.root, 'rev-parse', 'HEAD'); g(other.root, 'checkout', '-q', 'main');
    writeFileSync(join(other.root, 'functions', 'index.js'), 'exports.sendMessage = 1;\n');
    const planObj = { ...other.plan, founderEvidence: { ...other.plan.founderEvidence, head: stale } };
    writeFileSync(join(other.root, PLAN_PATH), JSON.stringify(planObj, null, 2) + '\n');
    g(other.root, 'add', '-A'); g(other.root, 'commit', '-q', '-m', 'stale evidence plan'); g(other.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(await code(prepare(other.input, other.deps))).toBe('evidence-functions-tree');
  });
  it('refuses when the env the CLI would load from the upload differs from the plan', async () => {
    const f = fixture();
    expect(await code(prepare(f.input, { ...f.deps, userEnv: async () => ({ ...ENV, WAITLIST_CONFIRM_BASE_URL: 'y' }) }))).toBe('user-env-mismatch');
    expect(await code(prepare(f.input, { ...f.deps, userEnv: async () => ({}) }))).toBe('user-env-mismatch');
  });
  it('refuses a firebase.json with another or additional functions codebase (a selector could name it)', async () => {
    let f = fixture({ firebaseJson: { functions: [{ source: 'functions', codebase: 'default' }, { source: 'other', codebase: 'sendMessage' }] } });
    expect(await code(prepare(f.input, f.deps))).toBe('config-codebases');
    f = fixture({ firebaseJson: { functions: { source: 'functions', codebase: 'sendMessage' } } });
    expect(await code(prepare(f.input, f.deps))).toBe('config-codebases');
  });
  it('a modified plan (any byte after commit) or a stale plan (live state moved on) is refused', async () => {
    let f = fixture();
    writeFileSync(join(f.root, PLAN_PATH), readFileSync(join(f.root, PLAN_PATH), 'utf8').replace('HOLD-EXCEPTION-TEST-ONLY', 'HOLD-EXCEPTION-EDITED'));
    expect(await code(prepare(f.input, f.deps))).toBe('dirty-checkout');
    f = fixture();
    expect(await code(prepare(f.input, { ...f.deps, listFunctions: async () => f.before.map(r => r.fn === 'sendMessage' ? { ...r, revision: 'sendMessage-00002-new' } : r) }))).toBe('live-state-mismatch');
  });
  it('a refused hash cannot be planned as a recovery target', () => {
    const { plan } = fixture();
    for (const h of REFUSED_HASHES) expect(() => validatePlan({ ...plan, expectedHash: h, holdException: 'RECOVERY-TEST' })).toThrow(/refused-hash/);
  });
});

describe('inventory comparison', () => {
  const plan = { function: 'sendMessage', expectedHash: 'new', runtime: { ...RUNTIME, maxInstances: null } };
  const before = [...others, row('sendMessage')];
  const good = () => [...others.map(r => ({ ...r })), row('sendMessage', { hash: 'new', revision: 'sendMessage-00002-xyz', updateTime: 't1', sourceGeneration: '2', maxInstances: null, traffic: [{ revision: 'sendMessage-00002-xyz', percent: 100 }] })];
  it('passes when only the target changed, as planned', () => {
    expect(compareInventories(before, good(), plan)).toEqual({ ok: true, problems: [] });
  });
  it('fails when a sibling changed, a function appeared or vanished, or the target drifted from the plan', () => {
    const sib = good(); sib[3] = { ...sib[3], updateTime: 't9' };
    expect(compareInventories(before, sib, plan).problems).toContain('fn03.updateTime changed');
    expect(compareInventories(before, [...good(), row('surprise')], plan).problems).toContain('new function: surprise');
    expect(compareInventories(before, good().slice(1), plan).problems).toContain('missing after: fn00');
    const t = good(); t[52] = { ...t[52], secrets: ['GEMINI_API_KEY@3'] };
    expect(compareInventories(before, t, plan).problems).toContain('sendMessage.secrets != planned');
    const h = good(); h[52] = { ...h[52], hash: 'other' };
    expect(compareInventories(before, h, plan).problems.join()).toMatch(/hash other != planned/);
    expect(compareInventories(before, before, plan).ok).toBe(false);
  });
  it('flags any function left serving a refused revision (for example after a traffic rollback)', () => {
    for (const rev of REFUSED_REVISIONS) {
      const t = good(); t[52] = { ...t[52], revision: rev, traffic: [{ revision: rev, percent: 100 }] };
      expect(compareInventories(before, t, plan).problems).toContain(`sendMessage serves refused revision ${rev}`);
      // Traffic shifted on a sibling's Cloud Run service, with its function record untouched.
      const s2 = good(); s2[5] = { ...s2[5], traffic: [{ revision: rev, percent: 100 }] };
      expect(compareInventories(before, s2, plan).problems).toEqual(expect.arrayContaining([`fn05 serves refused revision ${rev}`, 'fn05.traffic changed']));
    }
  });
  it('requires the target to end with all traffic on its new revision', () => {
    const t = good(); t[52] = { ...t[52], traffic: [{ revision: 'sendMessage-00001-abc', percent: 10 }, { revision: 'sendMessage-00002-xyz', percent: 90 }] };
    expect(compareInventories(before, t, plan).problems).toContain('sendMessage.traffic is not 100% on the new revision');
    const old = good(); old[52] = { ...old[52], traffic: [{ revision: 'sendMessage-00001-abc', percent: 100 }] };
    expect(compareInventories(before, old, plan).ok).toBe(false);
  });
});

function fakeCli({ hookEnv = env => env, skipHook = false } = {}) {
  return (args, { cwd, env }) => new Promise((ok) => {
    if (skipHook) return ok(0);
    const child = spawn(process.execPath, [HOOK], { cwd, env: hookEnv({ ...env, GCLOUD_PROJECT: args[2], PROJECT_DIR: cwd, RESOURCE_DIR: join(cwd, 'functions') }), stdio: 'ignore' });
    child.once('close', c => ok(c === 0 ? 0 : 2));
  });
}

describe('controlled run with the real predeploy hook (mocked CLI, mocked inventory)', () => {
  it('the hook consumes the one-time session and the receipt verifies the after-inventory', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    const after = f.before.map(x => x.fn === 'sendMessage' ? { ...x, hash: f.plan.expectedHash, revision: 'sendMessage-00002-new', updateTime: 't1', sourceGeneration: '2', traffic: [{ revision: 'sendMessage-00002-new', percent: 100 }] } : { ...x });
    let calls = 0;
    const receipt = await runControlled(r, fakeCli(), { listFunctions: async () => (++calls, after) });
    expect(receipt).toMatchObject({ verified: true, hookConsumed: true, cliExit: 0, problems: [] });
  });
  it('a deploy that never ran the hook (alternate config) is reported unverified', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    const receipt = await runControlled(r, fakeCli({ skipHook: true }), { listFunctions: async () => f.before });
    expect(receipt.verified).toBe(false);
    expect(receipt.problems[0]).toBe('predeploy authorization was not consumed');
  });
  it('a failed CLI run after the hook is never verified, and the after-inventory is still recorded', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    let calls = 0;
    const receipt = await runControlled(r, async (args, o) => { await fakeCli()(args, o); return 2; }, { listFunctions: async () => (++calls, f.before) });
    expect(calls).toBe(1);
    expect(receipt).toMatchObject({ verified: false, hookConsumed: true, cliExit: 2 });
    expect(receipt.problems[0]).toBe('firebase command failed');
    expect(receipt.afterDigest).toMatch(/^[0-9a-f]{64}$/);
  });
  it('an interrupted run (launcher throws) still takes the after-inventory and is never verified', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    let calls = 0;
    const receipt = await runControlled(r, async () => { throw new Error('SIGINT'); }, { listFunctions: async () => (++calls, f.before) });
    expect(calls).toBe(1);
    expect(receipt.verified).toBe(false);
    expect(receipt.problems).toContain('firebase command interrupted');
  });
  it('a partial deploy (target replaced but a sibling also changed, CLI exit 2) lists every change', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    const after = f.before.map(x => x.fn === 'sendMessage' ? { ...x, hash: f.plan.expectedHash, revision: 'sendMessage-00002-new', updateTime: 't1', sourceGeneration: '2', traffic: [{ revision: 'sendMessage-00002-new', percent: 100 }] }
      : x.fn === 'fn07' ? { ...x, revision: 'fn07-00002-new', updateTime: 't1' } : { ...x });
    const receipt = await runControlled(r, async (args, o) => { await fakeCli()(args, o); return 2; }, { listFunctions: async () => after });
    expect(receipt.verified).toBe(false);
    expect(receipt.problems).toEqual(expect.arrayContaining(['firebase command failed', 'fn07.revision changed', 'fn07.updateTime changed']));
  });
  it('an unavailable after-inventory makes the receipt unverified instead of throwing', async () => {
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    const receipt = await runControlled(r, fakeCli(), { listFunctions: async () => { throw new Error('network'); } });
    expect(receipt.verified).toBe(false);
    expect(receipt.afterDigest).toBe(null);
    expect(receipt.problems.join()).toMatch(/after-inventory unavailable/);
  });
  it('the hook refuses a wrong project, a wrong source directory or source bytes changed after prepare', async () => {
    for (const mutate of [
      env => ({ ...env, GCLOUD_PROJECT: 'other-project-123' }),
      env => ({ ...env, RESOURCE_DIR: env.PROJECT_DIR }),
    ]) {
      const f = fixture();
      const r = await prepare(f.input, f.deps);
      const receipt = await runControlled(r, fakeCli({ hookEnv: mutate }), { listFunctions: async () => f.before });
      expect(receipt.hookConsumed).toBe(false);
      expect(receipt.verified).toBe(false);
    }
    const f = fixture();
    const r = await prepare(f.input, f.deps);
    const receipt = await runControlled(r, (args, o) => { writeFileSync(join(f.root, 'functions', 'index.js'), 'exports.sendMessage = 2;\n'); return fakeCli()(args, o); }, { listFunctions: async () => f.before });
    expect(receipt.hookConsumed).toBe(false);
  });
});

describe('the predeploy hook alone (any deploy from the default firebase.json)', () => {
  it('refuses with no session, a malformed session, an expired session and a replayed nonce', async () => {
    const f = fixture();
    const base = { PROJECT_DIR: f.root, RESOURCE_DIR: join(f.root, 'functions'), GCLOUD_PROJECT: PROJECT };
    expect(await code(hookCheck(base))).toBe('no session');
    expect(await code(hookCheck({ ...base, [SESSION_ENV]: '{"nonce":"x"}' }))).toBe('no session');
    const r = await prepare(f.input, f.deps);
    const binding = bindingFor(r);
    const expired = { nonce: 'a'.repeat(64), port: 9, expires: Date.now() - 1, binding };
    expect(await code(hookCheck({ ...base, [SESSION_ENV]: JSON.stringify(expired) }))).toBe('no session');
    // A copied session whose runner is gone cannot be consumed.
    const orphan = { nonce: 'a'.repeat(64), port: 9, expires: Date.now() + 60000, binding };
    expect(await code(hookCheck({ ...base, [SESSION_ENV]: JSON.stringify(orphan) }, { fetchImpl: async () => ({ status: 403 }) }))).toBe('consume');
  });
  it('as a process, exits non-zero with the refusal message and no session details', async () => {
    const f = fixture();
    const out = await new Promise((ok) => {
      const child = spawn(process.execPath, [HOOK], { env: { PATH: process.env.PATH, PROJECT_DIR: f.root, RESOURCE_DIR: join(f.root, 'functions'), GCLOUD_PROJECT: PROJECT } });
      let err = ''; child.stderr.on('data', d => { err += d; }); child.once('close', c => ok({ c, err }));
    });
    expect(out.c).toBe(1);
    expect(out.err).toMatch(/Functions deploy refused/);
  });
  it('is registered in the default firebase.json after the waitlist guard', () => {
    const cfg = JSON.parse(readFileSync(fileURLToPath(new URL('../../firebase.json', import.meta.url)), 'utf8'));
    expect(cfg.functions.predeploy).toEqual([
      'node "$PROJECT_DIR/scripts/release-preflight/waitlist-deploy-guard.mjs"',
      'node "$PROJECT_DIR/scripts/ci/functions-deploy-session-guard.mjs"',
    ]);
  });
});
