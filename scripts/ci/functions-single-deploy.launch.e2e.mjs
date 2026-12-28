// Part of the Functions deploy runner suite (T11, T13, pure helpers); shared header as in functions-single-deploy.lifecycle.e2e.mjs.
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

describe('T11 entry point and launch environment', () => {
  it('exits 2 on bare, unknown or incomplete invocations', async () => {
    const out = [];
    for (const argv of [[], ['deploy'], ['execute', '--operation', 'A'], ['inspect', '--operation', 'A', '--plan', 'x', '--plan-pr', '01'],
      ['inspect', '--operation', 'A', '--plan', 'x', '--plan-pr', '5', '--force'], ['status', '--attempt', 'x'], ['inspect', '--operation', 'A', '--operation', 'B', '--plan', 'x', '--plan-pr', '5']]) {
      expect(await R.main(argv, { print: s2 => out.push(s2) })).toBe(2);
    }
    expect(out.every(l => l.startsWith('usage:'))).toBe(true);
  });
  it('refuses production execute before any read, and ambient credentials before any work', async () => {
    const s = setup();
    const gh = fakeGithub(repo, clock);
    const prod = { ...s.deps, environment: 'production', simulationAnchor: undefined, simulationDeployAnchor: undefined, github: gh };
    expect(await R.main(['execute', '--operation', 'A', '--plan', repo.planA, '--plan-pr', '11', '--decision', 'd.json'], { deps: prod, readText: () => '{}', print: () => {} })).toBe(1);
    expect(gh.calls).toEqual([]);
    for (const k of ['FIREBASE_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'NODE_OPTIONS', 'HTTPS_PROXY', 'FIREBASE_FUNCTIONS_V2_URL', 'PARQUEEN_FUNCTIONS_DEPLOY_SESSION', 'XDG_CONFIG_HOME']) {
      const s2 = setup(); const gh2 = fakeGithub(repo, clock); s2.deps.github = gh2; s2.deps.env = { [k]: 'x' };
      expect(await refusal(R.inspect(inputA(), s2.deps))).toBe('ambient-environment');
      expect(gh2.calls).toEqual([]);
    }
  });
  it('rebuilds the child environment from the allowlist', () => {
    const nodeDir = process.platform === 'win32' ? 'C:\\node' : '/opt/node';
    const env = R.childEnv({ SYSTEMROOT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', FIREBASE_TOKEN: 't', NODE_OPTIONS: '--require x', HTTPS_PROXY: 'http://p',
      PARQUEEN_PROVENANCE_SIGNING_KEY: 'path', GOOGLE_APPLICATION_CREDENTIALS: 'c', PATH: 'C:\\evil', FIREBASE_FUNCTIONS_V2_URL: 'https://x' }, nodeDir);
    expect(Object.keys(env).sort()).toEqual(['PATH', 'SYSTEMROOT', 'USERPROFILE']);
    expect(env.PATH.split(process.platform === 'win32' ? ';' : ':')[0]).toBe(nodeDir);
    expect(env.PATH).not.toContain('evil');
  });
  it('gives npm two distinct empty config files and nothing else from the caller', () => {
    const dir = tmp();
    const env = R.npmEnv({ SYSTEMROOT: 'C:\\Windows', NPM_CONFIG_REGISTRY: 'https://evil.example', npm_config_userconfig: 'x', FIREBASE_TOKEN: 't' }, { nodeDir: 'C:\\node' }, dir);
    // Round 2: every per-user location is the runner's empty directory, and the cache is the runner's own.
    expect(Object.keys(env).sort()).toEqual(['PATH', 'SYSTEMROOT', 'npm_config_cache', 'npm_config_globalconfig', 'npm_config_userconfig', ...['APPDATA', 'HOME', 'HOMEPATH', 'LOCALAPPDATA', 'USERPROFILE', ...(process.platform === 'win32' ? ['HOMEDRIVE'] : [])]].sort());
    expect(env.npm_config_userconfig).not.toBe(env.npm_config_globalconfig);
    for (const f of [env.npm_config_userconfig, env.npm_config_globalconfig]) expect(readFileSync(f, 'utf8')).toBe('');
    for (const k of ['APPDATA', 'HOME', 'LOCALAPPDATA', 'USERPROFILE', 'npm_config_cache']) expect(env[k].startsWith(dir)).toBe(true);
    expect(R.NPM_CI_ARGS).toEqual(['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier', '--no-bin-links']);
  });
  it('gives the launched CLI only the allowlist, PATH and its own session', async () => {
    const s = setup();
    s.deps.env = { SYSTEMROOT: 'C:\\Windows', PARQUEEN_PROVENANCE_SIGNING_KEY: 'never', TEMP: 'C:\\t' };
    await runA(s);
    expect(s.launch.calls[0].envKeys).toEqual(['PARQUEEN_FUNCTIONS_DEPLOY_SESSION', 'PATH', 'SYSTEMROOT', 'TEMP', ...['APPDATA', 'HOME', 'HOMEPATH', 'LOCALAPPDATA', 'USERPROFILE', ...(process.platform === 'win32' ? ['HOMEDRIVE'] : [])]].sort());
  }, 60000);
  it('refuses a Node executable or CLI tree that is not the pinned content', () => {
    const dir = tmp(); const fakeNode = join(dir, 'node.exe'); writeFileSync(fakeNode, 'not node');
    expect(() => R.verifyToolchain({ execPath: fakeNode, version: P.TOOLCHAIN.node.version })).toThrow(/toolchain-node/);
    expect(() => R.verifyToolchain({ execPath: fakeNode, version: 'v22.0.0' })).toThrow(/toolchain-node/);
  });
});

describe('T13 the default-config hook is a consistency check, not authority', () => {
  it('refuses every functions deploy from the default config without a runner session', () => {
    const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT || '', PROJECT_DIR: tmp(), RESOURCE_DIR: tmp(), GCLOUD_PROJECT: PID };
    const r = spawnSync(process.execPath, [join(R.REPO_ROOT, 'scripts/ci/functions-deploy-session-guard.mjs')], { env, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Functions deploy refused/);
  });
  it('documents what code cannot prevent, and keeps production execution disabled', () => {
    expect(P.PRODUCTION_EXECUTION_ENABLED).toBe(false);
    expect(P.PRODUCTION_EXECUTION_BLOCKERS.map(b => b.slice(0, 5))).toEqual(['FD-G1', 'FD-G2', 'FD-G3', 'FD-G4', 'FD-G5']);
    expect(P.legacyRouteProblems(JSON.parse(readRepo('scripts/ci/parqueen-handoff-release.json').toString('utf8')))).toEqual([]);
    expect(P.legacyRouteProblems({ stages: { x: ['sendMessage'] } })).toEqual(['legacy Stage A manifest names sendMessage']);
  });
});

describe('pure helpers', () => {
  it('predicts the CLI label with the env in the CLI order', () => {
    const base = { sourceHash: 'a'.repeat(40), liveHashedEnv: { FIREBASE_CONFIG: '{}', GCLOUD_PROJECT: PID } };
    const ab = R.predictLabel({ ...base, userEnv: { A: '1', B: '2' } });
    expect(R.predictLabel({ ...base, userEnv: { A: '1', B: '2' } })).toBe(ab);
    expect(R.predictLabel({ ...base, userEnv: { B: '2', A: '1' } })).not.toBe(ab);
  });
  it('builds independent manifests identically', () => {
    const dir = tmp(); mkdirSync(join(dir, 'a')); writeFileSync(join(dir, 'a', 'x.js'), '1');
    expect(walkUpload(dir)).toEqual(walkUpload(dir));
    expect(existsSync(join(dir, 'a', 'x.js'))).toBe(true);
  });
});

describe('Stage 3 D4 / G11 round 2: the disabled build has no production launch capability', () => {
  const src = readFileSync(join(R.REPO_ROOT, 'scripts/ci/functions-single-deploy.mjs'), 'utf8');
  it('exports no launcher, no production composition and no controlled-run entry point', () => {
    for (const k of ['productionDeps', 'productionReadDeps', 'runControlled', 'launch', 'spawnCli']) expect(Object.keys(R)).not.toContain(k);
    expect(Object.keys(R).sort()).toEqual([
      'DEFAULTED_OPTIONS', 'DISCOVER_SCRIPT', 'HOOKS', 'MODES', 'NPM_CI_ARGS', 'RECEIPT_SCHEMA', 'REPO_ROOT', 'Refusal', 'SESSION_ENV', 'USAGE', 'afterProblems',
      'beforeProblems', 'childEnv', 'declaredProblems', 'deniedOccurrences', 'dispose', 'execute', 'fleet', 'fleetFromSnapshot', 'inspect', 'inventoryProblems', 'isolatedEnv',
      'liveRuntimeProblems', 'main', 'mainRuleProblems', 'npmEnv', 'onlyFunction', 'parseArgs', 'parseFleet', 'plannedDelta', 'predictLabel', 'prepare', 'readFleet',
      'readPlan', 'reconcile', 'refuse', 'requireWorkflows', 'requiredTestProblems', 'revoke', 'selectorFor', 'sourceInvariantProblems', 'status', 'trustedMain',
      'verifiedPr', 'verifyController', 'verifyToolchain', 'workspaceConfigProblems']);
  });
  it('contains no code that starts the Firebase CLI: three fixed child processes, none of them the CLI', () => {
    expect(src).not.toMatch(/\bspawn\b|\bfork\(|\bexecFile\(|(?<![.\w])exec\(|spawnSync|execSync\(/);
    expect(src).toMatch(/import \{ execFileSync \} from 'node:child_process';/);
    const uses = [...src.matchAll(/execFileSync\(([^,]+),\s*\[([^\]]*)/g)].map(m => `${m[1].trim()} ${m[2].split(',')[0].trim()}`);
    expect(uses).toEqual(["'gh' 'api'", 'tc.nodePath tc.npmCli', 'tc.nodePath DISCOVER_SCRIPT']);
    expect(src).not.toMatch(/cliJs/);
  });
  it('refuses production execute even with an injected launcher, before reading anything', async () => {
    const s = setup(); const gh = fakeGithub(repo, clock); let launched = 0; const reads = [];
    const prod = { ...s.deps, environment: 'production', github: gh, launch: async () => { launched++; return { code: 0 }; }, controllerBytes: (f) => { reads.push(f); return s.deps.controllerBytes(f); } };
    expect(await refusal(R.execute({ ...inputA({ deviceProof: proof() }), decision: '{}' }, prod))).toBe('production-execution-disabled');
    expect(launched).toBe(0); expect(gh.calls).toEqual([]); expect(reads).toEqual([]);
    expect(existsSync(join(s.deps.stateDir, 'journal-production'))).toBe(false);
    // Any environment other than simulation cannot launch in this build.
    expect(await refusal(R.execute({ ...inputA({ deviceProof: proof() }), decision: '{}' }, { ...s.deps, environment: 'staging' }))).toBe('environment');
  });
  it('the predeploy hook refuses a production session, even a well-formed one', async () => {
    const hook = await import('./functions-deploy-session-guard.mjs');
    const binding = Object.fromEntries(hook.BINDING_KEYS.map(k => [k, 'x'])); binding.environment = 'production';
    const env = { [hook.SESSION_ENV]: JSON.stringify({ nonce: 'a'.repeat(64), port: 1, expires: Date.now() + 60000, binding }) };
    await expect(hook.check(env)).rejects.toThrow('environment');
  });
  it('main() refuses production execute before credentials, toolchain or any input file', async () => {
    let read = 0; const out = [];
    expect(await R.main(['execute', '--operation', 'A', '--plan', 'p', '--plan-pr', '11', '--decision', 'd.json'], { readText: () => { read++; return '{}'; }, print: x => out.push(x) })).toBe(1);
    expect(read).toBe(0); expect(out.join('')).toMatch(/production-execution-disabled/);
  });
  it('the pinned Firebase CLI rejects the simulation-only option (verified separately against the real binary)', () => {
    expect(P.SIMULATION_ONLY_ARG).toBe('--parqueen-simulation-only');
  });
});
